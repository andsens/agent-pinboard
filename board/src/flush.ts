// The message that carries queued answers to the agent, and the rules for large answers (docs/contracts.md
// section 4).
import { chars, firstChars, goQuote } from "./text";
import type { AnswerOut } from "./types";

/**
 * The size in characters of text and output together above which an answer is large: a flush or board_take saves
 * it to a file, and the answers message names it in one line.
 */
export const LARGE_ANSWER = 2000;

/** How many lines of the file of a large answer board_take hands over in `head`. */
export const HEAD_LINES = 8;

/** The cap of `head` in characters. */
const HEAD_MAX = 600;

/** Whether an answer is over the LARGE_ANSWER threshold. */
export function large(a: Pick<AnswerOut, "text" | "output">): boolean {
  return chars(a.text ?? "") + chars(a.output ?? "") > LARGE_ANSWER;
}

const trimEnd = (s: string): string => s.replace(/\n+$/, "");

/** The plain text saved for a large answer: a labelled section for each of text and output, so grep finds what it needs. */
export function answerFileText(a: Pick<AnswerOut, "text" | "output">): string {
  let out = "";
  const section = (label: string, body: string | undefined): void => {
    if (!body) return;
    if (out !== "") out += "\n";
    out += `${label}:\n${trimEnd(body)}\n`;
  };
  section("Text", a.text);
  section("Output", a.output);
  return out;
}

/** The first HEAD_LINES lines of a file, at most HEAD_MAX characters. */
export function head(text: string): string {
  const h = text.split("\n").slice(0, HEAD_LINES).join("\n");
  return chars(h) > HEAD_MAX ? firstChars(h, HEAD_MAX) + "…" : h;
}

/** Names the fields an answer has: "text", "text and output". */
export function holds(a: Pick<AnswerOut, "text" | "output">): string {
  const fields: string[] = [];
  if (a.text) fields.push("text");
  if (a.output) fields.push("output");
  return fields.join(" and ");
}

/** A size in bytes as "640 B" or "12.4 kB". */
export function sizeText(n: number): string {
  if (n < 1000) return `${n} B`;
  // Go rounds an exact half to the even digit and toFixed rounds it up. Of the halves only .25 and .75 are exact
  // in binary, and they part ways at .25.
  if (n % 1000 === 250) return `${Math.floor(n / 1000)}.2 kB`;
  return `${(n / 1000).toFixed(1)} kB`;
}

function quote(text: string | undefined): string {
  if (!text) return "";
  return trimEnd(text)
    .split("\n")
    .map((line) => `> ${line}\n`)
    .join("");
}

/**
 * The message the host sends the agent with the queued answers: each answer in full, or for a large answer saved
 * to a file its path and size in place of text and output. `held` names, by pin ID, the fields each saved answer
 * had before the file took their place.
 */
export function flushText(board: string, answers: readonly AnswerOut[], held: Record<string, string> = {}): string {
  let out = `Pinboard answers (${answers.length}), board ${board}:\n`;
  for (const a of answers) {
    out += `\n${a.pin} ${a.kind} ${goQuote(a.summary)}`;
    if (a.source) {
      out += ` (relayed from ${a.source.agent}`;
      if (a.source.name) out += `, ${a.source.name}`;
      out += ")";
    }
    if (a.file) out += `: ${a.action}, ${sizeText(a.size ?? 0)} of ${held[a.pin] ?? ""} in ${a.file}\n`;
    else out += `: ${a.action}\n`;
    if (a.choice) out += `Option: ${a.label || a.choice}\n`;
    (a.choices ?? []).forEach((id, i) => {
      out += `Option: ${a.labels?.[i] || id}\n`;
    });
    out += quote(a.text);
    if (a.output) out += `Output:\n${quote(a.output)}`;
    if (a.revision < a.pinRevision) out += `(answered against revision ${a.revision}, now ${a.pinRevision})\n`;
  }
  return out;
}
