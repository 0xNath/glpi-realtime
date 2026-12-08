import { own, register } from "./i18n.ts";
import { h, icon } from "./dom.ts";
import type { ClientMsg, DraftKind, Holder, ServerMsg, ServerMsgOf } from "./protocol.ts";
import { SEL } from "./glpi.ts";

export type { DraftKind };

/**
 * Shared answer drafts (v2): multiple simultaneous drafts per item and kind
 * (followup, task, solution), voluntary handoff and takeover requests, form metadata
 * capture/restore, own-draft resume after reload, and a localStorage fallback.
 *
 * - The writer keeps GLPI's editor (TinyMCE); what they type (and form metadata) is
 *   shared as they type, without pasted data: images (shown as "[image]").
 * - Others see "Join" on each active draft and follow it live, read-only, in a
 *   sandboxed frame (no script, no remote content): another user's HTML never runs in
 *   this page.
 * - Followers can request ownership ("Request hand"); the active writer can accept or
 *   voluntarily release ("Hand off"). "Take over" is offered when the writer is away
 *   or released the draft.
 * - Own drafts from before a reload or another tab show "Resume your draft" / "Discard".
 */

/** GLPI answer blocks (`#new-{Class}-block`) whose drafts are shared. */
export const DRAFT_BLOCKS: Record<string, DraftKind> = {
  ITILFollowup: "followup",
  TicketTask: "task",
  ChangeTask: "task",
  ProblemTask: "task",
  ITILSolution: "solution",
};

const VALID_DRAFT_ID = /^[A-Za-z0-9_-]{1,32}$/;
const DRAFT_ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

export function isDraftKind(k: unknown): k is DraftKind {
  return k === "followup" || k === "task" || k === "solution";
}

export function isValidDraftId(id: unknown): id is string {
  return typeof id === "string" && VALID_DRAFT_ID.test(id);
}

/** Generates a short random draft id matching `[A-Za-z0-9_-]{1,32}`. */
export function newDraftId(len = 12): string {
  const bytes = new Uint8Array(len);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (let i = 0; i < len; i++) out += DRAFT_ID_ALPHABET[bytes[i]! & 63]!;
  return out;
}

export function draftKey(kind: DraftKind, draftId: string): string {
  return `${kind}:${draftId}`;
}

export interface DraftInfo {
  kind: DraftKind;
  draftId: string;
  writer: Holder | null;
  private: boolean;
  updated: number;
  away: boolean;
  rev: number;
}

export interface DraftRequester {
  id: number;
  name: string;
  conn: string;
}

export interface LocalDraft {
  html: string;
  private: boolean;
  meta: Record<string, string>;
  savedAt: number;
}

/** Largest draft the server accepts (bytes of HTML). */
export const MAX_HTML = 48 * 1024;
/** Pasted image limits (shared with server). */
export const MAX_IMAGE_BYTES = 256 * 1024;
export const MAX_IMAGES_PER_DRAFT = 8;
/** Limits on form metadata attached to a draft (shared with server). */
export const MAX_META_KEYS = 16;
export const MAX_META_KEY = 64;
export const MAX_META_VAL = 256;
/** localStorage fallback limits. */
export const LOCAL_MAX_BYTES = 48 * 1024;
export const LOCAL_TTL_MS = 24 * 60 * 60 * 1000;
export const LOCAL_MAX_KEYS = 25;
const LOCAL_KEY_PREFIX = "glpi-rt-draft:";
/** Maximum fixed-point passes before HTML pre-strippers fail closed to plain text. */
const MAX_STRIP_PASSES = 4;

const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const VALID_IMAGE_ID = /^[a-f0-9]{16,64}$/;
const VALID_B64 = /^[A-Za-z0-9+/]+=*$/;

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

function decodedBase64Bytes(b64: string): number {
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

const DATA_IMG_TAG = /<img\b[^<>]*\bsrc\s*=\s*(?:"(data:[^"]*)"|'(data:[^']*)'|(data:[^\s<>]*))[^<>]*>/gi;
const DATA_URL_B64 = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;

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

const PLACEHOLDER_IMG_TAG = /<img\b[^<>]*\bdata-glpi-rt-img\s*=\s*["']([a-f0-9]{16,64})["'][^<>]*>/gi;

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

const ENCODER = new TextEncoder();

function utf8Bytes(s: string): number {
  return ENCODER.encode(s).length;
}

const EXCLUDED_INPUT_TYPES = new Set(["hidden", "submit", "button", "reset", "file", "password", "image"]);
const EXCLUDED_FIELD_NAMES = new Set([
  "content",
  "id",
  "items_id",
  "itemtype",
  "tickets_id",
  "changes_id",
  "problems_id",
  "add",
  "update",
  "delete",
  "__proto__",
  "constructor",
  "prototype",
]);

function isMetaControl(el: Element): { name: string; tag: string; type: string } | null {
  const tag = el.tagName.toUpperCase();
  if (tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") return null;
  if ((el as HTMLInputElement).disabled) return null;
  const name = el.getAttribute("name")?.trim() ?? "";
  if (!name || name.startsWith("_") || EXCLUDED_FIELD_NAMES.has(name)) return null;
  const type = tag === "INPUT" ? (el.getAttribute("type")?.toLowerCase() ?? "text") : "";
  if (tag === "INPUT" && EXCLUDED_INPUT_TYPES.has(type)) return null;
  return { name, tag, type };
}

/**
 * Captures form metadata from an answer block (selects, checkboxes, radios, inputs),
 * excluding `content`, CSRF/hidden/identity fields, and empty defaults.
 * Bounded to 16 keys, key <= 64 UTF-8 bytes, value <= 256 UTF-8 bytes.
 */
export function captureMeta(block: Element): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const el of Array.from(block.querySelectorAll("input, select, textarea"))) {
    if (count >= MAX_META_KEYS) break;
    const ctrl = isMetaControl(el);
    if (!ctrl) continue;
    if (own(out, ctrl.name) !== undefined) continue;

    let val: string | null = null;
    if (ctrl.tag === "INPUT" && ctrl.type === "checkbox") {
      if ((el as HTMLInputElement).checked) val = "1";
    } else if (ctrl.tag === "INPUT" && ctrl.type === "radio") {
      if ((el as HTMLInputElement).checked) val = (el as HTMLInputElement).value;
    } else {
      const raw = (el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value ?? "";
      if (raw !== "" && !(raw === "0" && ctrl.name.endsWith("_id"))) val = raw;
    }

    if (val === null) continue;
    if (utf8Bytes(ctrl.name) > MAX_META_KEY || utf8Bytes(val) > MAX_META_VAL) continue;
    out[ctrl.name] = val;
    count++;
  }
  return out;
}

/**
 * Restores captured form metadata into an answer block, dispatching `change` events
 * (and jQuery `change` for Select2) so GLPI's UI updates cleanly.
 */
export function restoreMeta(block: Element, meta?: Record<string, string>): void {
  if (!meta || typeof meta !== "object") return;
  const $ = globalThis.jQuery;
  const Ev = block.ownerDocument?.defaultView?.Event ?? globalThis.Event;

  for (const el of Array.from(block.querySelectorAll("input, select, textarea"))) {
    const ctrl = isMetaControl(el);
    if (!ctrl) continue;
    const val = own(meta, ctrl.name);
    if (typeof val !== "string") continue;

    if (ctrl.tag === "INPUT" && ctrl.type === "checkbox") {
      const input = el as HTMLInputElement;
      const want = val === "1" || val === "true" || (val !== "0" && val !== "false" && val === input.value);
      if (input.checked !== want) {
        input.checked = want;
        if (Ev) input.dispatchEvent(new Ev("change", { bubbles: true }));
      }
    } else if (ctrl.tag === "INPUT" && ctrl.type === "radio") {
      const input = el as HTMLInputElement;
      const want = input.value === val;
      if (input.checked !== want) {
        input.checked = want;
        if (Ev) input.dispatchEvent(new Ev("change", { bubbles: true }));
      }
    } else if (ctrl.tag === "SELECT") {
      const select = el as HTMLSelectElement;
      const options = Array.from(select.querySelectorAll("option"));
      const match = options.find((o) => o.value === val);
      if (match && select.value !== val) {
        for (const o of options) o.selected = o === match;
        if (select.value !== val) {
          try {
            select.value = val;
          } catch {
            /* read-only in DOM shims once option.selected is set */
          }
        }
        if (Ev) select.dispatchEvent(new Ev("change", { bubbles: true }));
        if (typeof $ === "function") $(select).trigger?.("change");
      }
    } else {
      const field = el as HTMLInputElement | HTMLTextAreaElement;
      if (field.value !== val) {
        field.value = val;
        if (Ev) {
          field.dispatchEvent(new Ev("input", { bubbles: true }));
          field.dispatchEvent(new Ev("change", { bubbles: true }));
        }
      }
    }
  }
}

export function localDraftKey(room: string, kind: DraftKind, userId?: number): string {
  if (typeof userId === "number" && Number.isInteger(userId) && userId > 0) {
    return `glpi-rt-draft:u${userId}:${room}:${kind}`;
  }
  return `glpi-rt-draft:${room}:${kind}`;
}

function defaultStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Sweeps expired/corrupt `glpi-rt-draft:` entries and caps total keys (or evicts oldest on quota pressure). */
function pruneLocalDrafts(storage: Storage, now: number, maxKeys: number, keepKey?: string, evictFraction = 0): number {
  const live: { key: string; savedAt: number }[] = [];
  let removed = 0;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(LOCAL_KEY_PREFIX)) keys.push(k);
    }
    for (const k of keys) {
      if (k === keepKey) continue;
      let raw: string | null = null;
      try {
        raw = storage.getItem(k);
      } catch {
        continue;
      }
      if (!raw) {
        storage.removeItem(k);
        removed++;
        continue;
      }
      try {
        const p = JSON.parse(raw) as Partial<LocalDraft>;
        const savedAt = typeof p?.savedAt === "number" && Number.isFinite(p.savedAt) ? p.savedAt : -1;
        if (savedAt < 0 || now - savedAt > LOCAL_TTL_MS || savedAt > now + 60_000) {
          storage.removeItem(k);
          removed++;
        } else {
          live.push({ key: k, savedAt });
        }
      } catch {
        storage.removeItem(k);
        removed++;
      }
    }
    const budget = Math.max(0, keepKey ? maxKeys - 1 : maxKeys);
    let toDrop = Math.max(0, live.length - budget);
    if (evictFraction > 0 && live.length > 0) {
      toDrop = Math.max(toDrop, Math.max(1, Math.ceil(live.length * evictFraction)));
    }
    if (toDrop > 0) {
      live.sort((a, b) => a.savedAt - b.savedAt);
      const count = Math.min(toDrop, live.length);
      for (let i = 0; i < count; i++) {
        storage.removeItem(live[i]!.key);
        removed++;
      }
    }
  } catch {
    /* storage iteration unavailable */
  }
  return removed;
}

