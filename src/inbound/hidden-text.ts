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

import { decode } from "html-entities";

export interface CleanResult {
  /** Text a reader would see. Empty if status is "parse_failed". */
  text: string;
  /** http(s) hrefs from visible <a> tags; bare URLs in text are found later by the extractor. */
  links: string[];
  /** Those of `links` whose text, or image description, asks the reader to sign in or confirm. */
  actionLinks: string[];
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
type Rgba = [number, number, number, number]; // alpha from 0 to 1
type Colour = Rgba | "transparent" | "unknown"; // "unknown": a value we can't compare (name, image)
const WHITE: Rgba = [255, 255, 255, 1];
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
    const [r, g, b, a = 255] = (full.match(/../g) ?? []).map((pair) => parseInt(pair, 16));
    return [r!, g!, b!, a / 255];
  }
  const fn = /^(rgb|hsl)a?\(([^)]*)\)$/.exec(v);
  const args = fn?.[2]?.split(/[\s,/]+/).filter(Boolean);
  if (args && args.length >= 3) {
    let alpha = args.length > 3 ? parseFloat(args[3]!) / (args[3]!.endsWith("%") ? 100 : 1) : 1;
    if (args[3] === "none") alpha = 0;
    if (Number.isNaN(alpha)) alpha = 1;
    if (alpha <= 0) return "transparent";
    alpha = Math.min(alpha, 1);
    // CSS Color 4: "none" in any channel paints as 0.
    const channel = (c: string, percent: number) => (c === "none" ? 0 : c.endsWith("%") ? parseFloat(c) * percent : parseFloat(c));
    let rgb: Rgb;
    if (fn![1] === "hsl") {
      const [h, s, l] = args.slice(0, 3).map((c) => channel(c, 1)) as Rgb;
      rgb = hslToRgb(((h % 360) + 360) % 360, s / 100, l / 100);
    } else {
      rgb = args.slice(0, 3).map((c) => channel(c, 2.55)) as Rgb;
    }
    return rgb.some(Number.isNaN) ? "unknown" : [...rgb, alpha];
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

/** What `top` looks like painted on an opaque `under`. */
function over(top: Rgba, under: Rgba): Rgba {
  const mix = (i: 0 | 1 | 2) => top[i] * top[3] + under[i] * (1 - top[3]);
  return [mix(0), mix(1), mix(2), 1];
}

/** The opaque background behind an element's text, given what it paints and what is behind that. */
function composite(painted: Colour, behind: Colour): Colour {
  if (painted === "transparent") return behind;
  if (!Array.isArray(painted) || painted[3] === 1) return painted;
  return Array.isArray(behind) ? over(painted, behind) : "unknown";
}

function luminance([red, green, blue]: Rgba): number {
  const [r, g, b] = [red, green, blue].map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function unreadable(fg: Colour | undefined, bg: Colour): boolean {
  if (fg === "transparent") return true;
  if (!Array.isArray(fg) || !Array.isArray(bg)) return false;
  const [dark, light] = [luminance(over(fg, bg)), luminance(bg)].sort((a, b) => a - b) as [number, number];
  return (light + 0.05) / (dark + 0.05) < MIN_CONTRAST;
}

// Zero needs no unit. Angles are left out: "oblique 0deg" is not a size.
const FONT_SIZE =
  /^(0+(\.0*)?|\.0+|[\d.]+(px|pt|pc|em|rem|ex|rex|ch|rch|cap|ic|lh|rlh|cm|mm|in|q|vw|vh|vi|vb|vmin|vmax|%)|(x{1,2}-)?(small|large)|xxx-large|medium)$/;

/** The longhands a declaration sets, for the properties we read; others stay as they are. */
function longhands(prop: string, value: string): [string, string][] {
  const words = value.split(/\s+/);
  const [first = "", second = first, third = first, fourth = second] = words;
  if (prop === "background") {
    return [["background-color", value], ["background-image", /url\(|gradient/.test(value) ? value : "none"]];
  }
  if (prop === "font") {
    const size = /^(inherit|initial|unset)$/.test(value) ? value : words.map((w) => w.split("/")[0]!).find((w) => FONT_SIZE.test(w));
    return size === undefined ? [] : [["font-size", size]];
  }
  if (prop === "margin") return [["margin-top", first], ["margin-right", second], ["margin-bottom", third], ["margin-left", fourth]];
  if (prop === "overflow") return [["overflow-x", first], ["overflow-y", second]];
  return [[prop, value]];
}

/** Declarations of a style attribute, lower-cased, with entities, comments and escapes undone. */
function parseStyle(style: string): Map<string, string> {
  const css = decodeAttribute(style)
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
    for (const [name, v] of longhands(prop, value)) {
      if (bang >= 0) important.add(name);
      else if (important.has(name)) continue;
      decls.set(name, v); // the last one wins
    }
  }
  return decls;
}

/** Hiding that nothing inside the element can undo. */
function removesSubtree(d: Map<string, string>): boolean {
  const num = (prop: string) => parseFloat(d.get(prop) ?? "");
  // mso-hide:all is deliberately absent: it only hides in Outlook, and buttons depend on it elsewhere.
  if (d.get("display") === "none") return true;
  const opacity = num("opacity") / (d.get("opacity")?.endsWith("%") ? 100 : 1);
  if (opacity < 0.2 || /opacity\s*[=(]\s*0*(\.0+)?\s*\)/.test(d.get("filter") ?? "")) return true;

  const clips = ["overflow-x", "overflow-y"].some((p) => /hidden|clip/.test(d.get(p) ?? ""));
  if (clips && ["width", "height", "max-width", "max-height"].some((p) => num(p) <= 1)) return true;

  const farOff = (value = "") => value.split(/[\s,]+/).some((v) => parseFloat(v) <= -999);
  if (["text-indent", "margin-top", "margin-right", "margin-bottom", "margin-left", "translate"].some((p) => farOff(d.get(p)))) return true;
  for (const [, args] of (d.get("transform") ?? "").matchAll(/translate(?:3d|x|y)?\(([^)]*)\)/g)) {
    if (farOff(args)) return true;
  }
  if (/absolute|fixed|relative/.test(d.get("position") ?? "") && (num("left") <= -999 || num("top") <= -999)) return true;

  // Legacy clip does nothing unless the element is taken out of the flow.
  const clipped = /absolute|fixed/.test(d.get("position") ?? "");
  const rect = /^rect\((.*)\)$/.exec(d.get("clip") ?? "")?.[1]?.split(/[\s,]+/).filter(Boolean);
  if (clipped && rect?.length === 4) {
    // "auto" is the box's own edge: no limit on the far side, 0 on the near one.
    const [top, right, bottom, left] = rect.map((side) => (side === "auto" ? undefined : parseFloat(side)));
    const closed = (from = 0, to?: number) => to !== undefined && to - from <= 1;
    if (closed(top, bottom) || closed(left, right)) return true;
  }
  if (/inset\(\s*([5-9]\d|100)(\.\d+)?%\s*\)|circle\(\s*0(px|%)?\s*(\)|at)/.test(d.get("clip-path") ?? "")) return true;

  const zeroScale = /scale(3d|x|y)?\(\s*([^,)]*,\s*)?0*(\.0+)?\s*[,)]/;
  if (zeroScale.test(d.get("transform") ?? "") || num("scale") === 0) return true;
  return false;
}

