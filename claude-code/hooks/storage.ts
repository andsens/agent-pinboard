import type { EngineInterface } from 'claude-code'

import { frame, unframe } from './board/src/index'
import type { DirEntry, FileInfo, Storage } from './board/src/index'

// The storage of the board library over the file calls of the engine. Every session runs a copy of this module on
// one state directory, and the engine gives what holds between them: a write on the condition that the file still
// has a version (`ifVersion`), in one step against every session of one configuration directory. That write is in
// place, so a reader may see a file empty, cut short or mixed. Board files and markers are therefore kept in the
// frame of the library, and a read is repeated until it proves whole.

/** The most one read or write of the engine carries. */
export const CALL_MAX = 4 * 1024 * 1024

/** How often a write that failed is made again at the version the file was left with. */
const WRITE_REPAIRS = 3

/** The pauses before the second and later tries of a read that came back torn or changed under it, in milliseconds. */
const READ_PAUSES = [5, 10, 20, 40, 80, 160]

/**
 * The age from which a file that does not prove whole counts as left by a write that was cut off. No write takes
 * this long, so no writer is still at it.
 */
export const TORN_STALE_MS = 60000

/** The file calls the engine has from the release with conditional writes on, as far as the storage uses them. */
type Versioned = {
  fs: {
    stat(path: string): Promise<{ kind: 'file' | 'dir' | 'other'; size: number; mtimeMs: number; version?: number }>
    rename(from: string, to: string): Promise<unknown>
    write(path: string, text: string, condition: { ifVersion: number }): Promise<{ isSet: boolean; version: number } | undefined>
    remove(path: string, condition?: { ifVersion: number }): Promise<{ isDeleted: boolean; version: number } | undefined>
    copy(from: string, to: string): Promise<unknown>
  }
}

/** Whether a call failed because nothing is at the path. The engine gives the errno at the end of the message alone. */
export const missing = (err: unknown) => / failed: (ENOENT|ENOTDIR)$/.test(err instanceof Error ? err.message : String(err))

const utf8 = new TextEncoder()

/**
 * Whether the engine has conditional writes: a stat that answers a version. An engine from before ignores the
 * condition of a write and reports success, so two sessions would overwrite each other without a word. The
 * manifest of the plugin is the file asked about, since it is always there.
 */
export async function versioned($: EngineInterface): Promise<boolean> {
  const stat = await ($ as unknown as Versioned).fs.stat(`${$.plugin.root}/.claude-plugin/plugin.json`)
  return typeof stat.version === 'number' && stat.version > 0
}

/**
 * The storage on a state directory. Answer files are written as they are, since an agent reads them; everything
 * else the store writes as text is framed. `sep` is the path separator of the system.
 */
