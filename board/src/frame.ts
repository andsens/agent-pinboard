// Framing for a storage whose writes are in place (truncate, then write): a reader there may see an empty file,
// a part of a write or a mix of two. A framed text starts with a line that carries its length and checksum, so a
// reader can prove the text whole and read again when it is not. The frame is the storage's business: the store
// only ever sees the text.
import { checksum } from "./text";

const HEADER = /^#pinboard ([0-9]+) ([0-9a-f]{16})\n/;

/** A text with the header line in front: `#pinboard <length> <checksum>`. */
export function frame(text: string): string {
  return `#pinboard ${text.length} ${checksum(text)}\n${text}`;
}

export type Unframed =
  /** The text of one finished write. */
  | { verdict: "whole"; text: string }
  /** No header, and the content is JSON: a file from before framing, written in one step by its writer. */
  | { verdict: "legacy"; text: string }
  /** Empty, cut short or mixed: read again. */
  | { verdict: "torn" };

/**
 * Takes the header off what was read and tells whether the text is whole. The header comes first because an
 * in-place write shows a reader the start of the file first: no start of a framed text passes for a whole one.
 */
export function unframe(data: string): Unframed {
  const m = HEADER.exec(data);
  if (m) {
    const text = data.slice(m[0].length);
    return text.length === Number(m[1]) && checksum(text) === m[2] ? { verdict: "whole", text } : { verdict: "torn" };
  }
  if (data.startsWith("#")) return { verdict: "torn" };
  try {
    JSON.parse(data);
  } catch {
    return { verdict: "torn" };
  }
  return { verdict: "legacy", text: data };
}
