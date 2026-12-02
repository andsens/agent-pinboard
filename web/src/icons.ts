// Small line icons for the pin buttons, drawn on a 24-unit grid with the text colour.

const PATHS = {
  check: ["M4.5 12.5l5 5L19.5 7"],
  x: ["M6.5 6.5l11 11", "M17.5 6.5l-11 11"],
  reject: ["M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17z", "M6 6l12 12"],
  // A speech bubble whose outline turns into a circular arrow: say it again (the user, 2026-12-02).
  // lucide rotate-cw with a speech-bubble tail, at 80% and moved up so the tail ends on the baseline of the check, x
  // and reply. The arc runs straight into the corner of the arrowhead, as in rotate-cw, so the strokes don't pile up.
  rephrase: ["M19.2 6.8L17.39 4.99C15.94 3.6 14.02 2.8 12 2.8A7.2 7.2 0 0 0 5.6 13.28L4 18l4.72-1.6A7.2 7.2 0 0 0 19.2 10", "M19.2 2.8v4h-4"],
  // lucide reply: an arrow back, so it doesn't read as a second "send" beside the check
  reply: ["M9 17l-5-5 5-5", "M20 18v-2a4 4 0 0 0-4-4H4"],
  undo: ["M9 14.5L4 9.5l5-5", "M4 9.5h10.5a5.5 5.5 0 0 1 0 11H12"],
  copy: ["M9 9h11v11H9z", "M15 9V4H4v11h5"],
  // lucide check-check: delivered, over a pin that left the queue
  sent: ["M18 6L7 17l-5-5", "M22 10l-7.5 7.5L13 16"],
} as const;

export type Icon = keyof typeof PATHS;

const NS = "http://www.w3.org/2000/svg";

export function icon(name: Icon): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of PATHS[name]) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}