export function fsStorage(
  $: EngineInterface,
  state: string,
  sep: string,
  onAside: (path: string, aside: string) => void = () => {},
): Storage {
  const plain = `${state}${sep}answers${sep}`

  const keep = `${state}${sep}config-dir`
  const torn = `${state}${sep}torn`

  // Moves a file that stays torn out of the way when it is old, into `torn` in the state directory, which the store
  // never lists, and tells where it went. True when the file is gone from its place, by this session or by another
  // that got there first: it then reads as missing. False while it is young, or dated in the future, since a writer
  // may still be at it, and for `config-dir`, whose loss would drop the guard it is. Nothing deletes what was set
  // aside.
  const setAside = async (path: string): Promise<boolean> => {
    if (path === keep || path.startsWith(`${torn}${sep}`)) return false
    let mtimeMs: number
    try {
      mtimeMs = (await ($ as unknown as Versioned).fs.stat(path)).mtimeMs
    } catch (err) {
      if (missing(err)) return true
      throw err
    }
    const now = await $.clock.now()
    if (now - mtimeMs <= TORN_STALE_MS) return false
    const name = path.startsWith(`${state}${sep}`) ? path.slice(state.length + 1).split(sep).join('-') : path.slice(path.lastIndexOf(sep) + 1)
    const aside = `${torn}${sep}${name}-${Math.floor(now)}`
    try {
      await ($ as unknown as Versioned).fs.rename(path, aside)
    } catch (err) {
      // another session set it aside first
      if (missing(err)) return true
      throw err
    }
    onAside(path, aside)
    return true
  }

  const version = async (path: string): Promise<number | null> => {
    try {
      const stat = await ($ as unknown as Versioned).fs.stat(path)
      if (typeof stat.version !== 'number') throw new Error(`${path} has no version: this Claude Code is too old for Pinboard`)
      return stat.version
    } catch (err) {
      if (missing(err)) return null
      throw err
    }
  }

  return {
    async read(path) {
      let why = ''
      for (let n = 0; n <= READ_PAUSES.length; n++) {
        if (n > 0) await $.clock.sleep(READ_PAUSES[n - 1]!)
        const before = await version(path)
        if (before === null) return null
        let data: string
        try {
          data = await $.fs.read(path)
        } catch (err) {
          // removed between the stat and the read: the next stat says so
          if (missing(err)) continue
          throw err
        }
        // The version of a file whose content is still being written may be the old or the new one. A text that
        // proves whole between two stats of one version is the text of that version.
        if ((await version(path)) !== before) {
          why = 'it kept changing'
          continue
        }
        const got = unframe(data)
        if (got.verdict !== 'torn') return { text: got.text, version: before }
        why = data === '' ? 'it is empty' : 'its content is cut short or mixed'
      }
      // a write that was cut off leaves a file this way for good; a young one may still be under its writer
      if (await setAside(path)) return null
      throw new Error(
        `${path} could not be read whole: ${why || 'it came and went'}. ${path === keep ? 'It names the configuration directory the boards belong to and is never set aside: repair or remove it by hand once no session runs' : 'It is set aside once it is a minute old'}`,
      )
    },

    async write(path, text, condition) {
      const data = path.startsWith(plain) ? text : frame(text)
      const bytes = utf8.encode(data).length
      if (bytes > CALL_MAX) throw new Error(`${path} would be ${bytes} bytes, over the ${CALL_MAX} bytes one write of Claude Code takes`)
      let ifVersion = condition.ifVersion
      for (let n = 0; ; n++) {
        try {
          const res = await ($ as unknown as Versioned).fs.write(path, data, { ifVersion })
          if (typeof res?.isSet !== 'boolean') throw new Error('this Claude Code has no conditional writes: it is too old for Pinboard')
          return { ok: res.isSet, version: res.version }
        } catch (err) {
          // A write that failed partway may have left the file cut short under a new version. Nobody can read
          // such a file, so nobody wrote on it: it is still this write's to finish, at the version it has now.
          // A file that is whole was not touched, or another session wrote it since. One that holds what this
          // write was writing is this write, landed before the failure: writing it again would make the store run
          // its change a second time. A file that was there and is gone was removed by another session, and
          // writing it back would undo that.
          if (n >= WRITE_REPAIRS || /too old for Pinboard/.test(String(err))) throw err
          const now = await version(path).catch(() => undefined)
          if (now === undefined) throw err
          if (now === null && ifVersion !== 0) return { ok: false, version: 0 }
          if (now !== null && now !== ifVersion) {
            const left = await $.fs.read(path).catch(() => undefined)
            if (left === undefined) throw err
            if (left === data) return { ok: true, version: now }
            if (!path.startsWith(plain) && unframe(left).verdict !== 'torn') return { ok: false, version: now }
          }
          ifVersion = now ?? 0
        }
      }
    },

    async remove(path, condition) {
      try {
        const res = condition
          ? await ($ as unknown as Versioned).fs.remove(path, { ifVersion: condition.ifVersion })
          : await ($ as unknown as Versioned).fs.remove(path)
        // without a condition the engine answers nothing once the file is gone
        return res?.isDeleted ?? true
      } catch (err) {
        if (missing(err)) return false
        throw err
      }
    },

    async list(dir) {
      try {
        return (await $.fs.list(dir)).map((e): DirEntry => ({ name: e.name, kind: e.kind }))
      } catch (err) {
        if (missing(err)) return null
        throw err
      }
    },

    async stat(path) {
      try {
        const stat = await $.fs.stat(path)
        return { kind: stat.kind, size: stat.size } satisfies FileInfo
      } catch (err) {
        if (missing(err)) return null
        throw err
      }
    },

    async readBytes(path, range) {
      try {
        let offset = range?.offset ?? 0
        let left = range?.length ?? (await $.fs.stat(path)).size - offset
        const parts: Uint8Array[] = []
        // one call carries at most CALL_MAX bytes; an image may be larger
        while (left > 0) {
          const length = Math.min(left, CALL_MAX)
          const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length })
          const part = (Uint8Array as unknown as { fromBase64(text: string): Uint8Array }).fromBase64(base64)
          parts.push(part)
          // the file ended before the range did
          if (part.length < length) break
          offset += part.length
          left -= part.length
        }
        const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
        let at = 0
        for (const p of parts) {
          out.set(p, at)
          at += p.length
        }
        return out
      } catch (err) {
        if (missing(err)) return null
        throw err
      }
    },

    async copy(from, to) {
      await ($ as unknown as Versioned).fs.copy(from, to)
    },
  }
}
