import { createElement, useEffect, useRef, type ReactElement } from "react";
import { Platform } from "react-native";
import { fromView, originOf } from "./protocol";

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

/** True where an embedded view can run: Paseo on desktop and in the browser. */
export const canEmbed = Platform.OS === "web";

export interface EmbeddedViewProps {
  url: string;
  /** Messages from the frame, from its own origin only. */
  onMessage(data: unknown): void;
  /** Receives the function that posts to the frame, and null when the frame goes. */
  onPoster(post: ((message: unknown) => void) | null): void;
}

/**
 * The view in an iframe, with postMessage both ways. Web only: elsewhere it renders nothing, so callers check
 * `canEmbed` and show their own fallback.
 */
export function EmbeddedView({ url, onMessage, onPoster }: EmbeddedViewProps): ReactElement | null {
  const frame = useRef<FrameElement | null>(null);
  const handlers = useRef({ onMessage, onPoster });
  handlers.current = { onMessage, onPoster };

  useEffect(() => {
    if (!canEmbed) return;
    const origin = originOf(url);
    if (!origin) return;
    const listener = (event: MessageEventLike) => {
      if (!fromView(event, frame.current?.contentWindow, origin)) return;
      handlers.current.onMessage(event.data);
    };
    window.addEventListener("message", listener);
    handlers.current.onPoster((message) => frame.current?.contentWindow?.postMessage(message, origin));
    return () => {
      window.removeEventListener("message", listener);
      handlers.current.onPoster(null);
    };
  }, [url]);

  if (!canEmbed || !originOf(url)) return null;
  return createElement("iframe", {
    ref: frame,
    src: url,
    title: "agent-pinboard",
    style: { border: 0, width: "100%", height: "100%", flex: 1 },
  });
}
