/**
 * Security-critical HTML sanitization, pasted-image extraction/re-injection, and
 * sandboxed iframe rendering for shared/local drafts.
 *
 * Isolated from `drafts.ts` (TinyMCE / WebSocket / localStorage orchestration) so the
 * XSS/mXSS allowlist, attribute scrubber, CSS filter, and image limits can be audited
 * and maintained in one cohesive module.
 */

/** Pasted image limits (shared with server). */
export const MAX_IMAGE_BYTES = 256 * 1024;
export const MAX_IMAGES_PER_DRAFT = 8;

/** Largest GLPI document image inlined into a followed draft preview. */
const MAX_INLINED_IMAGE = 2 * 1024 * 1024;
/** Maximum fixed-point passes before HTML pre-strippers fail closed to plain text. */
const MAX_STRIP_PASSES = 4;

const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const VALID_IMAGE_ID = /^[a-f0-9]{16,64}$/;
const VALID_B64 = /^[A-Za-z0-9+/]+=*$/;
const DATA_IMG_TAG = /<img\b[^<>]*\bsrc\s*=\s*(?:"(data:[^"]*)"|'(data:[^']*)'|(data:[^\s<>]*))[^<>]*>/gi;
const DATA_URL_B64 = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;
export const PLACEHOLDER_IMG_TAG = /<img\b[^<>]*\bdata-glpi-rt-img\s*=\s*["']([a-f0-9]{16,64})["'][^<>]*>/gi;
const ENCODER = new TextEncoder();

export interface ExtractedImage {
  imageId: string;
  mime: string;
  data: string;
}

export function isValidImageId(id: unknown): id is string {
  return typeof id === "string" && VALID_IMAGE_ID.test(id);
}

export function isAllowedImageMime(mime: unknown): mime is string {
  return typeof mime === "string" && ALLOWED_IMAGE_MIME.has(mime);
}

export function isValidBase64(data: unknown): data is string {
  return typeof data === "string" && data.length > 0 && data.length % 4 === 0 && VALID_B64.test(data);
}

export function decodedBase64Bytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}

/** Deterministic lowercase hex image_id (SHA-256 via Web Crypto, FNV fallback). */
export async function hashImageId(mime: string, data: string): Promise<string> {
  const bytes = ENCODER.encode(`${mime}:${data}`);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const buf = await subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
    } catch {
      /* fallback below */
    }
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0") + (h1 ^ h2).toString(16).padStart(8, "0") + bytes.length.toString(16).padStart(8, "0");
}

/** ASCII-only lowercasing preserving 1:1 UTF-16 code-unit lengths (safe for Turkish `İ`). */
function asciiLower(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out += c >= 0x41 && c <= 0x5a ? String.fromCharCode(c + 32) : s[i]!;
  }
  return out;
}

/**
 * Strips `<tag>...</tag>` blocks (including malformed closing tags such as `</script\t\n bar>`,
 * unclosed opening tags, and nested obfuscations like `<scr<script></script>ipt>`) in a
 * bounded fixed-point loop without tag-filtering regular expressions.
 */
function stripTagBlocksPass(html: string, tag: string, replacement = ""): { html: string; converged: boolean } {
  const open = `<${tag}`;
  const close = `</${tag}`;
  let cur = html;
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass++) {
    const lower = asciiLower(cur);
    let out = "";
    let pos = 0;
    let changed = false;
    while (pos < cur.length) {
      const idx = lower.indexOf(open, pos);
      if (idx === -1) {
        out += cur.slice(pos);
        break;
      }
      const after = lower.charCodeAt(idx + open.length);
      const isBoundary =
        Number.isNaN(after) || after <= 0x20 || after === 0x2f /* / */ || after === 0x3e /* > */;
      if (!isBoundary) {
        out += cur.slice(pos, idx + open.length);
        pos = idx + open.length;
        continue;
      }
      out += cur.slice(pos, idx) + replacement;
      changed = true;
      let searchFrom = idx + open.length;
      let closedAt = -1;
      while (searchFrom < cur.length) {
        const closeIdx = lower.indexOf(close, searchFrom);
        if (closeIdx === -1) break;
        const closeAfter = lower.charCodeAt(closeIdx + close.length);
        const closeBoundary =
          Number.isNaN(closeAfter) || closeAfter <= 0x20 || closeAfter === 0x2f /* / */ || closeAfter === 0x3e /* > */;
        if (closeBoundary) {
          const endGt = lower.indexOf(">", closeIdx + close.length);
          closedAt = endGt === -1 ? cur.length : endGt + 1;
          break;
        }
        searchFrom = closeIdx + close.length;
      }
      pos = closedAt === -1 ? cur.length : closedAt;
    }
    if (!changed) return { html: out, converged: true };
    cur = out;
  }
  return { html: cur, converged: false };
}