export function saveLocalDraft(
  room: string,
  kind: DraftKind,
  draft: Omit<LocalDraft, "savedAt">,
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
  userId?: number,
): boolean {
  if (!storage) return false;
  const key = localDraftKey(room, kind, userId);
  if (!draft.html.trim()) {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
    return false;
  }
  const payload = JSON.stringify({
    html: draft.html,
    private: !!draft.private,
    meta: draft.meta ?? {},
    savedAt: now,
  });
  if (utf8Bytes(payload) > LOCAL_MAX_BYTES) return false;
  pruneLocalDrafts(storage, now, LOCAL_MAX_KEYS, key);
  try {
    storage.setItem(key, payload);
    return true;
  } catch {
    // QuotaExceededError: evict half of the actually present live draft keys (at least 1) and retry.
    for (let attempt = 0; attempt < 3; attempt++) {
      const evicted = pruneLocalDrafts(storage, now, LOCAL_MAX_KEYS, key, 0.5);
      if (evicted === 0) break;
      try {
        storage.setItem(key, payload);
        return true;
      } catch {
        /* try evicting more */
      }
    }
    return false;
  }
}

export function loadLocalDraft(
  room: string,
  kind: DraftKind,
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
  userId?: number,
): LocalDraft | null {
  if (!storage) return null;
  const key = localDraftKey(room, kind, userId);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LocalDraft>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.html !== "string" ||
      !parsed.html.trim() ||
      typeof parsed.savedAt !== "number" ||
      !Number.isFinite(parsed.savedAt)
    ) {
      storage.removeItem(key);
      return null;
    }
    if (now - parsed.savedAt > LOCAL_TTL_MS || parsed.savedAt > now + 60_000) {
      storage.removeItem(key);
      return null;
    }
    const meta: Record<string, string> = {};
    if (parsed.meta && typeof parsed.meta === "object") {
      let count = 0;
      for (const [k, v] of Object.entries(parsed.meta)) {
        if (count >= MAX_META_KEYS) break;
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (typeof v === "string" && utf8Bytes(k) <= MAX_META_KEY && utf8Bytes(v) <= MAX_META_VAL) {
          meta[k] = v;
          count++;
        }
      }
    }
    return { html: parsed.html, private: !!parsed.private, meta, savedAt: parsed.savedAt };
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
    return null;
  }
}

