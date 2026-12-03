// Board JSON as the Go core wrote it, byte for byte: the same field order, the same fields left out when empty,
// two spaces of indent, and the same escapes in strings. Boards written by the Go core load here and a board
// written here loads there, with no migration.
import { invalid } from "./text";
import type { AnswerOut, Attachment, Board, Content, Link, Option, Pin, Reply, Rephrase, Source } from "./types";
import { KIND_LEAK_OLD } from "./types";

type Json = Record<string, unknown>;

/** The time Go writes for a time that was never set. */
const ZERO_TIME = "0001-01-01T00:00:00Z";

// ---- encoding ----

/** Go leaves a field tagged omitempty out when it is empty: "", false, 0, null or a list without entries. */
function put(out: Json, key: string, v: unknown): void {
  if (v === undefined || v === null || v === "" || v === false || v === 0) return;
  if (Array.isArray(v) && v.length === 0) return;
  out[key] = v;
}

function orderLink(l: Link): Json {
  const out: Json = { kind: l.kind ?? "", target: l.target ?? "" };
  put(out, "label", l.label);
  return out;
}

function orderOption(o: Option): Json {
  const out: Json = { id: o.id ?? "", label: o.label ?? "" };
  put(out, "description", o.description);
  return out;
}

function orderAttachment(a: Attachment): Json {
  const out: Json = { name: a.name ?? "", type: a.type ?? "" };
  put(out, "content", a.content);
  put(out, "path", a.path);
  put(out, "size", a.size);
  return out;
}

export function orderSource(s: Source): Json {
  const out: Json = { agent: s.agent ?? "" };
  put(out, "name", s.name);
  put(out, "transcript", s.transcript);
  return out;
}

function putContent(out: Json, c: Content): void {
  out.summary = c.summary ?? "";
  put(out, "detail", c.detail);
  put(out, "links", c.links?.map(orderLink));
  put(out, "options", c.options?.map(orderOption));
  put(out, "multiple", c.multiple);
  put(out, "maxChoices", c.maxChoices);
  put(out, "badge", c.badge);
  put(out, "attachments", c.attachments?.map(orderAttachment));
  put(out, "command", c.command);
  put(out, "paste", c.paste);
  put(out, "warning", c.warning);
  if (c.source) out.source = orderSource(c.source);
}

function orderReply(r: Reply): Json {
  const out: Json = { revision: r.revision ?? 0 };
  put(out, "action", r.action);
  put(out, "choice", r.choice);
  put(out, "choices", r.choices);
  put(out, "text", r.text);
  put(out, "output", r.output);
  put(out, "at", r.at);
  return out;
}

function orderPin(p: Pin): Json {
  const out: Json = { id: p.id, kind: p.kind };
  putContent(out, p);
  const from: Json = { agent: p.from?.agent ?? "" };
  put(from, "name", p.from?.name);
  out.from = from;
  out.createdAt = p.createdAt;
  out.updatedAt = p.updatedAt;
  out.revision = p.revision;
  if (p.previous) {
    const previous: Json = { revision: p.previous.revision };
    putContent(previous, p.previous);
    out.previous = previous;
  }
  put(out, "changed", p.changed);
  put(out, "unseen", p.unseen);
  if (p.draft) out.draft = orderReply(p.draft);
  if (p.answer) out.answer = orderReply(p.answer);
  if (p.rephrase) out.rephrase = { note: p.rephrase.note ?? "", at: p.rephrase.at };
  return out;
}

function orderBoard(b: Board): Json {
  const out: Json = { id: b.id };
  put(out, "owner", b.owner);
  put(out, "name", b.name);
  out.createdAt = b.createdAt;
  out.updatedAt = b.updatedAt;
  put(out, "flushedAt", b.flushedAt);
  out.lastPin = b.lastPin;
  out.pins = b.pins.map(orderPin);
  put(out, "dismissed", b.dismissed?.map(orderPin));
  put(out, "flushed", b.flushed?.map(orderPin));
  return out;
}

/** Go decodes a surrogate without its pair as U+FFFD, so none is ever stored. */
function wellFormed(s: string): string {
  return s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

const HTML_ESCAPES: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

/**
 * JSON text as encoding/json of Go writes it: `<`, `>`, `&`, U+2028 and U+2029 escaped. These characters occur
 * only inside strings, so replacing them in the finished text is safe. Keys come out in the order of the value.
 */
export function goJSON(value: unknown, indent?: number): string {
  const text = JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? wellFormed(v) : v), indent);
  return text.replace(/[<>&\u2028\u2029]/g, (c) => HTML_ESCAPES[c] ?? c);
}

/** The content of a board file. */
export function encodeBoard(b: Board): string {
  return goJSON(orderBoard(b), 2) + "\n";
}

