// The rules a pin and an answer must pass (docs/contracts.md sections 2 and 4), with the error texts of the Go
// core. Every check throws a BoardError and changes nothing.
import {
  asBool,
  asInt,
  asString,
  decodeAttachments,
  decodeLinks,
  decodeOptions,
  decodeSource,
} from "./json";
import { capText, goQuote, goTrim, invalid, oneLine, required } from "./text";
import type { Content, Option, Pin, Reply } from "./types";
import { ACTIONS, BADGES, CAPS, isKind, KIND_FIELDS, LINK_KINDS } from "./types";

/** The fields of the content a kind takes: summary, detail, links and the kind fields. */
export function contentFields(kind: string): string[] {
  return ["summary", "detail", "links", ...(isKind(kind) ? KIND_FIELDS[kind] : [])];
}

/**
 * Reads the content fields of a kind from the fields a caller gave, onto `into`, refusing fields the kind
 * doesn't take. A field given as null keeps a text or a flag as it is and empties a list or the source. Over the
 * content of a pin (an update), `maxChoices: null` takes the limit off, and so does turning `multiple` off.
 */
export function parseContent(kind: string, fields: Record<string, unknown>, into: Content): void {
  const allowed = contentFields(kind);
  for (const k of Object.keys(fields)) {
    if (!allowed.includes(k)) throw invalid(`${k}: a ${kind} pin doesn't take this field`);
  }
  const target = into as unknown as Record<string, unknown>;
  // a field holds a value or is left out, as in Board JSON
  const put = (k: string, v: unknown): void => {
    if (v === undefined || v === "" || v === false || v === 0 || (Array.isArray(v) && v.length === 0)) delete target[k];
    else target[k] = v;
  };
  for (const k of Object.keys(fields)) {
    const v = fields[k];
    switch (k) {
      case "summary":
        if (v !== null) into.summary = asString(v, k);
        break;
      case "detail":
      case "badge":
      case "command":
      case "warning":
        if (v !== null) put(k, asString(v, k));
        break;
      case "multiple":
      case "paste":
        if (v !== null) put(k, asBool(v, k));
        break;
      case "links":
        put(k, decodeLinks(v, k, true));
        break;
      case "options":
        put(k, decodeOptions(v, k, true));
        break;
      case "attachments": {
        const attachments = decodeAttachments(v, k, true);
        attachments.forEach((a, i) => {
          if (a.size) throw invalid(`attachments[${i}].size: set by Pinboard; give path`);
        });
        put(k, attachments);
        break;
      }
      case "maxChoices": {
        const n = asInt(v, k);
        if (n === 0 && v !== null) {
          throw invalid("maxChoices: from 2 to the number of options; leave it out (null in an update) for no limit");
        }
        put(k, n);
        break;
      }
      case "source":
        put(k, decodeSource(v, k, true));
        break;
    }
  }
  if (!("maxChoices" in fields) && !into.multiple) delete into.maxChoices;
}

const BAD_ESCAPE = /%(?![0-9a-fA-F]{2})/;

/**
 * An http or https URL with a host, by the rules url.Parse of Go applies to one: no control characters, whole
 * percent escapes in the path and the fragment, a host of the characters a host takes, brackets that close, and a
 * port of digits.
 */
