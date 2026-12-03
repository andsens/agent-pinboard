// The Storage of the store over the file system of Node, for a host where one process serves a state directory.
//
// A file is replaced through a temporary file and a rename, so a reader gets the text from before or the text
// from after and never a part of either. The version of a file is a hash of its text. The condition of a write
// is checked and the file replaced inside a queue per path, which holds within this process only: two processes
// on one state directory could both pass the check. Creating a file is the exception, since a hard link fails
// when the name is taken, in any process. Where the file system has no hard links, an exclusive create takes its
// place: still create-only in any process, but the content is then written in place, so a reader may see the new
// file before it is whole.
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

/** Codes of a file system without hard links, where creating falls back to an exclusive create. */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** Tries and the longest pause between them for a rename that Windows refuses while another handle has the target open. */
const RENAME_TRIES = 20;
const RENAME_PAUSE_MS = 100;

/** Renames `from` over `to`, trying again on Windows while the target is held open, by a reader or a scanner. */
async function rename(from: string, to: string): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await fs.rename(from, to);
    } catch (e) {
      const held = process.platform === "win32" && (code(e) === "EPERM" || code(e) === "EBUSY");
      if (!held || i === RENAME_TRIES) throw e;
      // a random pause, so that a reader in a loop and this rename do not keep meeting
      await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * Math.min(RENAME_PAUSE_MS, 10 * i)));
    }
  }
}

/** Creates `path` with `text` only while the name is free, in place; false when it is taken. */
async function createInPlace(path: string, text: string): Promise<boolean> {
  let file: fs.FileHandle;
  try {
    file = await fs.open(path, "wx", 0o600);
  } catch (e) {
    if (code(e) === "EEXIST") return false;
    throw e;
  }
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } catch (e) {
    // the name is this call's alone, and a part of a text is no file to leave behind
    await file.close();
    await fs.rm(path, { force: true });
    throw e;
  }
  await file.close();
  return true;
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
            if (code(e) === "EEXIST") return { ok: false, version: await current(path) };
            if (!NO_LINKS.has(code(e) ?? "")) throw e;
            if (!(await createInPlace(path, text))) return { ok: false, version: await current(path) };
          }
        } else {
          await rename(temp, path);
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
        await rename(temp, to);
      } catch (e) {
        await fs.rm(temp, { force: true });
        throw e;
      }
    }),
};
