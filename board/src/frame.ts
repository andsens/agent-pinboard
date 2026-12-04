import { checksum } from "./text";

const HEADER = /^#pinboard ([0-9]+) ([0-9a-f]{16})\n/;

export function frame(text: string): string {
  return `#pinboard ${text.length} ${checksum(text)}\n${text}`;
}

export type Unframed =
  | { verdict: "whole"; text: string }
  /** Written before framing, by a writer that replaced the file in one step, so valid JSON is whole. */
  | { verdict: "legacy"; text: string }
  | { verdict: "torn" };

export function unframe(data: string): Unframed {
  const m = HEADER.exec(data);
  if (m) {
    const text = data.slice(m[0].length);
    return text.length === Number(m[1]) && checksum(text) === m[2] ? { verdict: "whole", text } : { verdict: "torn" };
  }
  // An in-place write shows a reader the start of the file first, so a cut-off header still starts with "#".
  if (data.startsWith("#")) return { verdict: "torn" };
  try {
    JSON.parse(data);
  } catch {
    return { verdict: "torn" };
  }
  return { verdict: "legacy", text: data };
}
