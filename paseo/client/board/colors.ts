import type { PluginHostProps } from "@getpaseo/plugin/client";
import type { Kind } from "../../shared/board/types";

type Theme = PluginHostProps["theme"];

/** A colour with alpha: `#rgb` and `#rrggbb` get it as `rgba()`; anything else comes back as it was. */
export function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) return color;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** The colours of the board, from the Paseo theme (the view uses the same roles in web/static/style.css). */
export function palette(theme: Theme) {
  const c = theme.colors;
  return {
    bg: c.surface0,
    surface: c.surface1,
    field: c.surface2,
    border: c.border,
    text: c.foreground,
    muted: c.foregroundMuted,
    accent: c.accent,
    accentText: c.accentForeground,
    queued: c.statusSuccess,
    changed: c.statusWarning,
    changedBg: withAlpha(c.statusWarning, 0.12),
    critical: c.statusDanger,
    criticalBg: withAlpha(c.statusDanger, 0.1),
    add: withAlpha(c.statusSuccess, 0.16),
    del: withAlpha(c.statusDanger, 0.16),
    code: withAlpha(c.foreground, 0.07),
  };
}
export type Palette = ReturnType<typeof palette>;

/** The left edge of a pin tells its kind (contract section 7). The view uses the same hues. */
export function kindColor(kind: Kind, p: Palette): string {
  switch (kind) {
    case "decision":
      return p.accent;
    case "question":
      return "#8b5cf6";
    case "critical":
      return p.critical;
    case "approval":
      return "#0891b2";
    case "task":
      return "#ea580c";
    case "html":
      return "#64748b";
    case "status":
      return p.muted;
  }
}
