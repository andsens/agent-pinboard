import { z } from "zod";

/** View ↔ host messages, docs/contracts.md section 8. */

export const SOURCE = "agent-pinboard";
export const VERSION = 1;

export const CAPABILITIES = ["open-link", "open-session"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type ThemeMode = "light" | "dark";

export const LinkSchema = z.object({
  kind: z.string().min(1),
  target: z.string().min(1),
  label: z.string().optional(),
});
export type Link = z.infer<typeof LinkSchema>;

export type HostMessage =
  | { type: "hello"; host: string; capabilities: Capability[] }
  | { type: "theme"; mode: ThemeMode }
  | { type: "board"; id: string };

export type Envelope<M> = M & { source: typeof SOURCE; version: typeof VERSION };

const ViewMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("open-link"), link: LinkSchema }),
  z.object({ type: z.literal("open-session"), agent: z.string().min(1) }),
]);
export type ViewMessage = z.infer<typeof ViewMessageSchema>;

const EnvelopeSchema = z.object({ source: z.literal(SOURCE), version: z.literal(VERSION) });

/**
 * A message from the view, or null for anything a receiver ignores: another source, an unknown version, an unknown
 * type, or a known type with bad fields.
 */
export function parseViewMessage(data: unknown): ViewMessage | null {
  if (!EnvelopeSchema.safeParse(data).success) return null;
  const parsed = ViewMessageSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export function envelope<M extends HostMessage>(message: M): Envelope<M> {
  return { source: SOURCE, version: VERSION, ...message };
}

/** Light or dark from the background colour of a theme (`#rgb` or `#rrggbb`); dark when unreadable. */
export function themeMode(background: string): ThemeMode {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(background.trim())?.[1];
  if (!hex) return "dark";
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.5 ? "light" : "dark";
}

/** The origin of an http(s) URL (`postMessage` needs it as the target), else null. */
export function originOf(url: string): string | null {
  const match = /^(https?):\/\/([^/?#@\s]+)(?:[/?#]|$)/i.exec(url.trim());
  if (!match) return null;
  const [, scheme, authority] = match;
  const host = authority!.toLowerCase().replace(scheme!.toLowerCase() === "https" ? /:443$/ : /:80$/, "");
  return `${scheme!.toLowerCase()}://${host}`;
}

/** The view URL for a board (contract section 7, View URL): the core base with `board` and `theme`. */
export function boardUrl(base: string, board: string, theme: ThemeMode): string {
  const [withoutHash] = base.split("#", 1) as [string];
  const [path, query = ""] = withoutHash.split("?", 2) as [string, string?];
  const search = new URLSearchParams(query);
  search.set("board", board);
  search.set("theme", theme);
  return `${path}?${search.toString()}`;
}

/** The URL of the one-pin page of the view (web/static/pin.html) for a free-form pin. */
export function pinPageUrl(base: string, board: string, pin: string, theme: ThemeMode): string {
  const [path] = base.split(/[?#]/, 1) as [string];
  const search = new URLSearchParams({ board, pin, theme });
  return `${path.endsWith("/") ? path : `${path}/`}pin.html?${search.toString()}`;
}

/** What a link opens in Paseo (contract section 9): an agent, an outside URL, or nothing it can open. */
export type LinkAction = { kind: "agent"; agentId: string } | { kind: "external"; url: string } | { kind: "none" };

/**
 * How Paseo opens a link of the view: `message` and `transcript` targets that name a known agent open that agent; a
 * `commit` (`owner/repo@sha`) opens on GitHub; a `url` opens outside. Everything else Paseo can't open.
 */
export function linkAction(link: Link, isAgent: (id: string) => boolean): LinkAction {
  const target = link.target.trim();
  if ((link.kind === "transcript" || link.kind === "message") && isAgent(target)) return { kind: "agent", agentId: target };
  if (link.kind === "commit") {
    const m = /^([\w.-]+)\/([\w.-]+)@([0-9a-f]{4,40})$/i.exec(target);
    if (m) return { kind: "external", url: `https://github.com/${m[1]}/${m[2]}/commit/${m[3]}` };
  }
  if (link.kind === "url" && /^https?:\/\//i.test(target)) return { kind: "external", url: target };
  return { kind: "none" };
}

/**
 * Whether the host takes a message event (contract section 8): only from the window of the iframe of the view, at the
 * origin of the view. A free-form pin runs in a frame inside the view and can post to `top` with the same `source`
 * field; its event `source` is its own window and its origin `"null"`, so it is refused.
 */
export function fromView(event: { source: unknown; origin: string }, viewWindow: unknown, viewOrigin: string): boolean {
  return viewWindow != null && event.source === viewWindow && event.origin === viewOrigin;
}