/** true/false if this element sets an (in)visible font size, undefined if it inherits. */
function zeroFont(d: Map<string, string>): boolean | undefined {
  const size = d.get("font-size");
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
    if (removesSubtree(d) || d.get("visibility") === "hidden" || zeroFont(d) === true) return true;
  }
  return false;
}

// Body text and attribute values decode differently where the ";" is missing.
export const decodeEntities = (s: string) => decode(s, { level: "html5", scope: "body" });
const decodeAttribute = (s: string) => decode(s, { level: "html5", scope: "attribute" });

// `paragraphs` keeps one blank line where there were any.
function tidy(s: string, paragraphs = false): string {
  return s
    .replace(INVISIBLE, "")
    .replace(/[^\S\n]+/g, " ") // includes non-breaking and other Unicode spaces
    .replace(/ *\n\s*/g, (gap) => (paragraphs && gap.indexOf("\n") !== gap.lastIndexOf("\n") ? "\n\n" : "\n"))
    .trim();
}

interface Frame {
  tag: string;
  removed: boolean; // this element or an ancestor is hidden for good
  zero: boolean; // inherited, a descendant can set a size again
  invisible: boolean; // visibility: inherited, a descendant can be visible again
  fg: Colour | undefined; // inherited
  bg: Colour; // nearest ancestor that paints a background
  link: Link | undefined; // the <a> we are inside
}

interface Link {
  href: string;
  keep: boolean;
  label: string; // the start of its visible text and image descriptions
}
const MAX_LABEL = 200;
const addLabel = (link: Link, text: string) => {
  if (link.label.length < MAX_LABEL) link.label += text.slice(0, MAX_LABEL);
};
// What a button that signs in or confirms says. Words of other languages may carry endings.
const ACTION =
  /\b(?:sign[ -]?in|log[ -]?in|verify|confirm|activate)\b|\bmagic link\b|\bcomplete (?:your )?(?:sign[ -]?up|registration)\b|(?<!\p{L})(?:anmelden|bestätig|se connecter|vérifier|confirmer|iniciar sesión|verificar|confirmar|accedi|conferma|inloggen|bevestig|giriş yap|doğrula|войти|подтвердить)|ログイン|サインイン|認証|確認する|登录|验证|确认|로그인|인증/iu;

