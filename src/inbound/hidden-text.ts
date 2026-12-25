// Turns email HTML into the text a human would see, for code and link extraction.
//
// HTMLRewriter is a streaming tokenizer, not a tree builder: element.remove() runs to the matching
// end tag, so an omitted </head> or </p> would delete visible mail. Instead we keep our own element
// stack in a single pass and only collect text while the top of the stack is visible.
//
// Known limits (we do not build a CSS or HTML engine):
// - Rules in <style> blocks (classes, ids, media queries) are not evaluated. Text hidden that way
//   stays in the output, and white text whose only dark background comes from a class is dropped.
// - Badly mis-nested markup may be read differently than a mail client would read it.
// Output is therefore still untrusted: this reduces hidden text, it does not guarantee none.

export interface CleanResult {
  text: string;
  links: string[]; // http(s) hrefs from visible <a> tags; bare URLs in text are found later by the extractor
  hiddenRemoved: number;
}

// Zero-width, bidi controls, soft hyphen, Unicode "tag" characters and other invisibles.
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;

const set = (names: string) => new Set(names.split(" "));
const BLOCK_TAGS = set(
  "address article aside blockquote br center dd div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th tr ul",
);
const INLINE_TAGS = set("a b button code em font i img label span strong u");
const UNSEEN_TAGS = set("head script style template noscript title iframe noembed noframes object desc");
const HEAD_CONTENT = set("base link meta noscript script style template title");

// Start tags that implicitly close an open element (its end tag is optional in HTML).
const CLOSES_P = set(
  "address article aside blockquote center dd details dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main menu nav ol p pre section summary ul",
);
const P = set("p");
const P_SCOPE = set("button caption html object table td template th");
const SIBLINGS: Record<string, { closes: Set<string>; scope: Set<string> }> = {
  li: { closes: set("li"), scope: set("ol ul table td th") },
  dt: { closes: set("dt dd"), scope: set("dl table td th") },
  dd: { closes: set("dt dd"), scope: set("dl table td th") },
  tr: { closes: set("tr"), scope: set("table") },
  td: { closes: set("td th"), scope: set("tr table") },
  th: { closes: set("td th"), scope: set("tr table") },
  tbody: { closes: set("thead tbody tfoot"), scope: set("table") },
  tfoot: { closes: set("thead tbody tfoot"), scope: set("table") },
};
const MAX_SCAN = 64; // bounds the search so deeply nested mail stays linear

type Rgb = [number, number, number];
type Colour = Rgb | "transparent" | "unknown"; // "unknown": a value we can't compare (name, image)
const WHITE: Rgb = [255, 255, 255];

function parseColour(value: string): Colour {
  const v = value.trim();
  if (v === "white") return WHITE;
  if (v === "black") return [0, 0, 0];
  if (v === "transparent") return "transparent";
  const hex = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    if (full.slice(6) === "00") return "transparent";
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
  }
  const rgb = /^rgba?\(([^)]*)\)$/.exec(v)?.[1]?.split(/[\s,/]+/).filter(Boolean);
  if (rgb && rgb.length >= 3) {
    if (rgb.length > 3 && parseFloat(rgb[3]!) === 0) return "transparent";
    return rgb.slice(0, 3).map((c) => (c.endsWith("%") ? parseFloat(c) * 2.55 : parseFloat(c))) as Rgb;
  }
  return "unknown";
}

function backgroundColour(value: string): Colour {
  if (/url\(|gradient/.test(value)) return "unknown";
  if (value === "none") return "transparent";
  const whole = parseColour(value);
  if (whole !== "unknown") return whole;
  for (const token of value.match(/rgba?\([^)]*\)|[^\s]+/g) ?? []) {
    const c = parseColour(token);
    if (c !== "unknown") return c;
  }
  return "unknown";
}

function sameColour(fg: Colour | undefined, bg: Colour): boolean {
  if (fg === "transparent") return true;
  if (!Array.isArray(fg) || !Array.isArray(bg)) return false;
  return fg.every((c, i) => Math.abs(c - bg[i]!) <= 6);
}

/** Declarations of a style attribute, lower-cased, with entities, comments and escapes undone. */
function parseStyle(style: string): Map<string, string> {
  const css = decodeEntities(style)
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, "")
    .replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_m, hex: string | undefined, ch: string | undefined) =>
      hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : ch!,
    )
    .toLowerCase();
  const decls = new Map<string, string>();
  const important = new Set<string>();
  for (const decl of css.split(";")) {
    const colon = decl.indexOf(":");
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim();
    let value = decl.slice(colon + 1).trim();
    const bang = value.indexOf("!");
    if (bang >= 0) value = value.slice(0, bang).trim();
    else if (important.has(prop)) continue;
    if (bang >= 0) important.add(prop);
    decls.set(prop, value);
  }
  return decls;
}

