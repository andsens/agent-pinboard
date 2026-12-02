/**
 * Sets the tooltip of the element behind a pressable. React Native has none; in a browser and on desktop the element
 * is a DOM node, which shows the `title` attribute on hover. Elsewhere this does nothing and the accessible name stands
 * alone.
 */
export function setTooltip(node: unknown, text: string): void {
  (node as { setAttribute?(name: string, value: string): void } | null)?.setAttribute?.("title", text);
}
