export const SEEN_SHARE = 0.6;
export const SEEN_DELAY_MS = 1000;

export function inView(pin: { y: number; height: number }, viewport: { scrollY: number; height: number }): boolean {
  if (pin.height <= 0 || viewport.height <= 0) return false;
  const top = Math.max(pin.y, viewport.scrollY);
  const bottom = Math.min(pin.y + pin.height, viewport.scrollY + viewport.height);
  return Math.max(0, bottom - top) >= Math.min(pin.height, viewport.height) * SEEN_SHARE;
}

/** Paseo on desktop and in a browser has a window; on a phone these are all missing. */
export const win = globalThis as {
  document?: { hasFocus?(): boolean };
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
};

/** Focus decides where there is a window: one that shows beside the window in use doesn't count. */
export function inFront(appState: string | null | undefined, doc: { hasFocus?(): boolean } | undefined = win.document): boolean {
  return (appState === "active" || appState == null) && (doc?.hasFocus?.() ?? true);
}