/** A copy of a board with every field in the order of Board JSON and the empty ones left out. */
export function normalBoard(b: Board): Board {
  return orderBoard(b) as unknown as Board;
}

// ---- decoding ----

function fail(path: string, want: string): never {
  throw invalid(`${path}: takes ${want}`);
}

/** null stands for the empty value everywhere, as in Go. */
function record(v: unknown, path: string, known?: readonly string[]): Json {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) fail(path, "an object");
  if (known) {
    for (const k of Object.keys(v)) {
      if (!known.includes(k)) throw invalid(`${path}: unknown field ${JSON.stringify(k)}`);
    }
  }
  return v as Json;
}

export function asString(v: unknown, path: string): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") fail(path, "a string");
  return v;
}

export function asBool(v: unknown, path: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") fail(path, "true or false");
  return v;
}

export function asInt(v: unknown, path: string): number {
  if (v === undefined || v === null) return 0;
  if (typeof v !== "number" || !Number.isInteger(v)) fail(path, "a whole number");
  return v;
}

function asList<T>(v: unknown, path: string, each: (item: unknown, path: string) => T): T[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) fail(path, "a list");
  return v.map((item, i) => each(item, `${path}[${i}]`));
}

export function asStrings(v: unknown, path: string): string[] {
  return asList(v, path, asString);
}

/** Sets a field unless the value is empty, so that an object holds only what its JSON would. */
function set<T, K extends keyof T>(out: T, key: K, v: T[K] | "" | false | 0): void {
  if (v === "" || v === false || v === 0 || v === undefined) return;
  if (Array.isArray(v) && v.length === 0) return;
  out[key] = v as T[K];
}

const LINK = ["kind", "target", "label"];
const OPTION = ["id", "label", "description"];
const ATTACHMENT = ["name", "type", "content", "path", "size"];
const SOURCE = ["agent", "name", "transcript"];
const REPLY = ["revision", "action", "choice", "choices", "text", "output", "at"];

/** Decoders take `strict` for what a caller sends, where a field nobody knows is a mistake to name. */
function decodeLink(v: unknown, path: string, strict: boolean): Link {
  const o = record(v, path, strict ? LINK : undefined);
  const out: Link = { kind: asString(o.kind, `${path}.kind`), target: asString(o.target, `${path}.target`) };
  set(out, "label", asString(o.label, `${path}.label`));
  return out;
}

function decodeOption(v: unknown, path: string, strict: boolean): Option {
  const o = record(v, path, strict ? OPTION : undefined);
  const out: Option = { id: asString(o.id, `${path}.id`), label: asString(o.label, `${path}.label`) };
  set(out, "description", asString(o.description, `${path}.description`));
  return out;
}

function decodeAttachment(v: unknown, path: string, strict: boolean): Attachment {
  const o = record(v, path, strict ? ATTACHMENT : undefined);
  const out: Attachment = { name: asString(o.name, `${path}.name`), type: asString(o.type, `${path}.type`) };
  set(out, "content", asString(o.content, `${path}.content`));
  set(out, "path", asString(o.path, `${path}.path`));
  set(out, "size", asInt(o.size, `${path}.size`));
  return out;
}

export function decodeLinks(v: unknown, path: string, strict: boolean): Link[] {
  return asList(v, path, (item, p) => decodeLink(item, p, strict));
}

export function decodeOptions(v: unknown, path: string, strict: boolean): Option[] {
  return asList(v, path, (item, p) => decodeOption(item, p, strict));
}

export function decodeAttachments(v: unknown, path: string, strict: boolean): Attachment[] {
  return asList(v, path, (item, p) => decodeAttachment(item, p, strict));
}

export function decodeSource(v: unknown, path: string, strict: boolean): Source | undefined {
  if (v === undefined || v === null) return undefined;
  const o = record(v, path, strict ? SOURCE : undefined);
  const out: Source = { agent: asString(o.agent, `${path}.agent`) };
  set(out, "name", asString(o.name, `${path}.name`));
  set(out, "transcript", asString(o.transcript, `${path}.transcript`));
  return out;
}

export function decodeReply(v: unknown, path: string, strict: boolean): Reply {
  const o = record(v, path, strict ? REPLY : undefined);
  const at = (k: string) => (path === "" ? k : `${path}.${k}`);
  const out: Reply = { revision: asInt(o.revision, at("revision")) };
  set(out, "action", asString(o.action, at("action")));
  set(out, "choice", asString(o.choice, at("choice")));
  set(out, "choices", asStrings(o.choices, at("choices")));
  set(out, "text", asString(o.text, at("text")));
  set(out, "output", asString(o.output, at("output")));
  set(out, "at", asString(o.at, at("at")));
  return out;
}

