// The Node storage against the contract in src/storage.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import { nodeStorage as st } from "../node/storage";
import { posixModes, tempDir } from "./helpers";

const mode = (p: string): number => fs.statSync(p).mode & 0o777;

test("a write holds only on the version it was given", async () => {
  const file = path.join(tempDir(), "deep", "er", "f.json");
  expect(await st.read(file)).toBeNull();
  // 0 creates, once
  const made = await st.write(file, "one", { ifVersion: 0 });
  expect(made.ok).toBe(true);
  expect(made.version).not.toBe(0);
  expect(await st.read(file)).toEqual({ text: "one", version: made.version });
  const again = await st.write(file, "other", { ifVersion: 0 });
  expect(again).toEqual({ ok: false, version: made.version });
  // a stale version changes nothing and reports the current one
  const next = await st.write(file, "two", { ifVersion: made.version });
  expect(next.ok).toBe(true);
  expect(await st.write(file, "three", { ifVersion: made.version })).toEqual({ ok: false, version: next.version });
  expect((await st.read(file))?.text).toBe("two");
  // a version for a file that is gone
  expect(await st.write(path.join(path.dirname(file), "none"), "x", { ifVersion: 5 })).toEqual({ ok: false, version: 0 });
  // parents came with the first write, closed to others, and no temporary file stayed
  if (posixModes) {
    expect(mode(file)).toBe(0o600);
    expect(mode(path.dirname(file))).toBe(0o700);
    expect(mode(path.dirname(path.dirname(file)))).toBe(0o700);
  }
  expect(fs.readdirSync(path.dirname(file))).toEqual(["f.json"]);
});

test("of many writers at once one creates and none is lost", async () => {
  const file = path.join(tempDir(), "n");
  const made = await Promise.all(Array.from({ length: 40 }, (_, i) => st.write(file, `by ${i}`, { ifVersion: 0 })));
  expect(made.filter((w) => w.ok)).toHaveLength(1);
  await st.remove(file);
  await st.write(file, "0", { ifVersion: 0 });
  const add = async (): Promise<void> => {
    for (let done = 0; done < 25; ) {
      const got = await st.read(file);
      if (!got) throw new Error("gone");
      if ((await st.write(file, String(Number(got.text) + 1), { ifVersion: got.version })).ok) done++;
    }
  };
  await Promise.all(Array.from({ length: 8 }, add));
  expect((await st.read(file))?.text).toBe("200");
  expect(fs.readdirSync(path.dirname(file))).toEqual(["n"]);
});

test("remove takes a version too", async () => {
  const file = path.join(tempDir(), "f");
  expect(await st.remove(file)).toBe(false);
  const { version } = await st.write(file, "one", { ifVersion: 0 });
  const next = await st.write(file, "two", { ifVersion: version });
  expect(await st.remove(file, { ifVersion: version })).toBe(false);
  expect(fs.existsSync(file)).toBe(true);
  expect(await st.remove(file, { ifVersion: next.version })).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
  expect(await st.remove(file, { ifVersion: next.version })).toBe(false);
});

test("list, stat, ranged reads and copy", async () => {
  const dir = tempDir();
  expect(await st.list(path.join(dir, "none"))).toBeNull();
  expect(await st.stat(path.join(dir, "none"))).toBeNull();
  expect(await st.readBytes(path.join(dir, "none"))).toBeNull();
  // larger than one call of an engine takes
  const big = new Uint8Array(5 * 1024 * 1024).map((_, i) => i % 251);
  fs.writeFileSync(path.join(dir, "big"), big);
  await st.copy(path.join(dir, "big"), path.join(dir, "sub", "copy"));
  if (posixModes) {
    expect(mode(path.join(dir, "sub", "copy"))).toBe(0o600);
    expect(mode(path.join(dir, "sub"))).toBe(0o700);
  }
  expect(await st.stat(path.join(dir, "sub", "copy"))).toEqual({ kind: "file", size: big.length });
  expect(await st.stat(path.join(dir, "sub"))).toMatchObject({ kind: "dir" });
  expect(await st.readBytes(path.join(dir, "sub", "copy"), { offset: 250, length: 4 })).toEqual(
    new Uint8Array([250, 0, 1, 2]),
  );
  // a range past the end gives what is there
  expect(await st.readBytes(path.join(dir, "sub", "copy"), { offset: big.length - 2, length: 16 })).toHaveLength(2);
  expect(Buffer.compare((await st.readBytes(path.join(dir, "sub", "copy"))) ?? new Uint8Array(), big)).toBe(0);
  expect(await st.list(dir)).toEqual(
    expect.arrayContaining([
      { name: "big", kind: "file" },
      { name: "sub", kind: "dir" },
    ]),
  );
  expect(fs.readdirSync(path.join(dir, "sub"))).toEqual(["copy"]);
  await expect(st.copy(path.join(dir, "none"), path.join(dir, "sub", "x"))).rejects.toThrow();
  expect(fs.readdirSync(path.join(dir, "sub"))).toEqual(["copy"]);
});
