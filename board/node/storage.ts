// The Storage of the store over the file system of Node, for a host where one process serves a state directory.
//
// A file is replaced through a temporary file and a rename, so a reader gets the text from before or the text
// from after and never a part of either. The version of a file is a hash of its text. The condition of a write
// is checked and the file replaced inside a queue per path, which holds within this process only: two processes
// on one state directory could both pass the check. Creating a file is the exception, since a hard link fails
// when the name is taken, in any process.
//
// A hash as the version means that a text written twice has the same version. That is harmless here: a change
// computed from a text is right for a file that holds that text again.
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import type { DirEntry, FileInfo, Storage } from "../src/storage";
import { scratchName } from "../src/storage";

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    // a name under a file is as missing as a name in no directory
    if (code(e) === "ENOENT" || code(e) === "ENOTDIR") return null;
    throw e;
  }
}

const kindOf = (e: { isFile(): boolean; isDirectory(): boolean }): DirEntry["kind"] =>
  e.isFile() ? "file" : e.isDirectory() ? "dir" : "other";

/** The version of a text: 48 bits of its hash, and never 0, which stands for a missing file. */
function versionOf(text: string): number {
  return createHash("sha256").update(text, "utf8").digest().readUIntBE(0, 6) + 1;
}

const queues = new Map<string, Promise<unknown>>();

/** Runs `job` after every earlier job on the same path. */
function queued<T>(path: string, job: () => Promise<T>): Promise<T> {
  const before = queues.get(path) ?? Promise.resolve();
  const run = before.then(job, job);
  const tail = run.catch(() => {});
  queues.set(path, tail);
  void tail.then(() => {
    if (queues.get(path) === tail) queues.delete(path);
  });
  return run;
}

/** A fresh name beside `path` that the clean-up of the store knows as a scratch file. */
function tempFor(path: string): string {
  return join(dirname(path), scratchName(basename(path).slice(0, 40), Date.now(), Math.random));
}

/** Writes a temporary file beside `path`, on disk before it gets its name, and makes the directories above. */
async function writeTemp(path: string, text: string): Promise<string> {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = tempFor(path);
  const file = await fs.open(temp, "wx", 0o600);
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } catch (e) {
    await file.close();
    await fs.rm(temp, { force: true });
    throw e;
  }
  await file.close();
  return temp;
}

async function current(path: string): Promise<number> {
  const text = await orNull(() => fs.readFile(path, "utf8"));
  return text === null ? 0 : versionOf(text);
}

export const nodeStorage: Storage = {
  read: (path) =>
    orNull(async () => {
      const text = await fs.readFile(path, "utf8");
      return { text, version: versionOf(text) };
    }),

  write: (path, text, { ifVersion }) =>
    queued(path, async () => {
      if (ifVersion !== 0) {
        const version = await current(path);
        if (version !== ifVersion) return { ok: false, version };
      }
      const temp = await writeTemp(path, text);
      try {
        if (ifVersion === 0) {
          try {
            await fs.link(temp, path);
          } catch (e) {
            if (code(e) !== "EEXIST") throw e;
            return { ok: false, version: await current(path) };
          }
        } else {
          await fs.rename(temp, path);
        }
      } finally {
        await fs.rm(temp, { force: true });
      }
      return { ok: true, version: versionOf(text) };
    }),

  remove: (path, condition) =>
    queued(path, async () => {
      if (condition && (await current(path)) !== condition.ifVersion) return false;
      try {
        await fs.unlink(path);
        return true;
      } catch (e) {
        if (code(e) === "ENOENT" || code(e) === "ENOTDIR") return false;
        throw e;
      }
    }),

  list: (dir) =>
    orNull(async () => (await fs.readdir(dir, { withFileTypes: true })).map((e) => ({ name: e.name, kind: kindOf(e) }))),

  stat: (path) =>
    orNull(async (): Promise<FileInfo> => {
      const st = await fs.stat(path);
      return { kind: kindOf(st), size: st.size };
    }),

  readBytes: (path, range) =>
    orNull(async () => {
      if (!range) return new Uint8Array(await fs.readFile(path));
      const file = await fs.open(path, "r");
      try {
        const data = new Uint8Array(range.length);
        let got = 0;
        while (got < range.length) {
          const { bytesRead } = await file.read(data, got, range.length - got, range.offset + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        return data.subarray(0, got);
      } finally {
        await file.close();
      }
    }),

  copy: (from, to) =>
    queued(to, async () => {
      await fs.mkdir(dirname(to), { recursive: true, mode: 0o700 });
      const temp = tempFor(to);
      try {
        // made closed to others before any content is in it; copyFile would give it the mode of the source
        const source = await fs.open(from, "r");
        try {
          const target = await fs.open(temp, "wx", 0o600);
          try {
            const part = new Uint8Array(1 << 20);
            for (;;) {
              const { bytesRead } = await source.read(part, 0, part.length, null);
              if (bytesRead === 0) break;
              await target.writeFile(part.subarray(0, bytesRead));
            }
            await target.sync();
          } finally {
            await target.close();
          }
        } finally {
          await source.close();
        }
        await fs.rename(temp, to);
      } catch (e) {
        await fs.rm(temp, { force: true });
        throw e;
      }
    }),
};
