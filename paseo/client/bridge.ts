import { type Capability, type Envelope, type HostMessage, type Link, type ThemeMode, envelope, parseViewMessage } from "./protocol";

export interface HostBridgeOptions {
  /** Posts a message to the embedded view. */
  post(message: Envelope<HostMessage>): void;
  /** What this host offers; the view gets these in `hello`, and other requests are ignored. */
  capabilities: readonly Capability[];
  openLink(link: Link): void;
  openSession(agentId: string): void;
}

export interface HostBridge {
  /** Handles a message from the view. */
  receive(data: unknown): void;
  theme(mode: ThemeMode): void;
  /** Shows another board in the view; sent at once when the view is ready, else dropped (the URL carries it). */
  board(id: string): void;
  /** Changes what the host offers; a ready view gets a new `hello`. */
  setCapabilities(capabilities: readonly Capability[]): void;
}

/**
 * The host side of the view ↔ host protocol (docs/contracts.md, section 8), without the DOM: the caller wires `post`
 * and `receive` to the frame.
 */
export function createHostBridge(options: HostBridgeOptions): HostBridge {
  let capabilities = [...options.capabilities];
  const offers = (capability: Capability) => capabilities.includes(capability);
  let ready = false;
  const post = (message: HostMessage) => options.post(envelope(message));

  return {
    receive(data) {
      const message = parseViewMessage(data);
      if (!message) return;
      switch (message.type) {
        case "ready":
          ready = true;
          post({ type: "hello", host: "paseo", capabilities });
          return;
        case "open-link":
          if (offers("open-link")) options.openLink(message.link);
          return;
        case "open-session":
          if (offers("open-session")) options.openSession(message.agent);
          return;
      }
    },
    theme(mode) {
      if (ready) post({ type: "theme", mode });
    },
    board(id) {
      if (ready) post({ type: "board", id });
    },
    setCapabilities(next) {
      const changed = next.length !== capabilities.length || next.some((c) => !offers(c));
      capabilities = [...next];
      if (changed && ready) post({ type: "hello", host: "paseo", capabilities });
    },
  };
}
