/** How much of a pin must be in view to count as seen (the view: an IntersectionObserver at 0.6). */
export const SEEN_SHARE = 0.6;
/** How long a pin stays in view before it is reported seen. */
export const SEEN_DELAY_MS = 1000;

/** Whether a pin at `y` with `height` in the content of a scroll region shows enough of itself in the viewport. */
export function inView(pin: { y: number; height: number }, viewport: { scrollY: number; height: number }): boolean {
  if (pin.height <= 0 || viewport.height <= 0) return false;
  const top = Math.max(pin.y, viewport.scrollY);
  const bottom = Math.min(pin.y + pin.height, viewport.scrollY + viewport.height);
  return Math.max(0, bottom - top) >= Math.min(pin.height, viewport.height) * SEEN_SHARE;
}
