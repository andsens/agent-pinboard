import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect } from "vitest";
import type { Board, Content, Storage, StoreOptions } from "../src/index";
import { BoardError, Store } from "../src/index";
import { nodeStorage } from "../node/storage";

export const me = "agent-1";

export function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-board-"));
}

/** Opens a store on a state directory, a fresh one when none is given. */
export async function open(
  dir = tempDir(),
  options: StoreOptions = {},
  storage: Storage = nodeStorage,
): Promise<{ s: Store; dir: string }> {
  // the separator of the platform, as a host on it gives: a Windows path is absolute only with "\\"
  return { s: await Store.open(storage, dir, { sep: path.sep, ...options }), dir };
}

/** Expects a refusal whose message contains `want`. */
export async function refused(call: Promise<unknown>, want: string, status?: number): Promise<void> {
  const err: unknown = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, `want a refusal containing ${JSON.stringify(want)}`).toBeInstanceOf(BoardError);
  expect((err as BoardError).message).toContain(want);
  if (status !== undefined) expect((err as BoardError).status).toBe(status);
}

export function decision(summary: string): Content {
  return {
    summary,
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
  };
}

export const pinIDs = (b: Board): string[] => b.pins.map((p) => p.id);

/** A file with the first bytes of a PNG. */
export function pngFile(extra = 100): { file: string; data: Uint8Array } {
  const data = new Uint8Array(8 + extra);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const file = path.join(tempDir(), "shot.png");
  fs.writeFileSync(file, data);
  return { file, data };
}

export const exists = (file: string): boolean => fs.existsSync(file);

/** Windows has no POSIX file modes: tests of 0600 and 0700 hold elsewhere only. */
export const posixModes = process.platform !== "win32";