/** Hiding that nothing inside the element can undo. */
function removesSubtree(d: Map<string, string>): boolean {
  const num = (prop: string) => parseFloat(d.get(prop) ?? "");
  if (d.get("display") === "none" || d.get("visibility") === "hidden" || d.get("mso-hide") === "all") return true;
  if (num("opacity") < 0.1 || /opacity\s*[=(]\s*0*(\.0+)?\s*\)/.test(d.get("filter") ?? "")) return true;

  const clips = ["overflow", "overflow-x", "overflow-y"].some((p) => /hidden|clip/.test(d.get(p) ?? ""));
  if (clips && ["width", "height", "max-width", "max-height"].some((p) => num(p) <= 1)) return true;

  if (["text-indent", "margin-left", "margin-top"].some((p) => num(p) <= -999)) return true;
  if (/absolute|fixed|relative/.test(d.get("position") ?? "") && (num("left") <= -999 || num("top") <= -999)) return true;

  const rect = /^rect\((.*)\)$/.exec(d.get("clip") ?? "")?.[1]?.split(/[\s,]+/).filter(Boolean).map(parseFloat);
  if (rect?.length === 4 && (Math.abs(rect[2]! - rect[0]!) <= 1 || Math.abs(rect[1]! - rect[3]!) <= 1)) return true;
  if (/inset\(\s*([5-9]\d|100)(\.\d+)?%\s*\)|circle\(\s*0(px|%)?\s*(\)|at)/.test(d.get("clip-path") ?? "")) return true;

  const zeroScale = /scale(3d|x|y)?\(\s*([^,)]*,\s*)?0*(\.0+)?\s*[,)]/;
  if (zeroScale.test(d.get("transform") ?? "") || num("scale") === 0) return true;
  return false;
}

/** true/false if this element sets an (in)visible font size, undefined if it inherits. */
function zeroFont(d: Map<string, string>): boolean | undefined {
  let size = d.get("font-size");
  if (size === undefined) {
    size = d.get("font")?.split(/\s+/).map((t) => t.split("/")[0]!).find((t) => /^(0|[\d.]+(px|pt|em|rem|%))$/.test(t));
  }
  if (size === undefined) return undefined;
  const n = parseFloat(size);
  if (n === 0) return true;
  if (/(px|pt)$/.test(size)) return n <= 1;
  if (/(em|%)$/.test(size) && !size.endsWith("rem")) return undefined; // relative: zero stays zero
  return Number.isNaN(n) && /^(inherit|unset|smaller|larger)$/.test(size) ? undefined : false;
}

export function isHiddenStyle(style: string): boolean {
  const d = parseStyle(style);
  const background = d.get("background-color") ?? d.get("background");
  let bg = background === undefined ? "transparent" : backgroundColour(background);
  if (bg === "transparent") bg = WHITE;
  const fg = d.get("color");
  return removesSubtree(d) || zeroFont(d) === true || sameColour(fg === undefined ? undefined : parseColour(fg), bg);
}

const NAMED = new Map(
  Object.entries({
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
    zwnj: "\u200C", zwj: "\u200D", shy: "\u00AD", lrm: "\u200E", rlm: "\u200F",
    colon: ":", semi: ";", tab: "\t", newline: "\n",
    copy: "©", reg: "®", trade: "™", mdash: "—", ndash: "–", hellip: "…", bull: "•", middot: "·",
    lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  }),
);

export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(x[0-9a-f]+|\d+);?|([a-z]+);)/gi, (m, num: string | undefined, name: string | undefined) => {
    if (num) {
      const code = num[0] === "x" || num[0] === "X" ? parseInt(num.slice(1), 16) : parseInt(num, 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED.get(name!.toLowerCase()) ?? m;
  });
}

function tidy(s: string): string {
  return s
    .replace(INVISIBLE, "")
    .replace(/[^\S\n]+/g, " ") // includes non-breaking and other Unicode spaces
    .replace(/ *\n\s*/g, "\n")
    .trim();
}

interface Frame {
  tag: string;
  removed: boolean; // this element or an ancestor is hidden for good
  zero: boolean; // inherited, a descendant can set a size again
  fg: Colour | undefined; // inherited
  bg: Colour; // nearest ancestor that paints a background
}