function stripTagBlocks(html: string, tag: string, replacement = ""): string {
  const res = stripTagBlocksPass(html, tag, replacement);
  return res.converged ? res.html : escapeHtmlText(stripAllTags(res.html));
}

/**
 * Extracts allowed pasted `data:image/(png|jpeg|gif|webp);base64,...` images (<= 256 KiB,
 * up to 8 unique images per draft) into placeholders `<img data-glpi-rt-img="{id}" alt="image">`
 * so keystrokes stay lightweight. Disallowed MIME types (e.g. SVG) or oversized images
 * fall back to `"[image]"`. Scripts are stripped.
 */
export async function extractPastedImages(html: string): Promise<{ html: string; images: ExtractedImage[] }> {
  const noScripts = stripTagBlocks(html, "script");
  const matches = Array.from(noScripts.matchAll(DATA_IMG_TAG));
  if (matches.length === 0) return { html: noScripts, images: [] };

  const images: ExtractedImage[] = [];
  const seen = new Set<string>();
  let out = "";
  let cursor = 0;

  for (const m of matches) {
    const start = m.index ?? 0;
    const full = m[0]!;
    const rawUrl = m[1] ?? m[2] ?? m[3] ?? "";
    out += noScripts.slice(cursor, start);
    cursor = start + full.length;

    const parsed = rawUrl.match(DATA_URL_B64);
    if (!parsed) {
      out += "[image]";
      continue;
    }
    const mime = parsed[1]!.toLowerCase();
    const data = parsed[2]!.replace(/\s+/g, "");
    if (!ALLOWED_IMAGE_MIME.has(mime) || !isValidBase64(data) || decodedBase64Bytes(data) > MAX_IMAGE_BYTES) {
      out += "[image]";
      continue;
    }
    const imageId = await hashImageId(mime, data);
    if (!seen.has(imageId)) {
      if (seen.size >= MAX_IMAGES_PER_DRAFT) {
        out += "[image]";
        continue;
      }
      seen.add(imageId);
      images.push({ imageId, mime, data });
    }
    out += `<img data-glpi-rt-img="${imageId}" alt="image">`;
  }
  out += noScripts.slice(cursor);
  return { html: out, images };
}

/** Lists unique `image_id` placeholders present in shared draft HTML. */
export function draftImageIds(html: string): string[] {
  const ids = new Set<string>();
  for (const m of html.matchAll(PLACEHOLDER_IMG_TAG)) {
    const id = m[1];
    if (id && VALID_IMAGE_ID.test(id)) ids.add(id);
  }
  return [...ids];
}

/** Replaces `<img data-glpi-rt-img="...">` placeholders with verified `data:` image URLs. */
export function reinjectDraftImages(
  html: string,
  resolved: ReadonlyMap<string, { mime: string; data: string } | null>,
): string {
  return html.replace(PLACEHOLDER_IMG_TAG, (full, id: string) => {
    if (!resolved.has(id)) return full;
    const img = resolved.get(id);
    if (img && isAllowedImageMime(img.mime) && isValidBase64(img.data) && decodedBase64Bytes(img.data) <= MAX_IMAGE_BYTES) {
      return `<img src="data:${img.mime};base64,${img.data}" alt="image">`;
    }
    return "[image]";
  });
}