const ROOT: Frame = { tag: "", removed: false, zero: false, invisible: false, fg: undefined, bg: WHITE, link: undefined };
const textVisible = (f: Frame) => !f.removed && !f.zero && !f.invisible && !unreadable(f.fg, f.bg);

export async function cleanHtml(html: string): Promise<CleanResult> {
  let hiddenRemoved = 0;
  const parts: string[] = [];
  const links: Link[] = [];
  let css = "";
  let afterBreak = false; // the source newline after a <br> is layout, not a blank line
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
          return v === null ? undefined : decodeAttribute(v).trim().toLowerCase();
        };
        const ownZero = zeroFont(d) ?? (tag === "font" && attr("size") === "0" ? true : undefined);
        const fgValue = d.get("color") ?? (tag === "font" ? attr("color") : undefined);
        const painted = paintedBackground(d, attr("bgcolor"), attr("background"));
        const visibility = d.get("visibility");
        const ownInvisible = visibility === "hidden" || visibility === "collapse";

        const frame: Frame = {
          tag,
          removed: parent.removed || removed,
          zero: ownZero ?? parent.zero,
          // "unset" and "revert" mean inherit here; "initial" is visible.
          invisible: ownInvisible || (visibility !== "visible" && visibility !== "initial" && parent.invisible),
          fg: fgValue === undefined || fgValue === "inherit" ? parent.fg : parseColour(fgValue),
          bg: composite(painted, parent.bg),
          link: parent.link,
        };

        // Count the outermost hidden element of each kind of hiding.
        const hidesItself =
          (removed && !UNSEEN_TAGS.has(tag)) ||
          ownZero === true ||
          (ownInvisible && !parent.invisible) ||
          (fgValue !== undefined && unreadable(frame.fg, frame.bg));
        if (hidesItself && !parent.removed) hiddenRemoved++;

        // Block edges end a paragraph; <br> only ends a line.
        const separator = tag === "br" ? "\n" : BLOCK_TAGS.has(tag) ? "\n\n" : INLINE_TAGS.has(tag) ? " " : "";
        if (!frame.removed) afterBreak = tag === "br";
        if (separator && !frame.removed) parts.push(separator);

        // A link is kept only if something inside it shows: text, or an image bigger than a tracking pixel.
        // Its own style doesn't decide: image buttons sit in font-size:0 cells, and children can restore.
        if (tag === "a") {
          const raw = decodeAttribute(e.getAttribute("href") ?? "");
          const href = raw.replace(/[\t\n\r]/g, "").trim(); // browsers ignore tabs and newlines inside URLs
          frame.link = undefined;
          if (!frame.removed && /^https?:\/\//i.test(href)) links.push((frame.link = { href, keep: false, label: "" }));
        }
        if (tag === "img" && frame.link && !frame.removed && !frame.invisible) {
          // CSS beats the attributes, and a max- size caps either.
          const small = (v: string | undefined) => parseFloat(v ?? "") < 2;
          const tiny = ["width", "height"].some((p) => small(d.get(p) ?? attr(p)) || small(d.get(`max-${p}`)));
          if (!tiny) {
            frame.link.keep = true;
            addLabel(frame.link, ` ${attr("alt") ?? ""} `);
          }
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
        parts.push(afterBreak ? t.text.replace(/^[ \t\r\n]+/, "") : t.text);
        if (t.text.trim()) afterBreak = false;
        if (!frame.link) return;
        if (!frame.link.keep && tidy(decodeEntities(t.text))) frame.link.keep = true;
        addLabel(frame.link, t.text);
      },
    });
  try {
    await rewriter.transform(new Response(html)).text();
  } catch (error) {
    // Fail closed. Only the error name is logged: parser messages could quote the mail.
    console.warn("html_parse_failed", error instanceof Error ? error.name : typeof error);
    return { text: "", links: [], actionLinks: [], hiddenRemoved, styleRulesHide: styleSheetHides(css), status: "parse_failed" };
  }

  return {
    // Decoded once, after parsing, so "&lt;b&gt;" ends up as literal text and never as markup.
    text: tidy(decodeEntities(parts.join("")), true),
    links: links.filter((l) => l.keep).map((l) => l.href),
    actionLinks: links.filter((l) => l.keep && ACTION.test(tidy(decodeEntities(l.label)))).map((l) => l.href),
    hiddenRemoved,
    styleRulesHide: styleSheetHides(css),
    status: "ok",
  };
}

export function cleanText(text: string): CleanResult {
  return { text: tidy(text, true), links: [], actionLinks: [], hiddenRemoved: 0, styleRulesHide: false, status: "ok" };
}