const ROOT: Frame = { tag: "", removed: false, zero: false, fg: undefined, bg: WHITE };
const textVisible = (f: Frame) => !f.removed && !f.zero && !sameColour(f.fg, f.bg);

export async function cleanHtml(html: string): Promise<CleanResult> {
  let hiddenRemoved = 0;
  const parts: string[] = [];
  const links: string[] = [];
  const stack: Frame[] = [];
  const top = () => stack[stack.length - 1] ?? ROOT;
  const styles = new Map<string, Map<string, string>>(); // mail repeats the same style strings
  const styleOf = (style: string) => {
    let d = styles.get(style);
    if (!d) styles.set(style, (d = parseStyle(style)));
    return d;
  };

  function close(closes: Set<string>, scope: Set<string>): void {
    for (let i = stack.length - 1; i >= Math.max(0, stack.length - MAX_SCAN); i--) {
      if (closes.has(stack[i]!.tag)) {
        stack.length = i;
        return;
      }
      if (scope.has(stack[i]!.tag)) return;
    }
  }

  const rewriter = new HTMLRewriter()
    .on("*", {
      element(e) {
        const tag = e.tagName;
        if (top().tag === "head" && !HEAD_CONTENT.has(tag)) stack.pop();
        if (CLOSES_P.has(tag)) close(P, P_SCOPE);
        const sibling = Object.hasOwn(SIBLINGS, tag) ? SIBLINGS[tag] : undefined;
        if (sibling) close(sibling.closes, sibling.scope);

        const parent = top();
        const style = e.getAttribute("style");
        const d = styleOf(style ?? "");
        const removed =
          UNSEEN_TAGS.has(tag) ||
          e.hasAttribute("hidden") ||
          e.getAttribute("aria-hidden")?.trim().toLowerCase() === "true" ||
          removesSubtree(d);

        const attr = (name: string) => {
          const v = e.getAttribute(name);
          return v === null ? undefined : decodeEntities(v).trim().toLowerCase();
        };
        const ownZero = zeroFont(d) ?? (tag === "font" && attr("size") === "0" ? true : undefined);
        const fgValue = d.get("color") ?? (tag === "font" ? attr("color") : undefined);
        const bgValue = d.get("background-color") ?? d.get("background") ?? attr("bgcolor");
        const painted = bgValue === undefined ? "transparent" : backgroundColour(bgValue);

        const frame: Frame = {
          tag,
          removed: parent.removed || removed,
          zero: ownZero ?? parent.zero,
          fg: fgValue === undefined || fgValue === "inherit" ? parent.fg : parseColour(fgValue),
          bg: painted === "transparent" ? parent.bg : painted,
        };

        // Count the outermost hidden element of each kind of hiding.
        const hidesItself =
          (removed && !UNSEEN_TAGS.has(tag)) ||
          ownZero === true ||
          (fgValue !== undefined && sameColour(frame.fg, frame.bg));
        if (hidesItself && !parent.removed) hiddenRemoved++;

        const separator = BLOCK_TAGS.has(tag) ? "\n" : INLINE_TAGS.has(tag) ? " " : "";
        if (separator && !frame.removed) parts.push(separator);

        // A link is dropped if hidden for good or styled invisible itself. Inherited zero size is
        // ignored: image buttons commonly sit inside a font-size:0 layout cell.
        if (tag === "a" && !frame.removed && !hidesItself) {
          // Browsers ignore tabs and newlines inside URLs.
          const href = decodeEntities(e.getAttribute("href") ?? "").replace(/[\t\n\r]/g, "").trim();
          if (/^https?:\/\//i.test(href)) links.push(href);
        }

        const index = stack.length;
        try {
          e.onEndTag(() => {
            if (stack[index] !== frame) return; // already closed implicitly
            stack.length = index;
            if (separator && !frame.removed) parts.push(separator);
          });
        } catch {
          return; // void or self-closing foreign element: it has no content
        }
        stack.push(frame);
      },
    })
    .onDocument({
      text(t) {
        if (textVisible(top())) parts.push(t.text);
      },
    });
  try {
    await rewriter.transform(new Response(html)).text();
  } catch {
    // The parser gives up on absurd input (e.g. >10k unclosed elements). Fail closed: no text.
    return { text: "", links: [], hiddenRemoved };
  }

  // Decoded once, after parsing, so "&lt;b&gt;" ends up as literal text and never as markup.
  return { text: tidy(decodeEntities(parts.join(""))), links, hiddenRemoved };
}

export function cleanText(text: string): CleanResult {
  return { text: tidy(text), links: [], hiddenRemoved: 0 };
}