const DANGEROUS_TAGS = new Set([
  "script",
  "noscript",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "base",
  "meta",
  "link",
  "template",
  "svg",
  "math",
  "noembed",
  "noframes",
  "xmp",
  "plaintext",
  "title",
  "textarea",
  "frame",
  "frameset",
  "applet",
  "audio",
  "video",
  "source",
  "track",
  "input",
  "button",
  "select",
  "option",
  "optgroup",
]);
const PRE_STRIP_BLOCKS = [
  "script",
  "noscript",
  "style",
  "noembed",
  "noframes",
  "xmp",
  "plaintext",
  "textarea",
  "title",
  "template",
  "iframe",
  "svg",
  "math",
] as const;
const SAFE_DRAFT_TAGS = new Set([
  "p",
  "br",
  "div",
  "span",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "strike",
  "del",
  "ins",
  "sub",
  "sup",
  "a",
  "img",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "colgroup",
  "col",
  "caption",
  "dl",
  "dt",
  "dd",
  "mark",
  "small",
  "abbr",
  "cite",
  "q",
  "figure",
  "figcaption",
  "font",
  "center",
]);
const VOID_TAGS = new Set(["br", "hr", "img", "col"]);
const SAFE_DRAFT_ATTRS = new Set([
  "class",
  "style",
  "title",
  "alt",
  "width",
  "height",
  "dir",
  "lang",
  "target",
  "rel",
  "colspan",
  "rowspan",
  "scope",
  "align",
  "valign",
  "border",
  "cellpadding",
  "cellspacing",
  "start",
  "reversed",
  "type",
  "color",
  "face",
  "size",
]);
const SAFE_CSS_PROPS = new Set([
  "color",
  "background-color",
  "text-align",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "text-decoration",
  "text-decoration-line",
  "text-decoration-color",
  "text-decoration-style",
  "text-indent",
  "line-height",
  "letter-spacing",
  "white-space",
  "vertical-align",
  "list-style-type",
  "padding",
  "padding-left",
  "padding-right",
  "padding-top",
  "padding-bottom",
  "margin",
  "margin-left",
  "margin-right",
  "margin-top",
  "margin-bottom",
  "width",
  "max-width",
  "min-width",
  "height",
  "max-height",
  "min-height",
  "border",
  "border-collapse",
  "border-spacing",
  "border-color",
  "border-style",
  "border-width",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "float",
  "display",
]);
const SAFE_DATA_IMG = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const DANGEROUS_CSS_VALUE = /[\\@]|\/\*|url\s*\(|image-set\s*\(|-webkit-image-set\s*\(|cross-fade\s*\(|src\s*\(|element\s*\(|expression\s*\(|-moz-binding|behavior\s*:/i;

/**
 * GLPI's document endpoint (under GLPI's root path, whatever it is). The draft's HTML is
 * chosen by its writer and the follower's page fetches these with its own session: no
 * other GLPI page may be requested that way (logout, actions on GET).
 */
const DOCUMENT_SRC = /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/)*front\/document\.send\.php\?[A-Za-z0-9/._~?=&%+-]*$/;

function compactUrl(raw: string): string {
  return Array.from(raw)
    .filter((c) => c.charCodeAt(0) > 0x20)
    .join("")
    .toLowerCase();
}

function isSafeHref(raw: string): boolean {
  const compact = compactUrl(raw);
  if (!compact) return false;
  if (compact.startsWith("#")) return true;
  if (compact.startsWith("/") && !compact.startsWith("//")) return true;
  return compact.startsWith("http:") || compact.startsWith("https:") || compact.startsWith("mailto:");
}

function isSafeImgSrc(raw: string): boolean {
  const trimmed = raw.trim();
  return SAFE_DATA_IMG.test(trimmed) || DOCUMENT_SRC.test(trimmed);
}

/** Keeps only allowlisted inline rich-text CSS declarations with no escapes, URLs, or CSS image functions. */
function sanitizeInlineStyle(raw: string): string {
  if (!raw || raw.includes("\\") || raw.includes("/*")) return "";
  const kept: string[] = [];
  for (const decl of raw.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!val || !SAFE_CSS_PROPS.has(prop)) continue;
    if (DANGEROUS_CSS_VALUE.test(val)) continue;
    kept.push(`${prop}: ${val}`);
  }
  return kept.join("; ");
}

function escapeHtmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(s: string): string {
  return escapeHtmlText(s).replace(/"/g, "&quot;");
}

/** Strips HTML comments (`<!--...-->`, `<!--...--!>`, `<!-->`, `<!--->`, unclosed `<!--`) in O(N). */
function stripHtmlCommentsPass(html: string): { html: string; converged: boolean } {
  let cur = html;
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass++) {
    let out = "";
    let pos = 0;
    let changed = false;
    // Monotonic search cursors prevent O(N^2) rescanning when one closing form is absent.
    let nextStd = -2;
    let nextBang = -2;
    while (pos < cur.length) {
      const idx = cur.indexOf("<!--", pos);
      if (idx === -1) {
        out += cur.slice(pos);
        break;
      }
      out += cur.slice(pos, idx);
      changed = true;
      // HTML5 abrupt-closing comments `<!-->` and `<!--->`.
      if (cur.startsWith("<!-->", idx)) {
        pos = idx + 5;
        continue;
      }
      if (cur.startsWith("<!--->", idx)) {
        pos = idx + 6;
        continue;
      }
      const after = idx + 4;
      if (nextStd !== -1 && nextStd < after) nextStd = cur.indexOf("-->", after);
      if (nextBang !== -1 && nextBang < after) nextBang = cur.indexOf("--!>", after);
      if (nextStd === -1 && nextBang === -1) {
        pos = cur.length;
        break;
      }
      if (nextStd !== -1 && (nextBang === -1 || nextStd < nextBang)) {
        pos = nextStd + 3;
      } else {
        pos = nextBang + 4;
      }
    }
    if (!changed) return { html: out, converged: true };
    cur = out;
  }
  return { html: cur, converged: false };
}

/**
 * Quote-aware HTML5 start-tag attribute scrubber that removes `on*` event handlers before
 * `DOMParser` runs (handling `/` separators, missing whitespace after quotes, leading `=`,
 * bare `<`, and unclosed EOF tags) so Chromium cannot hit `script-src-attr` CSP at parse time.
 */
function stripInlineEventAttrs(html: string): string {
  let out = "";
  let i = 0;
  const len = html.length;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const nextCh = html[lt + 1] ?? "";
    // Closing tags, declarations, or processing instructions: copy until '>'.
    if (nextCh === "/" || nextCh === "!" || nextCh === "?") {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) {
        i = len;
        break;
      }
      out += html.slice(lt, gt + 1);
      i = gt + 1;
      continue;
    }
    // Bare `<` not starting an ASCII tag name: emit literally and advance by 1 so `< <img ...>`
    // never swallows the following tag.
    if (!/[A-Za-z]/.test(nextCh)) {
      out += "<";
      i = lt + 1;
      continue;
    }
    // Parse start tag name up to whitespace, '/', or '>'.
    let p = lt + 1;
    while (p < len && !/[\s/>]/.test(html[p]!)) p++;
    let tagOut = html.slice(lt, p);
    let closed = false;
    while (p < len) {
      // Skip inter-attribute whitespace and '/' separators.
      while (p < len && (html[p] === "/" || /\s/.test(html[p]!))) p++;
      if (p >= len) break;
      if (html[p] === ">") {
        tagOut += ">";
        p++;
        closed = true;
        break;
      }
      // Parse attribute name (per HTML5, a leading `=` is part of the attribute name).
      const attrStart = p;
      if (html[p] === "=") p++;
      while (p < len && !/[\s=/>]/.test(html[p]!)) p++;
      const attrName = html.slice(attrStart, p);
      let valEnd = p;
      let q = p;
      while (q < len && /\s/.test(html[q]!)) q++;
      if (q < len && html[q] === "=") {
        q++;
        while (q < len && /\s/.test(html[q]!)) q++;
        if (q < len && (html[q] === '"' || html[q] === "'")) {
          const quote = html[q]!;
          q++;
          while (q < len && html[q] !== quote) q++;
          if (q < len) q++;
          valEnd = q;
        } else {
          while (q < len && !/[\s>]/.test(html[q]!)) q++;
          valEnd = q;
        }
      }
      if (attrName && !/^on[a-z]/i.test(attrName)) {
        tagOut += ` ${html.slice(attrStart, valEnd)}`;
      }
      p = valEnd;
    }
    // Drop unclosed start tags at EOF rather than letting `</body>` close them inside DOMParser.
    if (closed) out += tagOut;
    i = closed ? p : len;
  }
  return out;
}

const XHTML_NS = "http://www.w3.org/1999/xhtml";
const VALID_USER_ID = /^[1-9]\d{0,9}$/;

function serializeSanitizedChildren(parent: Node): string {
  let out = "";
  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType === 3) {
      out += escapeHtmlText(child.nodeValue ?? "");
      continue;
    }
    if (child.nodeType !== 1) continue; // drop comments & processing instructions
    const el = child as Element;
    if (el.namespaceURI && el.namespaceURI !== XHTML_NS) continue;
    const tag = el.tagName.toLowerCase();
    if (DANGEROUS_TAGS.has(tag)) continue;
    if (!SAFE_DRAFT_TAGS.has(tag)) {
      out += serializeSanitizedChildren(el);
      continue;
    }
    let attrs = "";
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      let val = attr.value;
      if (name === "src") {
        if (tag !== "img" || !isSafeImgSrc(val)) continue;
      } else if (name === "href") {
        if (tag !== "a" || !isSafeHref(val)) continue;
      } else if (name === "data-glpi-rt-img") {
        if (tag !== "img" || !VALID_IMAGE_ID.test(val)) continue;
      } else if (name === "data-user-mention") {
        if (tag !== "span" || val !== "true") continue;
      } else if (name === "data-user-id") {
        if (tag !== "span" || !VALID_USER_ID.test(val)) continue;
      } else if (name === "style") {
        val = sanitizeInlineStyle(val);
        if (!val) continue;
      } else if (!SAFE_DRAFT_ATTRS.has(name)) {
        continue;
      }
      attrs += ` ${name}="${escapeHtmlAttr(val)}"`;
    }
    if (VOID_TAGS.has(tag)) {
      out += `<${tag}${attrs}>`;
    } else {
      out += `<${tag}${attrs}>${serializeSanitizedChildren(el)}</${tag}>`;
    }
  }
  return out;
}