export function clearLocalDraft(room: string, kind: DraftKind, storage: Storage | null = defaultStorage(), userId?: number): void {
  if (!storage) return;
  try {
    storage.removeItem(localDraftKey(room, kind, userId));
  } catch {
    /* ignore */
  }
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

/** Formats a relative age label from a millisecond timestamp. */
export function draftAge(
  savedAtMs: number,
  nowMs: number,
  ago: { now: string; m: (n: number) => string; h: (n: number) => string; d: (n: number) => string },
): string {
  const sec = Math.max(0, Math.floor((nowMs - savedAtMs) / 1000));
  if (sec < 60) return ago.now;
  if (sec < 3600) return ago.m(Math.floor(sec / 60));
  if (sec < 86_400) return ago.h(Math.floor(sec / 3600));
  return ago.d(Math.floor(sec / 86_400));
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

/**
 * GLPI's document endpoint (under GLPI's root path, whatever it is). The draft's HTML is
 * chosen by its writer and the follower's page fetches these with its own session: no
 * other GLPI page may be requested that way (logout, actions on GET).
 */
const DOCUMENT_SRC = /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/)*front\/document\.send\.php\?[A-Za-z0-9/._~?=&%+-]*$/;

/** Same-origin image sources of a draft (documents uploaded to GLPI). */
export function imageSources(html: string): string[] {
  const out = new Set<string>();
  for (const [, raw = ""] of html.matchAll(/<img\b[^<>]*\bsrc\s*=\s*["']([^"'<>]+)["']/gi)) {
    const src = raw.replace(/&amp;/g, "&");
    if (DOCUMENT_SRC.test(src)) out.add(src);
  }
  return [...out];
}

/** Largest image inlined in a followed draft. */
const MAX_IMAGE = 2 * 1024 * 1024;

/**
 * The sandboxed frame cannot load anything: the page fetches the draft's GLPI images itself
 * (same origin, the user's session, so GLPI's rights on the documents apply) and puts
 * them in as data: URLs. Cached per source.
 */
export async function inlineImages(html: string, cache: Map<string, Promise<string | null>>, fetchFn: typeof fetch = (...a) => fetch(...a)): Promise<string> {
  let out = html;
  for (const src of imageSources(html)) {
    let p = cache.get(src);
    if (!p) {
      p = (async () => {
        try {
          const resp = await fetchFn(src, { credentials: "same-origin" });
          const blob = resp.ok ? await resp.blob() : null;
          const baseMime = (blob?.type ?? "").split(";")[0]!.trim().toLowerCase();
          if (!blob || !ALLOWED_IMAGE_MIME.has(baseMime) || blob.size > MAX_IMAGE) return null;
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

type Lang = "fr" | "en";
const KIND_NAME = register<Record<Lang, Record<DraftKind, string>>>("drafts.kinds", {
  fr: { followup: "suivi", task: "tâche", solution: "solution" },
  en: { followup: "followup", task: "task", solution: "solution" },
});
const TEXT = register("drafts", {
  fr: {
    join: "Rejoindre",
    leave: "Quitter",
    take: "Prendre la suite",
    requestHand: "Demander la main",
    requested: "Main demandée",
    handOff: "Céder la main",
    accept: "Céder",
    dismiss: "Ignorer",
    resume: "Reprendre votre brouillon",
    discard: "Supprimer",
    restoreLocal: "Restaurer",
    localSaved: "Un brouillon local a été enregistré précédemment.",
    localSavedAge: (age: string) => `Brouillon local enregistré (${age}).`,
    savedAgo: (age: string) => `Enregistré ${age}`,
    ago: { now: "à l'instant", m: (n: number) => `il y a ${n} min`, h: (n: number) => `il y a ${n} h`, d: (n: number) => `il y a ${n} j` },
    requestFrom: (n: string) => `${n} demande à reprendre ce brouillon`,
    handedOff: "Vous avez cédé la main sur ce brouillon.",
    handedOffTo: (n: string) => `Vous avez cédé la main à ${n}.`,
    ownDraft: (k: string) => `Votre brouillon de ${k} en cours`,
    available: (k: string) => `Brouillon de ${k} disponible`,
    writing: (n: string, k: string) => `Brouillon de ${k} en cours par ${n}`,
    left: (n: string, k: string) => `Brouillon de ${k} laissé par ${n}`,
    taken: (n: string) => `${n} a pris la suite de ce brouillon : envoyez-le seulement si vous en êtes sûr.`,
    shared: (n: string) => `${n} rédige déjà ce brouillon partagé : le vôtre reste personnel.`,
    tooLarge: "Brouillon trop volumineux pour être partagé.",
    tooMany: "Trop de brouillons partagés sur cet élément : le vôtre reste personnel.",
    statusShared: "Brouillon partagé en direct",
    statusSharedHint: "Vos collègues peuvent suivre ce brouillon en direct ; il est conservé si vous rechargez la page.",
    statusLocal: "Brouillon enregistré localement",
    statusLocalHint: "Enregistré dans ce navigateur uniquement ; il pourra être restauré si vous rechargez la page.",
    syncing: "Synchronisation…",
    requestersOne: "1 demande de reprise",
    requestersMany: (n: number) => `${n} demandes de reprise`,
  },
  en: {
    join: "Join",
    leave: "Leave",
    take: "Take over",
    requestHand: "Request hand",
    requested: "Requested",
    handOff: "Hand off",
    accept: "Accept",
    dismiss: "Dismiss",
    resume: "Resume your draft",
    discard: "Discard",
    restoreLocal: "Restore",
    localSaved: "A local draft was saved earlier.",
    localSavedAge: (age: string) => `Local draft saved (${age}).`,
    savedAgo: (age: string) => `Saved ${age}`,
    ago: { now: "just now", m: (n: number) => `${n} min ago`, h: (n: number) => `${n} h ago`, d: (n: number) => `${n} d ago` },
    requestFrom: (n: string) => `${n} requests to take over this draft`,
    handedOff: "You handed off this draft.",
    handedOffTo: (n: string) => `You handed off this draft to ${n}.`,
    ownDraft: (k: string) => `Your unfinished ${k} draft`,
    available: (k: string) => `Available ${k} draft`,
    writing: (n: string, k: string) => `${k} draft being written by ${n}`,
    left: (n: string, k: string) => `${k} draft left by ${n}`,
    taken: (n: string) => `${n} took over this draft: only send it if you are sure.`,
    shared: (n: string) => `${n} already writes this shared draft: yours stays personal.`,
    tooLarge: "Draft too large to be shared.",
    tooMany: "Too many shared drafts on this item: yours stays personal.",
    statusShared: "Live shared draft",
    statusSharedHint: "Colleagues can view this draft live; it is preserved if you reload the page.",
    statusLocal: "Draft saved locally",
    statusLocalHint: "Saved in this browser only; it can be restored if you reload the page.",
    syncing: "Syncing…",
    requestersOne: "1 handoff request",
    requestersMany: (n: number) => `${n} handoff requests`,
  },
});

export interface DraftClient {
  conn: string | null;
  user: { id: number } | null;
  state?: string;
  isJoined?(room: string): boolean;
  onState?(cb: (s: string) => void): () => void;
  send(msg: ClientMsg): number;
  on<K extends ServerMsg["t"]>(type: K, h: (msg: ServerMsgOf<K>) => void): () => void;
}

export interface Editor {
  getContent(): string;
  setContent(html: string): void;
  on(events: string, fn: () => void): void;
}

export interface SharedDraftsOptions {
  storage?: Storage | null;
  now?: () => number;
}

/**
 * The TinyMCE editor of an answer block. Looks at least once (timeout 0: right now), then
 * every 200 ms until `timeoutMs`, since GLPI loads the form and starts TinyMCE late.
 */
export async function findEditor(block: Element, timeoutMs: number, tm: TinyMceGlobal | undefined = globalThis.tinymce): Promise<Editor | null> {
  const started = Date.now();
  for (;;) {
    const area = block.querySelector<HTMLTextAreaElement>("textarea[name='content']");
    const ed = area?.id ? (tm ?? globalThis.tinymce)?.get?.(area.id) : null;
    if (ed && ed.initialized !== false) return ed;
    if (Date.now() - started >= timeoutMs) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder();

/** Base debounce for small drafts (ms). */
export const DRAFT_DEBOUNCE_MIN_MS = 700;
/** Upper debounce cap for very large rich-text drafts (ms) to save WAN/VPN bandwidth. */
export const DRAFT_DEBOUNCE_MAX_MS = 2_000;
const DRAFT_ADAPTIVE_LOW_BYTES = 4 * 1024;
const DRAFT_ADAPTIVE_HIGH_BYTES = 16 * 1024;

/** Adaptive debounce: 700 ms up to 4 KiB, scaling linearly up to 2 000 ms at >= 16 KiB. */
export function draftDebounceMs(htmlBytes: number): number {
  if (!Number.isFinite(htmlBytes) || htmlBytes <= DRAFT_ADAPTIVE_LOW_BYTES) return DRAFT_DEBOUNCE_MIN_MS;
  if (htmlBytes >= DRAFT_ADAPTIVE_HIGH_BYTES) return DRAFT_DEBOUNCE_MAX_MS;
  const ratio = (htmlBytes - DRAFT_ADAPTIVE_LOW_BYTES) / (DRAFT_ADAPTIVE_HIGH_BYTES - DRAFT_ADAPTIVE_LOW_BYTES);
  return Math.round(DRAFT_DEBOUNCE_MIN_MS + ratio * (DRAFT_DEBOUNCE_MAX_MS - DRAFT_DEBOUNCE_MIN_MS));
}

export interface DraftPatch {
  prefix: number;
  suffix: number;
  insert: string;
}

/**
 * Computes a UTF-8 byte-offset prefix/suffix patch transforming `prev` into `next`.
 * Always aligns offsets to UTF-8 code-point boundaries (matching Rust's `is_char_boundary`).
 * Returns null when `prev === next` or when sending a full `draft` is smaller/simpler.
 */
export function computeDraftPatch(prev: string, next: string): DraftPatch | null {
  if (prev === next) return null;
  const a = UTF8_ENC.encode(prev);
  const b = UTF8_ENC.encode(next);
  const minLen = Math.min(a.length, b.length);

  let prefix = 0;
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  // Back up if we stopped inside a multibyte UTF-8 sequence (continuation bytes 10xxxxxx).
  while (prefix > 0 && ((a[prefix]! & 0xc0) === 0x80 || (b[prefix]! & 0xc0) === 0x80)) prefix--;

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  // Trim suffix back to a UTF-8 code-point start byte in both buffers.
  while (
    suffix > 0 &&
    ((a[a.length - suffix]! & 0xc0) === 0x80 || (b[b.length - suffix]! & 0xc0) === 0x80)
  ) {
    suffix--;
  }

  const unchanged = prefix + suffix;
  const insertBytes = b.subarray(prefix, b.length - suffix);
  // Only patch when it meaningfully saves wire bytes (at least 64 unchanged bytes & >= 25% savings).
  if (unchanged < 64 || insertBytes.length * 4 >= b.length * 3) return null;
  return { prefix, suffix, insert: UTF8_DEC.decode(insertBytes) };
}

interface LastSentDraft {
  conn: string;
  html: string;
  priv: boolean;
  metaKey: string;
  /** Server-confirmed revision from `draft_info` (0 while awaiting confirmation). */
  rev: number;
  /** Highest known revision before this send was dispatched (guards against stale replays). */
  afterRev: number;
}

export class SharedDrafts {
  private readonly doc: Document;
  private readonly client: DraftClient;
  private readonly room: string;
  private readonly lang: Lang;
  private readonly storage: Storage | null;
  private readonly now: () => number;
  /** Active drafts keyed by `${kind}:${draft_id}`. */
  private readonly infos = new Map<string, DraftInfo>();
  /** Draft we write: kind, draftId, block, whether shared with server, and whether saved locally. */
  private writing: {
    kind: DraftKind;
    draftId: string;
    block: Element;
    shared: boolean;
    localSaved: boolean;
    /** True once the draft exists on the server (sent via `draft` or taken over). */
    serverLive?: boolean;
    /** True while the local HTML exceeds `MAX_HTML` (cleared when shrunk back under limit). */
    tooLarge?: boolean;
    /** True while `continueWith` is populating TinyMCE/meta to suppress spurious `scheduleSave`. */
    initializing?: boolean;
    /** True while `handoff()` is flushing pending edits asynchronously before sending `draft_handoff`. */
    handingOff?: boolean;
    lastSent?: LastSentDraft | null;
    inFlight?: number;
    timer?: ReturnType<typeof setTimeout> | undefined;
  } | null = null;
  private watching: { kind: DraftKind; draftId: string; key: string } | null = null;
  private readonly frames = new Map<string, HTMLIFrameElement>();
  /** Monotonic per-draft preview sequence so slow async image fetches never overwrite newer revisions. */
  private readonly frameSeq = new Map<string, number>();
  private readonly pending = new Map<number, string>();
  /** In-flight `draft_patch` request IDs: a stale-rev `bad_request` triggers a full resend. */
  private readonly pendingPatches = new Map<number, string>();
  /** Connection ID whose server rejected `draft_patch` as an unknown variant (rolling upgrade fallback). */
  private patchUnsupportedConn: string | null = null;
  private readonly images = new Map<string, Promise<string | null>>();
  /** Pasted images already uploaded for the current draft (`${kind}:${draftId}:${imageId}`). */
  private readonly uploadedImages = new Set<string>();
  /** In-flight `draft_image_put` request IDs mapped to their `uploadedImages` key (evicted on error). */
  private readonly pendingImagePuts = new Map<number, string>();
  /** In-flight `draft_handoff` request IDs so server errors restore writer sharing instead of stranding the tab. */
  private readonly pendingHandoffs = new Map<number, { key: string; block: Element }>();
  /** Cached pasted images fetched via `draft_image_get` (`${kind}:${draftId}:${imageId}`). */
  private readonly draftImages = new Map<string, Promise<{ mime: string; data: string } | null>>();
  /** In-flight `draft_image_get` requests keyed by correlation `id`. */
  private readonly imageRequests = new Map<number, (img: { mime: string; data: string } | null) => void>();
  private readonly boundBlocks = new WeakSet<Element>();
  private readonly boundEditors = new WeakSet<Editor>();
  private readonly requested = new Set<string>();
  private readonly incomingRequests = new Map<string, DraftRequester>();
  /** True while local edits are waiting for the debounce timer to flush. */
  private pendingSync = false;
  private readonly onBeforeUnload = (e: BeforeUnloadEvent): void => {
    if (!this.pendingSync) return;
    e.preventDefault();
    e.returnValue = "";
  };
  private readonly offState: (() => void) | undefined;
  /** Called when placeholders must be drawn again (infos/watch/request changed). */
  onChange: () => void = () => {};
  /** Called when a draft is resumed/taken over into this tab's answer block. */
  onContinue: (kind: DraftKind, block?: Element) => void = () => {};

  constructor(doc: Document, client: DraftClient, room: string, lang: string, opts: SharedDraftsOptions = {}) {
    this.doc = doc;
    this.client = client;
    this.room = room;
    this.lang = lang.slice(0, 2).toLowerCase() === "fr" ? "fr" : "en";
    this.storage = opts.storage !== undefined ? opts.storage : defaultStorage();
    this.now = opts.now ?? (() => Date.now());

    doc.addEventListener("shown.bs.collapse", (e) => void this.opened(e.target as Element));
    doc.addEventListener("hidden.bs.collapse", (e) => {
      if (this.writing?.block === e.target) this.stopWriting();
    });
    doc.defaultView?.addEventListener("beforeunload", this.onBeforeUnload);
    doc.addEventListener(
      "submit",
      (e) => {
        if (e.defaultPrevented) return;
        const w = this.writing;
        if (w && w.block.contains(e.target as Node)) {
          const uid = this.localUserId();
          if (uid !== null) clearLocalDraft(this.room, w.kind, this.storage, uid);
          this.stopWriting();
        }
      },
      false,
    );

    client.on("draft_info", (m) => {
      if (m.room !== room || !isDraftKind(m.kind) || !isValidDraftId(m.draft_id)) return;
      const key = draftKey(m.kind, m.draft_id);
      const was = this.infos.get(key);
      if (m.writer || m.away) {
        this.infos.set(key, {
          kind: m.kind,
          draftId: m.draft_id,
          writer: m.writer ?? null,
          private: !!m.private,
          updated: typeof m.updated === "number" ? m.updated : 0,
          away: !!m.away,
          rev: typeof m.rev === "number" ? m.rev : 0,
        });
      } else {
        this.infos.delete(key);
        this.requested.delete(key);
        this.frameSeq.delete(key);
        const imgPrefix = `${key}:`;
        for (const k of Array.from(this.draftImages.keys())) {
          if (k.startsWith(imgPrefix)) this.draftImages.delete(k);
        }
        if (this.watching?.key === key) {
          this.frames.delete(key);
          this.watching = null;
        }
      }
      if (was?.writer?.conn !== m.writer?.conn) this.requested.delete(key);
      if (m.away || !m.writer || m.writer.conn !== client.conn) {
        // Clear completed/superseded handoff trackers for this draft so DOM block refs do not linger.
        for (const [reqId, h] of Array.from(this.pendingHandoffs.entries())) {
          if (h.key === key) this.pendingHandoffs.delete(reqId);
        }
      }
      // Someone took over the draft we were writing, OR our own write/patch rev was confirmed.
      const w = this.writing;
      if (w && w.kind === m.kind && w.draftId === m.draft_id && w.shared && m.writer) {
        if (m.writer.conn !== client.conn) {
          w.shared = false;
          w.tooLarge = false;
          w.lastSent = null;
          w.inFlight = 0;
          this.incomingRequests.clear();
          this.clearWriterUi(w.block);
          this.note(w.block, TEXT[this.lang].taken(m.writer.name), "taken");
        } else if (typeof m.rev === "number" && m.rev > 0) {
          const prevRev = was?.rev ?? 0;
          if (m.rev > prevRev && (w.inFlight ?? 0) > 0) {
            const delta = prevRev > 0 ? Math.max(1, m.rev - prevRev) : Math.max(1, m.rev - (w.lastSent?.afterRev ?? 0));
            w.inFlight = Math.max(0, (w.inFlight ?? 0) - delta);
            if (w.inFlight === 0 && w.lastSent && w.lastSent.conn === client.conn && m.rev > w.lastSent.afterRev) {
              w.lastSent.rev = m.rev;
              this.pending.clear();
              this.pendingPatches.clear();
            }
          }
        }
      }
      const changed =
        was?.writer?.conn !== m.writer?.conn ||
        was?.away !== !!m.away ||
        (!was && !!(m.writer || m.away)) ||
        (!!was && !m.writer && !m.away);
      if (changed) this.onChange();
    });

    client.on("draft", (m) => {
      if (m.room !== room || !isDraftKind(m.kind) || !isValidDraftId(m.draft_id)) return;
      const kind = m.kind;
      const key = draftKey(kind, m.draft_id);
      if (m.draft?.writer?.conn && m.draft.writer.conn === client.conn) {
        if (!(this.writing?.shared && this.writing.kind === kind && this.writing.draftId === m.draft_id)) {
          void this.continueWith(kind, m.draft_id, m.draft.html, !!m.draft.private, m.draft.meta);
        }
        return;
      }
      const frame = this.frames.get(key);
      if (frame) {
        const html = m.draft?.html ?? "";
        const dp = this.doc.defaultView?.DOMParser;
        const seq = (this.frameSeq.get(key) ?? 0) + 1;
        this.frameSeq.set(key, seq);
        frame.srcdoc = frameDoc(html, dp);
        // Then with pasted draft images and GLPI's document images, once fetched.
        const hasDocImgs = imageSources(html).length > 0;
        const hasDraftImgs = draftImageIds(html).length > 0;
        if (hasDocImgs || hasDraftImgs) {
          void (async () => {
            let full = hasDraftImgs ? await this.resolveDraftImages(kind, m.draft_id, html) : html;
            if (hasDocImgs) full = await inlineImages(full, this.images);
            if (this.frameSeq.get(key) === seq && this.frames.get(key) === frame && full !== html) {
              frame.srcdoc = frameDoc(full, dp);
            }
          })();
        }
      }
      if (!m.draft && this.watching?.key === key) this.unwatch();
    });

    client.on("draft_image", (m) => {
      if (m.room !== room || m.id === undefined) return;
      const resolve = this.imageRequests.get(m.id);
      if (!resolve) return;
      this.imageRequests.delete(m.id);
      if (isAllowedImageMime(m.mime) && isValidBase64(m.data) && decodedBase64Bytes(m.data) <= MAX_IMAGE_BYTES) {
        resolve({ mime: m.mime, data: m.data });
      } else {
        resolve(null);
      }
    });

    client.on("draft_image_ok", (m) => {
      if (m.room !== room || m.id === undefined) return;
      this.pendingImagePuts.delete(m.id);
    });

    client.on("draft_request", (m) => {
      if (m.room !== room || !isDraftKind(m.kind) || !isValidDraftId(m.draft_id)) return;
      const w = this.writing;
      if (!w?.shared || w.kind !== m.kind || w.draftId !== m.draft_id) return;
      const by = m.by as DraftRequester | undefined;
      if (!by || typeof by.conn !== "string" || !by.conn || by.conn === client.conn) return;
      this.incomingRequests.set(by.conn, { id: by.id, name: by.name || "?", conn: by.conn });
      this.renderRequestBanners(w.block);
      this.renderWriterBar(w.block);
    });

    client.on("error", (m) => {
      if (m.id !== undefined) {
        const resolveImg = this.imageRequests.get(m.id);
        if (resolveImg) {
          this.imageRequests.delete(m.id);
          resolveImg(null);
          return;
        }
        const putKey = this.pendingImagePuts.get(m.id);
        if (putKey !== undefined) {
          this.pendingImagePuts.delete(m.id);
          this.uploadedImages.delete(putKey);
          return;
        }
        const handoff = this.pendingHandoffs.get(m.id);
        if (handoff) {
          this.pendingHandoffs.delete(m.id);
          const cur = this.writing;
          // Only restore live sharing on transient/invalid-target errors; never override `locked`
          // (someone else took over) or `forbidden` (rights revoked).
          const recoverable = m.code === "internal" || m.code === "bad_request" || m.code === "rate_limited";
          if (recoverable && cur && cur.block === handoff.block && draftKey(cur.kind, cur.draftId) === handoff.key) {
            cur.shared = true;
            cur.serverLive = true;
            cur.lastSent = null;
            cur.block.querySelector(".glpi-rt-draft-note")?.remove();
            this.renderWriterBar(cur.block);
          }
          return;
        }
      }
      const key = m.id !== undefined ? this.pending.get(m.id) : undefined;
      const patchKey = m.id !== undefined ? this.pendingPatches.get(m.id) : undefined;
      const w = this.writing;
      if (m.id !== undefined) {
        this.pending.delete(m.id);
        this.pendingPatches.delete(m.id);
      }
      if (patchKey && w && draftKey(w.kind, w.draftId) === patchKey && m.code === "bad_request") {
        // Stale base_rev or older server without `draft_patch`: fall back seamlessly to full `draft`.
        if (w.inFlight && w.inFlight > 0) w.inFlight--;
        if (typeof m.message === "string" && m.message.includes("unknown variant")) {
          this.patchUnsupportedConn = this.client.conn;
        }
        w.lastSent = null;
        if (w.shared) void this.share();
        return;
      }
      if (m.id === undefined && m.code === "rate_limited" && w?.shared && (w.inFlight ?? 0) > 0) {
        // Server-level rate limit drops the frame without echoing an id: reset inFlight so delta patches recover.
        w.inFlight = 0;
        w.lastSent = null;
        this.pending.clear();
        this.pendingPatches.clear();
        return;
      }
      if (!key || !w || draftKey(w.kind, w.draftId) !== key) return;
      if (w.inFlight && w.inFlight > 0) w.inFlight--;
      w.lastSent = null;
      if (m.code === "locked") {
        w.shared = false;
        w.tooLarge = false;
        this.incomingRequests.clear();
        this.clearWriterUi(w.block);
        this.note(w.block, TEXT[this.lang].shared(this.infos.get(key)?.writer?.name ?? "?"), "shared");
      } else if (m.code === "forbidden") {
        // Not shared: only those who may see private answers share theirs (the form works as usual).
        w.shared = false;
        w.tooLarge = false;
        this.incomingRequests.clear();
        this.clearWriterUi(w.block);
      } else if (m.code === "too_many_drafts") {
        w.shared = false;
        w.tooLarge = false;
        this.incomingRequests.clear();
        this.clearWriterUi(w.block);
        this.note(w.block, TEXT[this.lang].tooMany, "too-many");
      } else if (m.code === "too_large") {
        w.tooLarge = true;
        this.note(w.block, TEXT[this.lang].tooLarge, "too-large");
      }
    });

    client.on("subscribed", (m) => {
      // Reconnected: Valkey may have dropped pasted image keys while offline; re-upload on next share.
      if (m.room === room) {
        this.uploadedImages.clear();
        this.pendingImagePuts.clear();
        if (this.writing) {
          this.writing.lastSent = null;
          this.writing.inFlight = 0;
          this.renderWriterBar(this.writing.block);
          if (this.writing.shared && !this.writing.initializing) void this.share();
        }
      }
    });

    this.offState = client.onState?.(() => {
      if (this.writing) this.renderWriterBar(this.writing.block);
    });
  }

  private isOnline(): boolean {
    if (!this.client.conn) return false;
    if (this.client.state !== undefined && this.client.state !== "open") return false;
    if (this.client.isJoined !== undefined && !this.client.isJoined(this.room)) return false;
    return true;
  }

  /** Returns the DraftInfo for `(kind, draftId)`, or the first draft of `kind` if `draftId` is omitted. */
  info(kind: DraftKind, draftId?: string): DraftInfo | undefined {
    if (draftId !== undefined) return this.infos.get(draftKey(kind, draftId));
    for (const d of this.infos.values()) {
      if (d.kind === kind) return d;
    }
    return undefined;
  }

  /** All known drafts in this room. */
  all(): DraftInfo[] {
    return [...this.infos.values()];
  }

  /** Drafts of `kind` currently written by `uid` (excluding our own active tab). */
  forUser(kind: DraftKind, uid: number): DraftInfo[] {
    const out: DraftInfo[] = [];
    for (const d of this.infos.values()) {
      if (d.kind === kind && d.writer?.id === uid && d.writer.conn !== this.client.conn) out.push(d);
    }
    return out;
  }

  /** Our own drafts from before a reload or from another tab. */
  ownDrafts(): DraftInfo[] {
    const myId = this.client.user?.id;
    if (myId === undefined) return [];
    return [...this.infos.values()].filter((d) => d.writer?.id === myId && d.writer.conn !== this.client.conn);
  }

  /** Drafts whose writer left (or released them): shown even without an "is writing" placeholder. */
  leftBehind(): DraftInfo[] {
    return [...this.infos.values()].filter((d) => d.away && d.writer?.conn !== this.client.conn);
  }

  /**
   * Drafts that need their own card in the timeline (not attached to a composing placeholder
   * and not actively written in this tab): left-behind drafts, released drafts, own drafts
   * from another session/reload, and additional concurrent drafts.
   */
  standaloneDrafts(attachedKeys: ReadonlySet<string>): DraftInfo[] {
    return [...this.infos.values()].filter((d) => {
      if (d.writer?.conn === this.client.conn) return false;
      return !attachedKeys.has(draftKey(d.kind, d.draftId));
    });
  }

  isOwnOtherSession(info: DraftInfo): boolean {
    return !!info.writer && this.client.user !== null && info.writer.id === this.client.user.id && info.writer.conn !== this.client.conn;
  }

  cardLabel(info: DraftInfo): string {
    const t = TEXT[this.lang];
    const kindName = KIND_NAME[this.lang][info.kind];
    if (this.isOwnOtherSession(info)) return t.ownDraft(kindName);
    if (!info.writer) return t.available(kindName);
    if (info.away) return t.left(info.writer.name, kindName);
    return t.writing(info.writer.name, kindName);
  }

  leftLabel(kind: DraftKind, info: DraftInfo): string {
    return TEXT[this.lang].left(info.writer?.name ?? "?", KIND_NAME[this.lang][kind]);
  }

  /** Buttons and live view for a draft card or composing placeholder. */
  decorate(el: HTMLElement, info: DraftInfo): void {
    const body = el.querySelector(SEL.cardBody) ?? el;
    body.querySelector(".glpi-rt-draft-actions")?.remove();
    body.querySelector(".glpi-rt-draft-own-meta")?.remove();
    const key = draftKey(info.kind, info.draftId);
    const keepView =
      info.writer?.conn !== this.client.conn &&
      !this.isOwnOtherSession(info) &&
      this.watching?.key === key &&
      this.frames.has(key);
    const existingView = body.querySelector(".glpi-rt-draft-view");
    const keepExistingView = keepView && existingView !== null && existingView.contains(this.frames.get(key)!);
    if (!keepExistingView) existingView?.remove();
    if (info.writer?.conn === this.client.conn) return;

    const t = TEXT[this.lang];
    const actions = h("div", { class: "glpi-rt-draft-actions" });

    if (this.isOwnOtherSession(info)) {
      const nowMs = this.now();
      const age = info.updated > 0 ? draftAge(info.updated > 1e12 ? info.updated : info.updated * 1000, nowMs, t.ago) : "";
      const uid = this.localUserId();
      const local = uid !== null ? loadLocalDraft(this.room, info.kind, this.storage, nowMs, uid) : null;
      const preview = local ? draftPreview(local.html) : "";
      if (age || preview) {
        body.append(
          h(
            "div",
            { class: "glpi-rt-draft-own-meta" },
            age ? h("div", { class: "glpi-rt-draft-age", text: t.savedAgo(age) }) : null,
            preview ? h("div", { class: "glpi-rt-draft-preview", text: preview }) : null,
          ),
        );
      }
      actions.append(
        h("button", {
          type: "button",
          class: "btn btn-sm btn-primary",
          text: t.resume,
          onclick: () => this.take(info.kind, info.draftId),
        }),
        h("button", {
          type: "button",
          class: "btn btn-sm btn-outline-danger",
          text: t.discard,
          onclick: () => this.discard(info.kind, info.draftId),
        }),
      );
      body.append(actions);
      return;
    }

    if (this.watching?.key === key) {
      if (!keepExistingView) {
        const frame =
          this.frames.get(key) ??
          (h("iframe", {
            sandbox: "",
            title: KIND_NAME[this.lang][info.kind],
            referrerpolicy: "no-referrer",
          }) as HTMLIFrameElement);
        this.frames.set(key, frame);
        body.append(h("div", { class: "glpi-rt-draft-view" }, frame));
      }
      actions.append(
        h("button", {
          type: "button",
          class: "btn btn-sm btn-outline-secondary",
          text: t.leave,
          onclick: () => this.unwatch(),
        }),
      );
    } else {
      actions.append(
        h(
          "button",
          {
            type: "button",
            class: "btn btn-sm btn-outline-secondary",
            onclick: () => this.watch(info.kind, info.draftId),
          },
          icon("eye"),
          " ",
          t.join,
        ),
      );
    }

    if (info.away || !info.writer) {
      actions.append(
        h("button", {
          type: "button",
          class: "btn btn-sm btn-primary",
          text: t.take,
          onclick: () => this.take(info.kind, info.draftId),
        }),
      );
    } else {
      const asked = this.requested.has(key);
      actions.append(
        h("button", {
          type: "button",
          class: "btn btn-sm btn-outline-primary",
          text: asked ? t.requested : t.requestHand,
          disabled: asked,
          onclick: () => this.requestHand(info.kind, info.draftId),
        }),
      );
    }
    body.append(actions);
  }

  private watch(kind: DraftKind, draftId: string): void {
    const key = draftKey(kind, draftId);
    if (this.watching && this.watching.key !== key) this.unwatch();
    this.watching = { kind, draftId, key };
    this.client.send({ t: "draft_watch", room: this.room, kind, draft_id: draftId, on: true });
    this.onChange();
  }

  private unwatch(): void {
    if (!this.watching) return;
    const { kind, draftId, key } = this.watching;
    this.client.send({ t: "draft_watch", room: this.room, kind, draft_id: draftId, on: false });
    this.frames.delete(key);
    this.watching = null;
    this.onChange();
  }

  private take(kind: DraftKind, draftId: string): void {
    this.client.send({ t: "draft_take", room: this.room, kind, draft_id: draftId });
  }

  private discard(kind: DraftKind, draftId: string): void {
    this.client.send({ t: "draft_end", room: this.room, kind, draft_id: draftId });
    const uid = this.localUserId();
    if (uid !== null) clearLocalDraft(this.room, kind, this.storage, uid);
  }

  private requestHand(kind: DraftKind, draftId: string): void {
    const key = draftKey(kind, draftId);
    this.requested.add(key);
    this.client.send({ t: "draft_request", room: this.room, kind, draft_id: draftId });
    this.onChange();
  }

  private handoff(toConn?: string, toName?: string): void {
    const w = this.writing;
    if (!w?.shared || w.tooLarge || w.handingOff || !this.isOnline()) return;
    if (w.timer !== undefined || this.pendingSync) {
      // Flush pending local keystrokes before handing off so the recipient gets the latest text.
      clearTimeout(w.timer);
      w.timer = undefined;
      w.handingOff = true;
      void this.share()
        .then(() => {
          if (this.writing === w && w.shared && !w.tooLarge && this.isOnline()) {
            this.finishHandoff(w, toConn, toName);
          }
        })
        .finally(() => {
          w.handingOff = false;
        });
      return;
    }
    this.finishHandoff(w, toConn, toName);
  }

  private finishHandoff(w: NonNullable<SharedDrafts["writing"]>, toConn?: string, toName?: string): void {
    if (!this.isOnline() || w.tooLarge) return;
    clearTimeout(w.timer);
    w.timer = undefined;
    this.pendingSync = false;
    const msg: ClientMsg = toConn
      ? { t: "draft_handoff", room: this.room, kind: w.kind, draft_id: w.draftId, to_conn: toConn }
      : { t: "draft_handoff", room: this.room, kind: w.kind, draft_id: w.draftId };
    const reqId = this.client.send(msg);
    if (this.pendingHandoffs.size >= 32) {
      const oldest = this.pendingHandoffs.keys().next().value;
      if (oldest !== undefined) this.pendingHandoffs.delete(oldest);
    }
    this.pendingHandoffs.set(reqId, { key: draftKey(w.kind, w.draftId), block: w.block });
    w.shared = false;
    w.serverLive = false;
    w.tooLarge = false;
    w.lastSent = null;
    w.inFlight = 0;
    this.incomingRequests.clear();
    this.uploadedImages.clear();
    this.pending.clear();
    this.pendingPatches.clear();
    this.clearWriterUi(w.block);
    const t = TEXT[this.lang];
    this.note(w.block, toName ? t.handedOffTo(toName) : t.handedOff, "handed-off");
  }

  private blockOf(kind: DraftKind): Element | null {
    for (const [cls, k] of Object.entries(DRAFT_BLOCKS)) {
      const el = this.doc.getElementById(SEL.answerBlock(cls));
      if (k === kind && el) return el;
    }
    return null;
  }

  private kindOf(block: Element): DraftKind | null {
    const [, cls] = block.id.match(/^new-(\w+)-block$/) ?? [];
    return cls ? (own(DRAFT_BLOCKS, cls) ?? null) : null;
  }

  /** GLPI loads the answer form when the block opens: wait for its editor. */
  private editorIn(block: Element, timeoutMs = 10_000): Promise<Editor | null> {
    return findEditor(block, timeoutMs);
  }

  private hasOwnServerDraft(kind: DraftKind): boolean {
    const myId = this.client.user?.id;
    if (myId === undefined) return false;
    for (const d of this.infos.values()) {
      if (d.kind === kind && d.writer?.id === myId) return true;
    }
    return false;
  }

  private bindEditor(block: Element, ed: Editor): void {
    const schedule = () => this.scheduleSave();
    if (!this.boundEditors.has(ed)) {
      this.boundEditors.add(ed);
      ed.on("input change keyup undo redo SetContent", schedule);
    }
    if (!this.boundBlocks.has(block)) {
      this.boundBlocks.add(block);
      block.addEventListener("change", schedule);
    }
  }

  private scheduleSave(markPending = true): void {
    const w = this.writing;
    if (!w || w.initializing) return;
    clearTimeout(w.timer);
    if (markPending && !this.pendingSync) {
      this.pendingSync = true;
      this.renderWriterBar(w.block);
    }
    const approxBytes = w.lastSent ? w.lastSent.html.length : 0;
    w.timer = setTimeout(() => void this.share(), draftDebounceMs(approxBytes));
  }

  private async opened(block: Element): Promise<void> {
    const kind = this.kindOf(block);
    if (!kind) return;
    const resuming = this.writing?.block === block;
    if (!resuming) {
      if (this.writing) this.stopWriting();
      this.writing = { kind, draftId: newDraftId(), block, shared: true, localSaved: false, serverLive: false };
      this.incomingRequests.clear();
      this.renderWriterBar(block);
      if (!this.hasOwnServerDraft(kind)) {
        const uid = this.localUserId();
        const local = uid !== null ? loadLocalDraft(this.room, kind, this.storage, this.now(), uid) : null;
        if (local) this.renderLocalBanner(block, kind, local);
      }
    }
    const ed = await this.editorIn(block);
    if (!ed || this.writing?.block !== block) return;
    this.bindEditor(block, ed);
    // What was typed (or prefilled by a GLPI template) before we listened is shared right away.
    if (!resuming && ed.getContent().trim()) {
      void this.share();
    }
  }

  /** Fetches a pasted image by id, cached per `(kind, draftId, imageId)`. */
  private fetchDraftImage(
    kind: DraftKind,
    draftId: string,
    imageId: string,
  ): Promise<{ mime: string; data: string } | null> {
    const cacheKey = `${draftKey(kind, draftId)}:${imageId}`;
    let p = this.draftImages.get(cacheKey);
    if (!p) {
      p = new Promise<{ mime: string; data: string } | null>((resolve) => {
        const reqId = this.client.send({
          t: "draft_image_get",
          room: this.room,
          kind,
          draft_id: draftId,
          image_id: imageId,
        });
        const timer = setTimeout(() => {
          if (this.imageRequests.delete(reqId)) resolve(null);
        }, 10_000);
        const handle = timer as unknown as { unref?: () => void };
        if (typeof handle.unref === "function") handle.unref();
        this.imageRequests.set(reqId, (img) => {
          clearTimeout(timer);
          resolve(img);
        });
      });
      this.draftImages.set(cacheKey, p);
      void p.then((val) => {
        if (val === null && this.draftImages.get(cacheKey) === p) this.draftImages.delete(cacheKey);
      });
    }
    return p;
  }

  /** Resolves `<img data-glpi-rt-img="...">` placeholders into verified `data:` URLs. */
  private async resolveDraftImages(kind: DraftKind, draftId: string, html: string): Promise<string> {
    const ids = draftImageIds(html);
    if (ids.length === 0) return html;
    const entries = await Promise.all(
      ids.map(async (id) => [id, await this.fetchDraftImage(kind, draftId, id)] as const),
    );
    return reinjectDraftImages(html, new Map(entries));
  }

  /** Sends our draft (uploading new pasted images once) and updates the localStorage fallback. */
  private async share(): Promise<void> {
    const w = this.writing;
    if (!w || w.initializing) {
      if (!w) this.pendingSync = false;
      return;
    }
    w.timer = undefined;
    const ed = await this.editorIn(w.block, 0);
    const { html, images } = await extractPastedImages(ed?.getContent() ?? "");
    if (this.writing !== w || w.initializing) return;
    const priv = !!w.block.querySelector<HTMLInputElement>(SEL.isPrivate)?.checked;
    const meta = captureMeta(w.block);
    const uid = this.localUserId();
    if (!html.trim()) {
      if (uid !== null) clearLocalDraft(this.room, w.kind, this.storage, uid);
      w.localSaved = false;
      if (w.tooLarge) {
        w.tooLarge = false;
        this.clearNote(w.block, "too-large");
      }
      if (!w.timer) this.pendingSync = false;
      this.renderWriterBar(w.block);
      return;
    }
    if (utf8Bytes(html) > MAX_HTML) {
      w.tooLarge = true;
      w.localSaved = false;
      if (w.shared) this.note(w.block, TEXT[this.lang].tooLarge, "too-large");
      if (!w.timer) this.pendingSync = false;
      this.renderWriterBar(w.block);
      return;
    }
    if (w.tooLarge) {
      w.tooLarge = false;
      this.clearNote(w.block, "too-large");
    }
    w.localSaved = uid !== null && saveLocalDraft(this.room, w.kind, { html, private: priv, meta }, this.storage, this.now(), uid);
    if (w.shared && this.isOnline()) {
      const key = draftKey(w.kind, w.draftId);
      for (const img of images) {
        const imgKey = `${key}:${img.imageId}`;
        if (!this.uploadedImages.has(imgKey)) {
          this.uploadedImages.add(imgKey);
          const putId = this.client.send({
            t: "draft_image_put",
            room: this.room,
            kind: w.kind,
            draft_id: w.draftId,
            image_id: img.imageId,
            mime: img.mime,
            data: img.data,
          });
          if (this.pendingImagePuts.size >= 64) {
            const oldest = this.pendingImagePuts.keys().next().value;
            if (oldest !== undefined) this.pendingImagePuts.delete(oldest);
          }
          this.pendingImagePuts.set(putId, imgKey);
        }
      }
      const metaKey = JSON.stringify(meta);
      const prev = w.lastSent;
      if (prev && prev.conn === this.client.conn && prev.html === html && prev.priv === priv && prev.metaKey === metaKey) {
        // Nothing changed since the last send on this connection: skip redundant WS frame.
      } else {
        const canPatch =
          prev !== null &&
          prev !== undefined &&
          prev.conn === this.client.conn &&
          prev.rev > 0 &&
          (w.inFlight ?? 0) === 0 &&
          this.patchUnsupportedConn !== this.client.conn;
        const patch = canPatch ? computeDraftPatch(prev.html, html) : null;
        if (patch && prev) {
          const id = this.client.send({
            t: "draft_patch",
            room: this.room,
            kind: w.kind,
            draft_id: w.draftId,
            base_rev: prev.rev,
            prefix: patch.prefix,
            suffix: patch.suffix,
            insert: patch.insert,
            private: priv,
            meta,
          });
          this.pending.set(id, key);
          this.pendingPatches.set(id, key);
        } else {
          const id = this.client.send({
            t: "draft",
            room: this.room,
            kind: w.kind,
            draft_id: w.draftId,
            html,
            private: priv,
            meta,
          });
          this.pending.set(id, key);
        }
        w.serverLive = true;
        w.inFlight = (w.inFlight ?? 0) + 1;
        w.lastSent = {
          conn: this.client.conn!,
          html,
          priv,
          metaKey,
          rev: 0,
          afterRev: this.infos.get(key)?.rev ?? 0,
        };
      }
    }
    if (!w.timer) this.pendingSync = false;
    this.renderWriterBar(w.block);
  }

  private stopWriting(): void {
    const w = this.writing;
    if (!w) return;
    clearTimeout(w.timer);
    w.timer = undefined;
    this.pendingSync = false;
    if (w.shared) this.client.send({ t: "draft_end", room: this.room, kind: w.kind, draft_id: w.draftId });
    this.incomingRequests.clear();
    this.uploadedImages.clear();
    this.pendingImagePuts.clear();
    this.pendingHandoffs.clear();
    this.pending.clear();
    this.pendingPatches.clear();
    this.clearWriterUi(w.block);
    this.writing = null;
  }

  /** Stops an active draft whose answer block was detached by a GLPI tab switch/reload. */
  pruneDetached(): void {
    if (this.writing && !this.writing.block.isConnected) {
      this.stopWriting();
    }
  }

  /** Removes window-level listeners registered by this instance. */
  destroy(): void {
    this.pendingSync = false;
    this.pendingImagePuts.clear();
    this.pendingHandoffs.clear();
    this.offState?.();
    this.doc.defaultView?.removeEventListener("beforeunload", this.onBeforeUnload);
  }

  /** After a takeover, handoff, or F5 resume: open our own form with the draft, which is now ours. */
  private async continueWith(
    kind: DraftKind,
    draftId: string,
    html: string,
    priv: boolean,
    meta?: Record<string, string>,
  ): Promise<void> {
    const key = draftKey(kind, draftId);
    if (this.watching?.key === key) this.unwatch();
    const block = this.blockOf(kind);
    if (!block) return;
    const body = block.querySelector(SEL.cardBody) ?? block;
    body.querySelector(".glpi-rt-draft-local")?.remove();
    body.querySelector(".glpi-rt-draft-note")?.remove();

    if (this.writing && (this.writing.block !== block || this.writing.draftId !== draftId)) {
      this.stopWriting();
    } else if (this.writing) {
      clearTimeout(this.writing.timer);
      this.writing.timer = undefined;
      this.pendingSync = false;
    }
    const nextWriting: NonNullable<SharedDrafts["writing"]> = {
      kind,
      draftId,
      block,
      shared: true,
      localSaved: false,
      serverLive: true,
      initializing: true,
    };
    this.writing = nextWriting;
    this.incomingRequests.clear();
    this.uploadedImages.clear();
    for (const imgId of draftImageIds(html)) {
      this.uploadedImages.add(`${key}:${imgId}`);
    }
    this.renderWriterBar(block);

    const bs = globalThis.bootstrap;
    bs?.Collapse?.getOrCreateInstance?.(block, { toggle: false })?.show?.();
    let populated = false;
    try {
      const [ed, resolvedHtml] = await Promise.all([
        this.editorIn(block),
        this.resolveDraftImages(kind, draftId, html),
      ]);
      if (!ed || this.writing !== nextWriting) return;
      this.bindEditor(block, ed);
      ed.setContent(sanitizeDraftHtml(resolvedHtml, this.doc.defaultView?.DOMParser));
      restoreMeta(block, meta);
      const box = block.querySelector<HTMLInputElement>(SEL.isPrivate);
      if (box && box.checked !== priv) box.click();
      populated = true;
    } finally {
      nextWriting.initializing = false;
    }
    if (!populated) return;
    // A solution taken over brings its locks along (same rules: the writer was away).
    if (kind === "solution") {
      this.client.send({ t: "lock", room: this.room, scope: "solution", force: true });
      this.client.send({ t: "lock", room: this.room, force: true, reason: "solution" });
    }
    this.onContinue(kind, block);
  }

  private renderWriterBar(block: Element): void {
    const body = block.querySelector(SEL.cardBody) ?? block;
    body.querySelector(".glpi-rt-draft-bar")?.remove();
    if (!this.writing || this.writing.block !== block) return;
    const isShared = this.writing.shared && this.isOnline();
    const canHandoff =
      isShared &&
      !this.writing.tooLarge &&
      (!!this.writing.serverLive || this.infos.has(draftKey(this.writing.kind, this.writing.draftId)));
    if (!isShared && !this.writing.localSaved && !this.pendingSync) return;
    const t = TEXT[this.lang];
    const status = this.pendingSync
      ? h(
          "span",
          {
            class: "glpi-rt-draft-status is-syncing",
            title: isShared ? t.statusSharedHint : t.statusLocalHint,
          },
          icon("refresh"),
          " ",
          t.syncing,
        )
      : h(
          "span",
          {
            class: `glpi-rt-draft-status ${isShared ? "is-shared" : "is-local"}`,
            title: isShared ? t.statusSharedHint : t.statusLocalHint,
          },
          icon(isShared ? "broadcast" : "device-floppy"),
          " ",
          isShared ? t.statusShared : t.statusLocal,
        );
    const indicators = h("span", { class: "glpi-rt-draft-indicators" }, status);
    const reqCount = this.incomingRequests.size;
    if (reqCount > 0) {
      const names = [...this.incomingRequests.values()].map((r) => r.name).join(", ");
      indicators.append(
        h(
          "span",
          { class: "glpi-rt-draft-requesters", title: names },
          icon("hand-stop"),
          " ",
          reqCount === 1 ? t.requestersOne : t.requestersMany(reqCount),
        ),
      );
    }
    const bar = canHandoff
      ? h(
          "div",
          { class: "glpi-rt-draft-bar" },
          indicators,
          h("button", {
            type: "button",
            class: "btn btn-sm btn-outline-secondary",
            text: t.handOff,
            onclick: () => this.handoff(),
          }),
        )
      : h("div", { class: "glpi-rt-draft-bar" }, indicators);
    body.prepend(bar);
  }

  private renderRequestBanners(block: Element): void {
    const body = block.querySelector(SEL.cardBody) ?? block;
    let wrap = body.querySelector<HTMLElement>(".glpi-rt-draft-requests");
    if (this.incomingRequests.size === 0) {
      wrap?.remove();
      return;
    }
    if (!wrap) {
      wrap = h("div", { class: "glpi-rt-draft-requests" });
      body.prepend(wrap);
    }
    const t = TEXT[this.lang];
    const children: HTMLElement[] = [];
    for (const req of this.incomingRequests.values()) {
      children.push(
        h(
          "div",
          { class: "glpi-rt-draft-request", role: "status", "data-requester-conn": req.conn },
          h("span", { text: t.requestFrom(req.name) }),
          h(
            "div",
            { class: "glpi-rt-draft-request-actions" },
            h("button", {
              type: "button",
              class: "btn btn-sm btn-primary",
              text: t.accept,
              onclick: () => this.handoff(req.conn, req.name),
            }),
            h("button", {
              type: "button",
              class: "btn btn-sm btn-outline-secondary",
              text: t.dismiss,
              onclick: () => {
                this.incomingRequests.delete(req.conn);
                this.renderRequestBanners(block);
                this.renderWriterBar(block);
              },
            }),
          ),
        ),
      );
    }
    wrap.replaceChildren(...children);
  }

  private renderLocalBanner(block: Element, kind: DraftKind, local: LocalDraft): void {
    const body = block.querySelector(SEL.cardBody) ?? block;
    body.querySelector(".glpi-rt-draft-local")?.remove();
    const t = TEXT[this.lang];
    const age = draftAge(local.savedAt, this.now(), t.ago);
    const preview = draftPreview(local.html);
    const banner = h(
      "div",
      { class: "glpi-rt-draft-local", role: "status" },
      h(
        "div",
        { class: "glpi-rt-draft-local-info" },
        h("span", { class: "glpi-rt-draft-local-title", text: t.localSavedAge(age) }),
        preview ? h("div", { class: "glpi-rt-draft-preview", text: preview }) : null,
      ),
      h(
        "div",
        { class: "glpi-rt-draft-local-actions" },
        h("button", {
          type: "button",
          class: "btn btn-sm btn-primary",
          text: t.restoreLocal,
          onclick: () => {
            banner.remove();
            void this.editorIn(block, 0).then((ed) => {
              if (!ed) return;
              // Replace server-only pasted-image placeholders whose Valkey keys may have expired.
              ed.setContent(sanitizeDraftHtml(local.html.replace(PLACEHOLDER_IMG_TAG, "[image]"), this.doc.defaultView?.DOMParser));
              restoreMeta(block, local.meta);
              const box = block.querySelector<HTMLInputElement>(SEL.isPrivate);
              if (box && box.checked !== local.private) box.click();
              this.scheduleSave();
            });
          },
        }),
        h("button", {
          type: "button",
          class: "btn btn-sm btn-outline-danger",
          text: t.discard,
          onclick: () => {
            const uid = this.localUserId();
            if (uid !== null) clearLocalDraft(this.room, kind, this.storage, uid);
            banner.remove();
          },
        }),
      ),
    );
    body.prepend(banner);
  }

  private localUserId(): number | null {
    const id = this.client.user?.id;
    if (typeof id === "number" && Number.isInteger(id) && id > 0) return id;
    const raw = this.doc.querySelector<HTMLMetaElement>('meta[name="glpi-realtime-user"]')?.content ?? "";
    const match = /^u([1-9]\d*)(?::|$)/.exec(raw.trim());
    return match ? Number(match[1]) : null;
  }

  private clearWriterUi(block: Element): void {
    const body = block.querySelector(SEL.cardBody) ?? block;
    body.querySelector(".glpi-rt-draft-bar")?.remove();
    body.querySelector(".glpi-rt-draft-requests")?.remove();
  }

  private note(block: Element, text: string, kind = ""): void {
    const body = block.querySelector(SEL.cardBody) ?? block;
    let el = body.querySelector<HTMLElement>(".glpi-rt-draft-note");
    if (!el) {
      el = h("div", { class: "glpi-rt-draft-note", role: "status" });
      body.prepend(el);
    }
    if (kind) el.setAttribute("data-note-kind", kind);
    else el.removeAttribute("data-note-kind");
    el.textContent = text;
  }

  private clearNote(block: Element, kind: string): void {
    const body = block.querySelector(SEL.cardBody) ?? block;
    const el = body.querySelector<HTMLElement>(".glpi-rt-draft-note");
    if (el && el.getAttribute("data-note-kind") === kind) el.remove();
  }
}
