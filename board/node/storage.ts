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

/** Never 0, which stands for a missing file. */
function versionOf(text: string): number {
  return createHash("sha256").update(text, "utf8").digest().readUIntBE(0, 6) + 1;
}

const queues = new Map<string, Promise<unknown>>();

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

function tempFor(path: string): string {
  return join(dirname(path), scratchName(basename(path).slice(0, 40), Date.now(), Math.random));
}

const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

const RENAME_TRIES = 20;
const RENAME_PAUSE_MS = 100;

/** Windows refuses a rename while another handle, of a reader or a scanner, has the target open. */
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
    // the name belongs to this call alone, and a part of a text is no file to leave behind
    await file.close();
    await fs.rm(path, { force: true });
    throw e;
  }
  await file.close();
  return true;
}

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
