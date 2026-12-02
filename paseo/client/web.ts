import { createElement, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { type ThemeMode, envelope, fromView, originOf, pinPageUrl } from "./protocol";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface FrameWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}
interface FrameElement {
  readonly contentWindow: FrameWindow | null;
}
interface MessageEventLike {
  readonly source: unknown;
  readonly origin: string;
  readonly data: unknown;
}
declare const window: {
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
};

/** True where an iframe can render: Paseo on desktop and in the browser. */
export const canEmbed = Platform.OS === "web";

/**
 * The agent HTML of a free-form pin for the native board: the one-pin page of the view in an iframe, which keeps the
 * frame of the pin under the CSP of the view and saves and sends through the core itself. The page reports its height
 * (`size`), and hears the theme. Web only: elsewhere it renders nothing, so callers check `canEmbed`.
 */
export function PinFrameView({ base, board, pin, theme }: { base: string; board: string; pin: string; theme: ThemeMode }) {
  const frame = useRef<FrameElement | null>(null);
  const [height, setHeight] = useState(0);
  // The first theme goes in the URL; later ones as messages, so the frame keeps its state.
  const [url] = useState(() => pinPageUrl(base, board, pin, theme));
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    if (!canEmbed) return;
    const origin = originOf(url);
    if (!origin) return;
    const listener = (event: MessageEventLike) => {
      if (!fromView(event, frame.current?.contentWindow, origin)) return;
      const m = event.data as { source?: unknown; version?: unknown; type?: unknown; height?: unknown } | null;
      if (!m || m.source !== "agent-pinboard" || m.version !== 1) return;
      if (m.type === "size" && typeof m.height === "number" && Number.isFinite(m.height)) {
        setHeight(Math.max(0, Math.min(1400, Math.round(m.height))));
      } else if (m.type === "ready") {
        frame.current?.contentWindow?.postMessage(envelope({ type: "theme", mode: themeRef.current }), origin);
      }
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [url]);

  useEffect(() => {
    const origin = originOf(url);
    if (origin) frame.current?.contentWindow?.postMessage(envelope({ type: "theme", mode: theme }), origin);
  }, [theme, url]);

  if (!canEmbed || !originOf(url)) return null;
  return createElement("iframe", {
    ref: frame,
    src: url,
    title: "Free-form pin",
    style: { border: 0, width: "100%", height, marginTop: 5, display: "block", background: "transparent" },
  });
}