function isWebURL(target: string): boolean {
  if (/[\x00-\x1f\x7f]/.test(target)) return false;
  const hash = target.indexOf("#");
  const fragment = hash < 0 ? "" : target.slice(hash + 1);
  const rest = hash < 0 ? target : target.slice(0, hash);
  const query = rest.indexOf("?");
  const m = /^https?:\/\/([^/]*)(.*)$/i.exec(query < 0 ? rest : rest.slice(0, query));
  if (!m) return false;
  const authority = m[1] ?? "";
  if (BAD_ESCAPE.test(m[2] ?? "") || BAD_ESCAPE.test(fragment)) return false;
  const at = authority.lastIndexOf("@");
  if (at >= 0 && !/^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(authority.slice(0, at))) return false;
  const host = authority.slice(at + 1);
  if (host === "") return false;
  let port = "";
  if (host.startsWith("[")) {
    const close = host.lastIndexOf("]");
    if (close < 0) return false;
    port = host.slice(close + 1);
  } else if (host.includes(":")) {
    port = host.slice(host.lastIndexOf(":"));
  }
  if (port !== "" && !/^:[0-9]*$/.test(port)) return false;
  // in a host an escape stands for a byte above ASCII, or is %25
  for (const e of host.match(/%.{0,2}/g) ?? []) {
    if (!/^%[0-9a-fA-F]{2}$/.test(e) || (e !== "%25" && !/^%[89a-fA-F]/.test(e))) return false;
  }
  return /^[A-Za-z0-9\-_.~!$&'()*+,;=:[\]<>"%\u0080-\uffff]*$/.test(host);
}

/**
 * Checks a content against the caps and the rules of its kind. Image attachments may carry `path` (fresh from an
 * agent) or `size` (already stored).
 */
export function validateContent(kind: string, c: Content): void {
  if (!isKind(kind)) throw invalid(`kind: unknown kind ${goQuote(kind)}`);
  required("summary", c.summary);
  oneLine("summary", c.summary);
  capText("summary", c.summary, CAPS.summary);
  capText("detail", c.detail, CAPS.detail);
  const links = c.links ?? [];
  if (links.length > CAPS.links) throw invalid(`links: at most ${CAPS.links} (got ${links.length})`);
  links.forEach((l, i) => {
    const f = `links[${i}]`;
    if (!(LINK_KINDS as readonly string[]).includes(l.kind)) throw invalid(`${f}.kind: one of ${LINK_KINDS.join(", ")}`);
    required(`${f}.target`, l.target);
    capText(`${f}.target`, l.target, CAPS.linkTarget);
    capText(`${f}.label`, l.label, CAPS.linkLabel);
    oneLine(`${f}.target`, l.target);
    oneLine(`${f}.label`, l.label);
    if (l.kind === "url" && !isWebURL(l.target)) throw invalid(`${f}.target: an http or https URL`);
  });
  const options = c.options ?? [];
  const attachments = c.attachments ?? [];
  const has: Record<string, boolean> = {
    options: options.length > 0,
    multiple: !!c.multiple,
    maxChoices: !!c.maxChoices,
    badge: !!c.badge,
    attachments: attachments.length > 0,
    command: !!c.command,
    paste: !!c.paste,
    warning: !!c.warning,
    source: c.source !== undefined,
  };
  for (const f of Object.keys(has)) {
    if (has[f] && !KIND_FIELDS[kind].includes(f)) throw invalid(`${f}: a ${kind} pin doesn't take this field`);
  }
  if (options.length > CAPS.options) throw invalid(`options: at most ${CAPS.options} (got ${options.length})`);
  const seen = new Set<string>();
  options.forEach((o, i) => {
    const f = `options[${i}]`;
    required(`${f}.id`, o.id);
    if (seen.has(o.id)) throw invalid(`${f}.id: ${goQuote(o.id)} appears twice`);
    seen.add(o.id);
    capText(`${f}.id`, o.id, CAPS.optionId);
    oneLine(`${f}.id`, o.id);
    required(`${f}.label`, o.label);
    capText(`${f}.label`, o.label, CAPS.optionLabel);
    oneLine(`${f}.label`, o.label);
    capText(`${f}.description`, o.description, CAPS.optionDescription);
  });
  if (c.multiple && options.length < 2) throw invalid("multiple: needs at least 2 options");
  if (c.maxChoices) {
    if (!c.multiple) throw invalid("maxChoices: only with multiple");
    if (c.maxChoices < 2 || c.maxChoices > options.length) {
      throw invalid(
        `maxChoices: from 2 to the number of options (${options.length}), got ${c.maxChoices}; an update that leaves fewer options gives a lower maxChoices too, or null for no limit`,
      );
    }
  }
  if (c.badge && !(BADGES as readonly string[]).includes(c.badge)) {
    throw invalid(`badge: one of ${BADGES.join(", ")}, or empty for none`);
  }
  if (attachments.length > CAPS.attachments) {
    throw invalid(`attachments: at most ${CAPS.attachments} (got ${attachments.length})`);
  }
  attachments.forEach((a, i) => {
    const f = `attachments[${i}]`;
    required(`${f}.name`, a.name);
    capText(`${f}.name`, a.name, CAPS.attachmentName);
    oneLine(`${f}.name`, a.name);
    switch (a.type) {
      case "diff":
      case "text":
        if (a.path || a.size) throw invalid(`${f}: a ${a.type} attachment carries content, no path`);
        required(`${f}.content`, a.content);
        capText(`${f}.content`, a.content, CAPS.attachmentContent);
        break;
      case "image":
        if (a.content) throw invalid(`${f}: an image attachment carries path, no content`);
        if (!a.path && !a.size) throw invalid(`${f}.path: required for an image`);
        break;
      default:
        throw invalid(`${f}.type: one of diff, text, image`);
    }
  });
  capText("command", c.command, CAPS.command);
  capText("warning", c.warning, CAPS.warning);
  if (kind === "question") {
    const s = c.source;
    if (!s) throw invalid("source: required for a question");
    required("source.agent", s.agent);
    capText("source.agent", s.agent, CAPS.agent);
    oneLine("source.agent", s.agent);
    capText("source.name", s.name, CAPS.name);
    oneLine("source.name", s.name);
    capText("source.transcript", s.transcript, CAPS.linkTarget);
    oneLine("source.transcript", s.transcript);
  }
}

export function optionOf(p: Pick<Pin, "options">, id: string): Option | undefined {
  return p.options?.find((o) => o.id === id);
}

/** Checks a draft (`answer` false) or an answer against the pin it is for. */
export function validateReply(p: Pin, r: Reply, answer: boolean): void {
  const actions: readonly string[] = isKind(p.kind) ? ACTIONS[p.kind] : [];
  const choices = r.choices ?? [];
  if (answer) {
    if (!actions.includes(r.action ?? "")) throw invalid(`action: a ${p.kind} pin takes ${actions.join(", ")}`);
  } else if (r.action) {
    throw invalid("action: a draft has none");
  }
  if (r.choice) {
    if (p.kind !== "decision" && p.kind !== "question") throw invalid(`choice: a ${p.kind} pin has no options`);
    if (!optionOf(p, r.choice)) throw invalid(`choice: ${goQuote(r.choice)} isn't an option of ${p.id}`);
  }
  if (choices.length > 0) {
    if (!p.multiple) throw invalid(`choices: ${p.id} takes one option, as choice`);
    const seen = new Set<string>();
    for (const id of choices) {
      if (!optionOf(p, id)) throw invalid(`choices: ${goQuote(id)} isn't an option of ${p.id}`);
      if (seen.has(id)) throw invalid(`choices: ${goQuote(id)} appears twice`);
      seen.add(id);
    }
    if (p.maxChoices && choices.length > p.maxChoices) {
      throw invalid(`choices: at most ${p.maxChoices} (got ${choices.length})`);
    }
  }
  if (r.choice && p.multiple) throw invalid(`choice: ${p.id} takes several options, as choices`);
  capText("text", r.text, CAPS.answerText);
  if (r.output && p.kind !== "task") throw invalid("output: only a task takes pasted output");
  capText("output", r.output, CAPS.output);
  if (!answer) return;
  if (r.action !== "answer" && (r.choice || choices.length > 0)) throw invalid("choice: only with the action answer");
  if (r.action !== "done" && r.output) throw invalid("output: only with the action done");
  if (r.action === "answer") {
    const typed = goTrim(r.text ?? "") !== "";
    if (p.kind === "decision" || p.kind === "question") {
      if (!r.choice && choices.length === 0 && !typed) throw invalid("an answer takes an option, text or both");
    } else if (p.kind === "task" || p.kind === "approval") {
      if (!typed) throw invalid(`text: required for an answer to a ${p.kind}`);
    }
  }
}
