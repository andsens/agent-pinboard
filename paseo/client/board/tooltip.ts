/**
 * React Native has no tooltips. In a browser and on desktop the node is a DOM element, which shows its `title` on
 * hover; elsewhere the accessible name stands alone.
 */
export function setTooltip(node: unknown, text: string): void {
  (node as { setAttribute?(name: string, value: string): void } | null)?.setAttribute?.("title", text);
}
