import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach } from "vitest";
import { nodeStorage } from "../server/board/node/storage";
import { Store, type StoreOptions } from "../server/board/src/index";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pinboard-paseo-"));
  dirs.push(dir);
  return dir;
}

export async function tempStore(options: StoreOptions = {}): Promise<{ store: Store; dir: string }> {
  const dir = tempDir();
  return { store: await Store.open(nodeStorage, dir, { sep, log: () => {}, ...options }), dir };
}

export async function queued(store: Store, agent = "a1", text = "Files.") {
  const { board, pin } = await store.addPin(agent, "decision", { summary: "Files or SQLite?" });
  await store.putAnswer(board, pin, { action: "answer", text });
  return { board, pin };
}