/** Strips all HTML tags at the character level (zero regexes) for fail-closed non-DOM sanitization. */
function stripAllTags(html: string): string {
  let out = "";
  let inTag = false;
  let quote = "";
  for (let i = 0; i < html.length; i++) {
    const ch = html[i]!;
    if (!inTag) {
      if (ch === "<") {
        inTag = true;
        quote = "";
      } else {
        out += ch;
      }
    } else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      inTag = false;
    }
  }
  return out;
}

/**
 * Sanitizes shared/local draft HTML against XSS, mXSS (e.g. `<noscript>` parser differentials),
 * inline event handlers (`on*`), TinyMCE `data-mce-*` overrides, GET CSRF image sources, and
 * CSS URL/image-set loads before passing it to TinyMCE. Uses an inert `DOMParser` plus explicit
 * tag/attribute allowlist serialization (escaping `<` and `>` inside attributes) so serialized
 * output cannot mutate when reparsed.
 */
export function sanitizeDraftHtml(html: string, domParser?: typeof DOMParser): string {
  if (!html) return "";
  // Pre-strip rawtext/foreign blocks and HTML comments with bounded passes; fail closed to
  // plain text on adversarial deeply nested payloads so sanitization stays strictly O(N).
  let pre = html;
  let converged = false;
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass++) {
    const cRes = stripHtmlCommentsPass(pre);
    if (!cRes.converged) {
      return escapeHtmlText(stripAllTags(cRes.html));
    }
    let next = cRes.html;
    for (const tag of PRE_STRIP_BLOCKS) {
      const tRes = stripTagBlocksPass(next, tag);
      if (!tRes.converged) {
        return escapeHtmlText(stripAllTags(tRes.html));
      }
      next = tRes.html;
    }
    if (next === pre) {
      converged = true;
      break;
    }
    pre = next;
  }
  if (!converged) {
    return escapeHtmlText(stripAllTags(pre));
  }
  pre = stripInlineEventAttrs(pre);
  const DP = domParser ?? (typeof globalThis.DOMParser === "function" ? globalThis.DOMParser : undefined);
  if (typeof DP !== "function") {
    // Fail closed when DOMParser is unavailable (strip all tags and escape text).
    return escapeHtmlText(stripAllTags(pre));
  }
  const doc = new DP().parseFromString(`<!doctype html><html><body>${pre}</body></html>`, "text/html");
  return serializeSanitizedChildren(doc.body);
}

