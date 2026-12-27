// Turns email HTML into the text a human would see, for code and link extraction.
//
// HTMLRewriter is a streaming tokenizer, not a tree builder: element.remove() runs to the matching
// end tag, so an omitted </head> or </p> would delete visible mail. Instead we keep our own element
// stack in a single pass and only collect text while the top of the stack is visible.
//
// Known limits (we do not build a CSS or HTML engine):
// - <style> rules (classes, ids) are not applied to elements. Text hidden that way stays in the
//   output (see styleRulesHide), and white text whose only dark background is a class is dropped.
// - Badly mis-nested markup may be read differently than a mail client would read it. Where we are
//   unsure an element was closed we keep it open, which can drop visible text after it.
// Output is therefore still untrusted: this reduces hidden text, it does not guarantee none.

export interface CleanResult {
  /** Text a reader would see. Empty if status is "parse_failed". */
  text: string;
  /** http(s) hrefs from visible <a> tags; bare URLs in text are found later by the extractor. */
  links: string[];
  /** Number of elements dropped or muted for hiding their content. */
  hiddenRemoved: number;
  /** A <style> rule outside @media hides something, so `text` may include text a reader can't see. */
  styleRulesHide: boolean;
  /** "parse_failed": the HTML parser gave up (e.g. >10k unclosed elements); nothing was extracted. */
  status: "ok" | "parse_failed";
}

// Zero-width, bidi controls, soft hyphen, Unicode "tag" characters and other invisibles.
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;

const set = (names: string) => new Set(names.split(" "));
const BLOCK_TAGS = set(
  "address article aside blockquote br center dd div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th tr ul",
);
const INLINE_TAGS = set("a b button code em font i img label span strong u");
const UNSEEN_TAGS = set("script style template noscript title iframe noembed noframes object desc");

// Start tags that implicitly close an open element (its end tag is optional in HTML).
const CLOSES_P = set(
  "address article aside blockquote center dd details dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main menu nav ol p pre section summary ul",
);
const P = set("p");
const P_SCOPE = set("button caption html object table td template th");

// The HTML parsing rules' "special" (block-level) elements, and its formatting elements.
const SPECIAL = set(
  "address article aside blockquote body br button caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hr html iframe img input li link listing main marquee menu meta nav object ol p pre section summary table tbody td template textarea tfoot th thead tr ul",
);
const FORMATTING = set("a b big code em font i nobr s small strike strong tt u");
const END_SCOPE = set("caption html marquee object table td template th");
const TABLE_TAGS = set("caption table tbody td tfoot th thead tr");

// li, dt and dd only close a sibling reachable without crossing another block.
const LIST_SCOPE = new Set([...SPECIAL].filter((t) => t !== "address" && t !== "div" && t !== "p"));
const SIBLINGS: Record<string, { closes: Set<string>; scope: Set<string> }> = {
  li: { closes: set("li"), scope: LIST_SCOPE },
  dt: { closes: set("dt dd"), scope: LIST_SCOPE },
  dd: { closes: set("dt dd"), scope: LIST_SCOPE },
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
const MIN_CONTRAST = 1.5;

// Only the names that matter: black, and the ones too light to read on white.
const NAMED_COLOURS = new Map(
  Object.entries({
    black: "000000", white: "ffffff", whitesmoke: "f5f5f5", snow: "fffafa", ivory: "fffff0",
    ghostwhite: "f8f8ff", floralwhite: "fffaf0", mintcream: "f5fffa", azure: "f0ffff", aliceblue: "f0f8ff",
    seashell: "fff5ee", honeydew: "f0fff0", oldlace: "fdf5e6", linen: "faf0e6", beige: "f5f5dc",
    lightyellow: "ffffe0", lavenderblush: "fff0f5", cornsilk: "fff8dc", gainsboro: "dcdcdc",
  }),
);

function hslToRgb(h: number, s: number, l: number): Rgb {
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [channel(0), channel(8), channel(4)];
}

function parseColour(value: string): Colour {
  const v = value.trim();
  if (v === "transparent") return "transparent";
  const hex = NAMED_COLOURS.get(v) ?? /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    if (full.slice(6) === "00") return "transparent";
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
  }
  const fn = /^(rgb|hsl)a?\(([^)]*)\)$/.exec(v);
  const args = fn?.[2]?.split(/[\s,/]+/).filter(Boolean);
  if (args && args.length >= 3) {
    if (args.length > 3 && parseFloat(args[3]!) === 0) return "transparent";
    if (fn![1] === "hsl") {
      const [h, s, l] = args.map(parseFloat) as [number, number, number];
      return hslToRgb(((h % 360) + 360) % 360, s / 100, l / 100);
    }
    return args.slice(0, 3).map((c) => (c.endsWith("%") ? parseFloat(c) * 2.55 : parseFloat(c))) as Rgb;
  }
  return "unknown";
}

