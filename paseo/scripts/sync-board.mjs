// Copies the platform-free board code (shared/board at the repo root: types.ts, logic.ts, pin-ui.ts) into
// shared/board/ of the plugin, where the plugin can import it: Paseo compiles only files inside the plugin, and the
// packaged plugin ships only this folder. ../shared/board is the source; edit there and run `npm run sync`.
// tests/board-sync.test.ts fails while a copy is behind.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const FILES = ["types.ts", "logic.ts", "pin-ui.ts"];
export const HEADER =
  "// Generated from shared/board of the repo root by `npm run sync` (scripts/sync-board.mjs). Edit that, not this copy.\n";

export const source = (file) => readFileSync(join(root, "..", "shared", "board", file), "utf8");
export const copyPath = (file) => join(root, "shared", "board", file);

if (import.meta.url === `file://${process.argv[1]}`) {
  mkdirSync(join(root, "shared", "board"), { recursive: true });
  for (const file of FILES) writeFileSync(copyPath(file), HEADER + source(file));
  console.log(`shared/board: ${FILES.join(", ")}`);
}