const PREVIEW_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
};

/** Extracts a short, safe plain-text preview snippet from draft HTML (never executes HTML). */
export function draftPreview(html: string, maxLen = 100): string {
  if (!html) return "";
  const text = stripTagBlocks(stripTagBlocks(html, "script", " "), "style", " ")
    .replace(/<img\b[^<>]*>/gi, " [image] ")
    .replace(/<[^<>]+>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/gi, (m, e: string) => PREVIEW_ENTITIES[e.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/** Removes what must not be shared: pasted images (data URLs, huge) and scripts. */
export function cleanHtml(html: string): string {
  return stripTagBlocks(html.replace(/<img\b[^<>]*\bsrc\s*=\s*["']?data:[^<>]*>/gi, "[image]"), "script");
}

/**
 * Document shown in the sandboxed frame. Runs `sanitizeDraftHtml()` first to strip
 * `<meta http-equiv="refresh">` (which bypasses sandbox/CSP self-navigation), `<style>`,
 * `<form>`, and active elements; the CSP forbids every load (no tracking pixel, no remote
 * content) and the sandbox forbids scripts whatever the HTML contains.
 */
export function frameDoc(html: string, domParser?: typeof DOMParser): string {
  const safe = sanitizeDraftHtml(html, domParser);
  return (
    "<!doctype html><html><head><meta charset=utf-8>" +
    // Images only as data: URLs, inlined by the page from GLPI (see inlineImages).
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">` +
    "<style>" +
    "body{font:14px/1.45 system-ui,sans-serif;margin:.5rem;color:#1d273b;word-wrap:break-word}" +
    "img{max-width:100%;height:auto}" +
    "table{border-collapse:collapse;width:100%;margin:.4rem 0}" +
    "th,td{border:1px solid #d9dbde;padding:.25rem .45rem;text-align:left;vertical-align:top}" +
    "th{background:#f8fafc;font-weight:600}" +
    "blockquote{border-left:3px solid #cbd5e1;margin:.4rem 0;padding:.2rem .75rem;color:#475569}" +
    "pre,code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;background:#f1f5f9;border-radius:3px}" +
    "code{padding:.1em .3em}" +
    "pre{padding:.5rem;overflow-x:auto;margin:.4rem 0}" +
    "pre code{padding:0;background:transparent}" +
    "ul,ol{padding-left:1.5rem;margin:.3rem 0}" +
    "</style>" +
    `</head><body>${safe}</body></html>`
  );
}

/** Same-origin image sources of a draft (documents uploaded to GLPI). */
export function imageSources(html: string): string[] {
  const out = new Set<string>();
  for (const [, raw = ""] of html.matchAll(/<img\b[^<>]*\bsrc\s*=\s*["']([^"'<>]+)["']/gi)) {
    const src = raw.replace(/&amp;/g, "&");
    if (DOCUMENT_SRC.test(src)) out.add(src);
  }
  return [...out];
}

/**
 * The sandboxed frame cannot load anything: the page fetches the draft's GLPI images itself
 * (same origin, the user's session, so GLPI's rights on the documents apply) and puts
 * them in as data: URLs. Cached per source.
 */
export async function inlineImages(
  html: string,
  cache: Map<string, Promise<string | null>>,
  fetchFn: typeof fetch = (...a) => fetch(...a),
): Promise<string> {
  let out = html;
  for (const src of imageSources(html)) {
    let p = cache.get(src);
    if (!p) {
      p = (async () => {
        try {
          const resp = await fetchFn(src, { credentials: "same-origin" });
          const blob = resp.ok ? await resp.blob() : null;
          const baseMime = (blob?.type ?? "").split(";")[0]!.trim().toLowerCase();
          if (!blob || !ALLOWED_IMAGE_MIME.has(baseMime) || blob.size > MAX_INLINED_IMAGE) return null;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let bin = "";
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return `data:${baseMime};base64,${btoa(bin)}`;
        } catch {
          return null;
        }
      })();
      cache.set(src, p);
      void p.then((val) => {
        if (val === null && cache.get(src) === p) cache.delete(src);
      });
    }
    const data = await p;
    if (data) {
      const esc = src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(src\\s*=\\s*["'])${esc.replace(/&/g, "(?:&|&amp;)")}(["'])`, "g"), `$1${data}$2`);
    }
  }
  return out;
}