function backgroundColour(value: string): Colour {
  if (/url\(|gradient/.test(value)) return "unknown";
  if (/^(|none|inherit|initial|unset)$/.test(value)) return "transparent";
  const whole = parseColour(value);
  if (whole !== "unknown") return whole;
  for (const token of value.match(/(?:rgb|hsl)a?\([^)]*\)|[^\s]+/g) ?? []) {
    const c = parseColour(token);
    if (c !== "unknown") return c;
  }
  return "unknown";
}

/** What an element paints behind its text; "transparent" means the parent's shows through. */
function paintedBackground(d: Map<string, string>, bgcolor?: string, background?: string): Colour {
  const image = d.get("background-image");
  if (background || (image !== undefined && image !== "none")) return "unknown";
  return backgroundColour(d.get("background-color") ?? d.get("background") ?? bgcolor ?? "");
}

function luminance(colour: Rgb): number {
  const [r, g, b] = colour.map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function unreadable(fg: Colour | undefined, bg: Colour): boolean {
  if (fg === "transparent") return true;
  if (!Array.isArray(fg) || !Array.isArray(bg)) return false;
  const [dark, light] = [luminance(fg), luminance(bg)].sort((a, b) => a - b) as [number, number];
  return (light + 0.05) / (dark + 0.05) < MIN_CONTRAST;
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
  // mso-hide:all is deliberately absent: it only hides in Outlook, and buttons depend on it elsewhere.
  if (d.get("display") === "none" || d.get("visibility") === "hidden") return true;
  const opacity = num("opacity") / (d.get("opacity")?.endsWith("%") ? 100 : 1);
  if (opacity < 0.2 || /opacity\s*[=(]\s*0*(\.0+)?\s*\)/.test(d.get("filter") ?? "")) return true;

  const clips = ["overflow", "overflow-x", "overflow-y"].some((p) => /hidden|clip/.test(d.get(p) ?? ""));
  if (clips && ["width", "height", "max-width", "max-height"].some((p) => num(p) <= 1)) return true;

  const farOff = (value = "") => value.split(/[\s,]+/).some((v) => parseFloat(v) <= -999);
  if (["text-indent", "margin", "margin-left", "margin-top", "translate"].some((p) => farOff(d.get(p)))) return true;
  for (const [, args] of (d.get("transform") ?? "").matchAll(/translate(?:3d|x|y)?\(([^)]*)\)/g)) {
    if (farOff(args)) return true;
  }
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
  // Below about 3px, taking relative units at the 16px default.
  if (/px$/.test(size)) return n < 3;
  if (/pt$/.test(size)) return n < 2.25;
  if (/rem$/.test(size)) return n < 0.1875;
  if (/em$/.test(size)) return n < 0.1875 ? true : undefined; // relative: zero stays zero
  if (/%$/.test(size)) return n < 18.75 ? true : undefined;
  return Number.isNaN(n) && /^(inherit|unset|smaller|larger)$/.test(size) ? undefined : false;
}

export function isHiddenStyle(style: string): boolean {
  const d = parseStyle(style);
  let bg = paintedBackground(d);
  if (bg === "transparent") bg = WHITE;
  const fg = d.get("color");
  return removesSubtree(d) || zeroFont(d) === true || unreadable(fg === undefined ? undefined : parseColour(fg), bg);
}

/** Does any rule that applies at every screen size hide its element? We don't work out which one. */
function styleSheetHides(sheet: string): boolean {
  const css = sheet.replace(/\/\*[\s\S]*?(\*\/|$)/g, "");
  const conditional = /@(media|(-\w+-)?keyframes)\b/gi;
  let rules = "";
  let from = 0;
  for (let at = conditional.exec(css); at; at = conditional.exec(css)) {
    rules += css.slice(from, at.index);
    let i = css.indexOf("{", at.index);
    for (let depth = 0; i >= 0 && i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}" && --depth === 0) break;
    }
    from = conditional.lastIndex = i < 0 ? css.length : i + 1;
  }
  rules += css.slice(from);
  for (const [, body] of rules.matchAll(/\{([^{}]*)\}/g)) {
    const d = parseStyle(body!);
    if (removesSubtree(d) || zeroFont(d) === true) return true;
  }
  return false;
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
  link: Link | undefined; // the <a> we are inside
}

interface Link {
  href: string;
  keep: boolean;
}

const ROOT: Frame = { tag: "", removed: false, zero: false, fg: undefined, bg: WHITE, link: undefined };
const textVisible = (f: Frame) => !f.removed && !f.zero && !unreadable(f.fg, f.bg);

