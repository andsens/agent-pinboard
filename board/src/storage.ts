// What the store needs of a file system. The host gives an implementation: node/storage.ts over Node for the
// Paseo plugin, a wrapper of the engine interface in the Claude Code mod. Paths are strings the host
// understands; the store joins them with the separator given in the options.
//
// The store never holds a lock and never assumes it is alone on a directory. It reads a file with a version,
// computes, and writes on the condition that the version still holds. Two duties are therefore the storage's:
//
// - `read` gives the text WHOLE: the content of one finished write, never a part of one and never a mix of two.
//   A storage whose writes are in place frames the text (src/frame.ts) and reads again until it is whole.
// - `write` with a condition is one step against every other writer on the same files: of two writes on the
//   same version, one gets `ok: false` and changes nothing.
//
// There is no call that makes a directory: a write and a copy make the parents that are missing. Files are made
// with mode 600 and directories with mode 700.

export interface FileInfo {
  /** `file` for a regular file, `dir` for a directory, `other` for a device, a pipe and the like. */
  kind: "file" | "dir" | "other";
  /** Size in bytes. */
  size: number;
}

export interface DirEntry {
  name: string;
  kind: "file" | "dir" | "other";
}

/**
 * Every method rejects with an error when it fails for a reason other than the ones named here. The store treats
 * such an error as a failed operation.
 */
export interface Storage {
  /**
   * The whole text of a file and the version a conditional write takes; null when nothing exists at the path.
   * A version is a number above 0. The store reads board files and owner markers this way, nothing else.
   */
  read(path: string): Promise<{ text: string; version: number } | null>;
  /**
   * Writes a text file on a condition. `ifVersion: 0` writes only while nothing exists at the path; any other
   * value writes only while the file has that version. `ok: false` means nothing changed, and `version` is then
   * the version the file has (0 when it is missing). After `ok: true`, `version` is what a following read gives.
   */
  write(path: string, text: string, condition: { ifVersion: number }): Promise<{ ok: boolean; version: number }>;
  /**
   * Removes a file. With a condition it removes only while the file has that version. Resolves true when this
   * call removed the file, and false when nothing was removed: the file was missing or, with a condition, has
   * another version. A caller that must know which reads the file. Directories stay.
   */
  remove(path: string, condition?: { ifVersion: number }): Promise<boolean>;
  /** The entries of a directory; null when nothing exists at the path. */
  list(dir: string): Promise<DirEntry[] | null>;
  /** null when nothing exists at the path. */
  stat(path: string): Promise<FileInfo | null>;
  /** The bytes of a file, or `length` bytes from `offset`; null when nothing exists at the path. */
  readBytes(path: string, range?: { offset: number; length: number }): Promise<Uint8Array | null>;
  /** Copies a file of any size, replacing the target. The store copies images under names nobody else writes. */
  copy(from: string, to: string): Promise<void>;
}

/**
 * The name of a scratch file: one that is written on the way to a result and removed with it, such as a staged
 * image or the temporary file of a storage. The name carries the time, so that what a process that died left
 * behind can be told from what is in use: the store removes scratch files older than SCRATCH_STALE_MS at open.
 */
export function scratchName(base: string, nowMs: number, random: () => number): string {
  const tag = Math.floor(random() * 0xffffffff).toString(36);
  return `.${base}.${Math.floor(nowMs)}-${tag}.tmp`;
}

/** The time in the name of a scratch file; null for any other name. */
export function scratchTime(name: string): number | null {
  const m = /^\..*\.(\d+)-[0-9a-z]+\.tmp$/.exec(name);
  return m ? Number(m[1]) : null;
}

/** The age from which a scratch file counts as left behind. No operation runs this long. */
export const SCRATCH_STALE_MS = 60000;
