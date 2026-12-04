export class BoardError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "BoardError";
    this.status = status;
  }
}

export const invalid = (message: string): BoardError => new BoardError(400, message);
export const notFound = (message: string): BoardError => new BoardError(404, message);
export const conflict = (message: string): BoardError => new BoardError(409, message);

export function chars(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

export function firstChars(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

/** A lone surrogate counts as the three bytes of U+FFFD. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

export function capText(field: string, s: string | undefined, max: number): void {
  const n = chars(s ?? "");
  if (n > max) throw invalid(`${field}: at most ${max} characters (got ${n})`);
}

/** The flush text and the log put each such value on a line of its own. */
export function oneLine(field: string, s: string | undefined): void {
  if (s !== undefined && /[\r\n]/.test(s)) throw invalid(`${field}: one line, no line breaks`);
}

// What Go counts as white space (unicode.IsSpace). The trim of JavaScript also takes U+FEFF and leaves U+0085.
const SPACE = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const TRIM = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, "g");

export function goTrim(s: string): string {
  return s.replace(TRIM, "");
}

export function required(field: string, s: string | undefined): void {
  if (goTrim(s ?? "") === "") throw invalid(`${field}: required`);
}

function fnv(text: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h = Math.imul(h ^ (c & 0xff), 0x01000193);
    h = Math.imul(h ^ (c >>> 8), 0x01000193);
  }
  return h >>> 0;
}

/** Not cryptographic: it only has to tell a torn read from a whole one. */
export function checksum(text: string): string {
  const hex = (n: number): string => n.toString(16).padStart(8, "0");
  return hex(fnv(text, 0x811c9dc5)) + hex((fnv(text, 0x9747b28c) ^ text.length) >>> 0);
}

const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u;
const SHORT: Record<string, string> = {
  "\x07": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
  "\\": "\\\\",
  '"': '\\"',
};

/**
 * Go %q. What counts as printable follows the Unicode tables of the engine, which may differ from those of Go for
 * characters assigned lately.
 */
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const short = SHORT[ch];
    if (short !== undefined) {
      out += short;
      continue;
    }
    if (PRINTABLE.test(ch)) {
      out += ch;
      continue;
    }
    const r = ch.codePointAt(0) ?? 0xfffd;
    if (r < 0x20 || r === 0x7f) out += "\\x" + r.toString(16).padStart(2, "0");
    else if (r >= 0xd800 && r <= 0xdfff) out += "\\ufffd";
    else if (r < 0x10000) out += "\\u" + r.toString(16).padStart(4, "0");
    else out += "\\U" + r.toString(16).padStart(8, "0");
  }
  return out + '"';
}