function decodeContent(o: Json, path: string): Content {
  const out: Content = { summary: asString(o.summary, `${path}.summary`) };
  set(out, "detail", asString(o.detail, `${path}.detail`));
  set(out, "links", decodeLinks(o.links, `${path}.links`, false));
  set(out, "options", decodeOptions(o.options, `${path}.options`, false));
  set(out, "multiple", asBool(o.multiple, `${path}.multiple`));
  set(out, "maxChoices", asInt(o.maxChoices, `${path}.maxChoices`));
  set(out, "badge", asString(o.badge, `${path}.badge`));
  set(out, "attachments", decodeAttachments(o.attachments, `${path}.attachments`, false));
  set(out, "command", asString(o.command, `${path}.command`));
  set(out, "paste", asBool(o.paste, `${path}.paste`));
  set(out, "warning", asString(o.warning, `${path}.warning`));
  const source = decodeSource(o.source, `${path}.source`, false);
  if (source) out.source = source;
  return out;
}

function asTime(v: unknown, path: string): string {
  const s = asString(v, path);
  if (s === "") return ZERO_TIME;
  if (Number.isNaN(Date.parse(s))) fail(path, "a time as RFC 3339");
  return s;
}

function decodePin(v: unknown, path: string): Pin {
  const o = record(v, path);
  const from = record(o.from, `${path}.from`);
  const out: Pin = {
    id: asString(o.id, `${path}.id`),
    kind: asString(o.kind, `${path}.kind`),
    ...decodeContent(o, path),
    from: { agent: asString(from.agent, `${path}.from.agent`) },
    createdAt: asTime(o.createdAt, `${path}.createdAt`),
    updatedAt: asTime(o.updatedAt, `${path}.updatedAt`),
    revision: asInt(o.revision, `${path}.revision`),
  };
  set(out.from, "name", asString(from.name, `${path}.from.name`));
  if (o.previous !== undefined && o.previous !== null) {
    const previous = record(o.previous, `${path}.previous`);
    out.previous = {
      revision: asInt(previous.revision, `${path}.previous.revision`),
      ...decodeContent(previous, `${path}.previous`),
    };
  }
  set(out, "changed", asBool(o.changed, `${path}.changed`));
  set(out, "unseen", asBool(o.unseen, `${path}.unseen`));
  if (o.draft !== undefined && o.draft !== null) out.draft = decodeReply(o.draft, `${path}.draft`, false);
  if (o.answer !== undefined && o.answer !== null) out.answer = decodeReply(o.answer, `${path}.answer`, false);
  if (o.rephrase !== undefined && o.rephrase !== null) {
    const r = record(o.rephrase, `${path}.rephrase`);
    const rephrase: Rephrase = { note: asString(r.note, `${path}.rephrase.note`), at: asTime(r.at, `${path}.rephrase.at`) };
    out.rephrase = rephrase;
  }
  return out;
}

function pinNumberOf(id: string): number {
  const m = /^p?([+-]?\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
}

/**
 * Reads the content of a board file. A pin stored with the kind `leak` loads as `critical`, and `lastPin` is at
 * least the number of every pin the board holds, so no pin ID is handed out twice. Throws on anything that is no
 * Board JSON.
 */
export function decodeBoard(text: string): Board {
  const o = record(JSON.parse(text) as unknown, "board");
  const pins = asList(o.pins, "pins", decodePin);
  const dismissed = asList(o.dismissed, "dismissed", decodePin);
  let lastPin = asInt(o.lastPin, "lastPin");
  for (const p of pins) {
    if (p.kind === KIND_LEAK_OLD) p.kind = "critical";
    lastPin = Math.max(lastPin, pinNumberOf(p.id));
  }
  for (const p of dismissed) lastPin = Math.max(lastPin, pinNumberOf(p.id));
  const out: Board = {
    id: asString(o.id, "id"),
    createdAt: asTime(o.createdAt, "createdAt"),
    updatedAt: asTime(o.updatedAt, "updatedAt"),
    lastPin,
    pins,
  };
  set(out, "owner", asString(o.owner, "owner"));
  set(out, "name", asString(o.name, "name"));
  if (o.flushedAt !== undefined && o.flushedAt !== null) out.flushedAt = asTime(o.flushedAt, "flushedAt");
  set(out, "dismissed", dismissed);
  set(out, "flushed", asList(o.flushed, "flushed", decodePin));
  return out;
}

/** What an unflush needs of an answer a flush gave out: the pin, the revision and the file it was saved to. */
export function decodeFlushed(v: unknown, path: string): Pick<AnswerOut, "pin" | "revision" | "file"> {
  const o = record(v, path);
  const out: Pick<AnswerOut, "pin" | "revision" | "file"> = {
    pin: asString(o.pin, `${path}.pin`),
    revision: asInt(o.revision, `${path}.revision`),
  };
  set(out, "file", asString(o.file, `${path}.file`));
  return out;
}
