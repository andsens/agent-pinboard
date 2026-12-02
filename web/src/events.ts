// Live updates (docs/contracts.md section 7) through one stream per browser. A browser opens at most 6 HTTP/1.1
// connections to one host and every stream holds one for good, so with a stream per view the seventh view on the same
// core (a split panel, several boards, tabs) gets no connection for its requests and waits forever. The view that
// holds a Web Lock opens the stream and passes each event to the others over a BroadcastChannel; when it goes, its
// lock goes with it and the next view in line takes over.

/** The events of the stream that the view acts on. */
export const KINDS = ["open", "board", "boards", "reload"] as const;
export type Kind = (typeof KINDS)[number];
export type Handler = (kind: Kind, data: string) => void;

interface SourceLike {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  close(): void;
}
interface ChannelLike {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}
interface LocksLike {
  request(name: string, callback: () => Promise<void>): Promise<unknown>;
}

/** The browser APIs the stream uses, so a test can stand in for them. */
export interface Deps {
  source(url: string): SourceLike;
  /** Undefined where the browser has no BroadcastChannel: every view then opens its own stream. */
  channel?: (name: string) => ChannelLike;
  /** Undefined where the browser has no Web Locks: every view then opens its own stream. */
  locks?: LocksLike;
}

export const browserDeps = (): Deps => ({
  source: (url) => new EventSource(url),
  channel: typeof BroadcastChannel === "function" ? (name) => new BroadcastChannel(name) : undefined,
  locks: typeof navigator !== "undefined" && navigator.locks ? navigator.locks : undefined,
});

/** Opens the stream at url and hands every event to handler, in this view and its own stream. Returns the stop. */
function own(url: string, handler: Handler, deps: Deps, forward?: (kind: Kind, data: string) => void): () => void {
  const es = deps.source(url);
  for (const kind of KINDS) {
    es.addEventListener(kind, (event) => {
      const data = typeof event.data === "string" ? event.data : "";
      handler(kind, data);
      forward?.(kind, data);
    });
  }
  return () => es.close();
}

/**
 * Follows the stream at url, sharing one connection among the views of the same origin that use the same name.
 * Returns a function that stops following.
 */
export function listenShared(url: string, name: string, handler: Handler, deps: Deps = browserDeps()): () => void {
  if (!deps.channel || !deps.locks) return own(url, handler, deps);
  const channel = deps.channel(name);
  channel.onmessage = (event) => {
    const msg = event.data as { kind?: unknown; data?: unknown } | null;
    if (msg && (KINDS as readonly unknown[]).includes(msg.kind)) handler(msg.kind as Kind, typeof msg.data === "string" ? msg.data : "");
  };
  let stopped = false;
  let release: (() => void) | null = null;
  void deps.locks.request(name, () => {
    if (stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const close = own(url, handler, deps, (kind, data) => channel.postMessage({ kind, data }));
      release = () => {
        close();
        resolve();
      };
    });
  });
  return () => {
    stopped = true;
    channel.close();
    release?.();
  };
}
