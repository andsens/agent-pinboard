export interface FileInfo {
  kind: "file" | "dir" | "other";
  size: number;
}

export interface DirEntry {
  name: string;
  kind: "file" | "dir" | "other";
}

export interface Storage {
  /** A version is above 0, since `ifVersion: 0` stands for a missing file. */
  read(path: string): Promise<{ text: string; version: number } | null>;
  /** With `ok: false`, `version` is the one the file has, 0 when it is missing; with `ok: true`, the one written. */
  write(path: string, text: string, condition: { ifVersion: number }): Promise<{ ok: boolean; version: number }>;
  remove(path: string, condition?: { ifVersion: number }): Promise<boolean>;
  list(dir: string): Promise<DirEntry[] | null>;
  stat(path: string): Promise<FileInfo | null>;
  readBytes(path: string, range?: { offset: number; length: number }): Promise<Uint8Array | null>;
  /** Unconditional: the store copies only to names nobody else writes. */
  copy(from: string, to: string): Promise<void>;
}

export function scratchName(base: string, nowMs: number, random: () => number): string {
  const tag = Math.floor(random() * 0xffffffff).toString(36);
  return `.${base}.${Math.floor(nowMs)}-${tag}.tmp`;
}

export function scratchTime(name: string): number | null {
  const m = /^\..*\.(\d+)-[0-9a-z]+\.tmp$/.exec(name);
  return m ? Number(m[1]) : null;
}

export const SCRATCH_STALE_MS = 60000;