export async function cleanHtml(html: string): Promise<CleanResult> {
  let hiddenRemoved = 0;
  const parts: string[] = [];
  const links: Link[] = [];
  let css = "";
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

  // lol-html pops every open element up to the one an end tag names. Mail clients don't, so decide
  // per frame what really closed. Each popped element calls this, innermost first.
  function endTag(frame: Frame, name: string, separator: string): void {
    if (frame.tag !== name) return; // the named element's own call decides
    const index = stack.lastIndexOf(frame);
    if (index < 0) return; // already closed implicitly
    if (FORMATTING.has(name)) {
      stack.splice(index, 1); // blocks opened inside stay open
    } else {
      // A stray </span> can't close across a block, nor a stray </div> out of a table.
      const barrier = SPECIAL.has(name) ? END_SCOPE : SPECIAL;
      if (!TABLE_TAGS.has(name) && stack.slice(index + 1).some((f) => barrier.has(f.tag))) return;
      stack.length = index;
    }
    if (separator && !frame.removed) parts.push(separator);
  }

  const rewriter = new HTMLRewriter()
    .on("*", {
      element(e) {
        const tag = e.tagName;
        if (CLOSES_P.has(tag)) close(P, P_SCOPE);
        const sibling = Object.hasOwn(SIBLINGS, tag) ? SIBLINGS[tag] : undefined;
        if (sibling) close(sibling.closes, sibling.scope);

        const parent = top();
        const style = e.getAttribute("style");
        const d = styleOf(style ?? "");
        const removed = UNSEEN_TAGS.has(tag) || e.hasAttribute("hidden") || removesSubtree(d);

        const attr = (name: string) => {
          const v = e.getAttribute(name);
          return v === null ? undefined : decodeEntities(v).trim().toLowerCase();
        };
        const ownZero = zeroFont(d) ?? (tag === "font" && attr("size") === "0" ? true : undefined);
        const fgValue = d.get("color") ?? (tag === "font" ? attr("color") : undefined);
        const painted = paintedBackground(d, attr("bgcolor"), attr("background"));

        const frame: Frame = {
          tag,
          removed: parent.removed || removed,
          zero: ownZero ?? parent.zero,
          fg: fgValue === undefined || fgValue === "inherit" ? parent.fg : parseColour(fgValue),
          bg: painted === "transparent" ? parent.bg : painted,
          link: parent.link,
        };

        // Count the outermost hidden element of each kind of hiding.
        const hidesItself =
          (removed && !UNSEEN_TAGS.has(tag)) ||
          ownZero === true ||
          (fgValue !== undefined && unreadable(frame.fg, frame.bg));
        if (hidesItself && !parent.removed) hiddenRemoved++;

        const separator = BLOCK_TAGS.has(tag) ? "\n" : INLINE_TAGS.has(tag) ? " " : "";
        if (separator && !frame.removed) parts.push(separator);

        // A link is dropped if hidden for good or styled invisible itself. Image buttons commonly sit
        // inside a font-size:0 layout cell, so there it is kept only if it shows text or an image.
        if (tag === "a") {
          // Browsers ignore tabs and newlines inside URLs.
          const href = decodeEntities(e.getAttribute("href") ?? "").replace(/[\t\n\r]/g, "").trim();
          frame.link = undefined;
          if (!frame.removed && !hidesItself && /^https?:\/\//i.test(href)) {
            links.push((frame.link = { href, keep: !frame.zero }));
          }
        }
        if (tag === "img" && frame.link && !frame.removed) {
          const tiny = ["width", "height"].some((p) => parseFloat(attr(p) ?? d.get(p) ?? "") <= 1);
          if (!tiny) frame.link.keep = true;
        }

        try {
          e.onEndTag((end) => endTag(frame, end.name.toLowerCase(), separator));
        } catch {
          return; // void or self-closing foreign element: it has no content
        }
        stack.push(frame);
      },
    })
    .onDocument({
      text(t) {
        const frame = top();
        if (frame.tag === "style") css += t.text;
        if (!textVisible(frame)) return;
        parts.push(t.text);
        if (frame.link && !frame.link.keep && tidy(decodeEntities(t.text))) frame.link.keep = true;
      },
    });
  try {
    await rewriter.transform(new Response(html)).text();
  } catch (error) {
    // Fail closed. Only the error name is logged: parser messages could quote the mail.
    console.warn("html_parse_failed", error instanceof Error ? error.name : typeof error);
    return { text: "", links: [], hiddenRemoved, styleRulesHide: styleSheetHides(css), status: "parse_failed" };
  }

  return {
    // Decoded once, after parsing, so "&lt;b&gt;" ends up as literal text and never as markup.
    text: tidy(decodeEntities(parts.join(""))),
    links: links.filter((l) => l.keep).map((l) => l.href),
    hiddenRemoved,
    styleRulesHide: styleSheetHides(css),
    status: "ok",
  };
}

export function cleanText(text: string): CleanResult {
  return { text: tidy(text), links: [], hiddenRemoved: 0, styleRulesHide: false, status: "ok" };
}
