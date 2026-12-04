import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const goDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "go");

export const REWORDED: readonly (readonly [string, string])[] = [
  ["Whoever enabled this server wants it that way.", "Whoever enabled the Pinboard plugin wants it that way."],
  ["which the core reads when you pin and keeps with the board.", "which Pinboard reads when you pin and keeps with the board."],
  ["(kept for the log of the core, shown to nobody)", "(kept for the log of the plugin, shown to nobody)"],
  ["Why, for the log of the core; shown to nobody.", "Why, for the log of the plugin; shown to nobody."],
  ["the path of a plain text file on the host of the core,", "the path of a plain text file on the machine Pinboard runs on,"],
  ["for an agent that can't read files of that host.", "for an agent that can't read files of that machine."],
  [
    "for an agent that can't read files of the host the core runs on.",
    "for an agent that can't read files of the machine Pinboard runs on.",
  ],
  ["size: set by the core; give path", "size: set by Pinboard; give path"],
];

export function goRaw(name: string): string {
  return fs.readFileSync(path.join(goDir, name), "utf8");
}

export function goFixture(name: string): string {
  let text = goRaw(name);
  for (const [then, now] of REWORDED) text = text.split(then).join(now);
  return text;
}
