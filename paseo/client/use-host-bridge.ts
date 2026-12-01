import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef } from "react";
import { goRpc } from "../shared/contracts";
import { type HostBridge, createHostBridge } from "./bridge";
import type { Capability, Link, ThemeMode } from "./protocol";

export interface HostBridgeConfig {
  /** Shows an agent in Paseo; without it, the view gets no open-session or open-link. */
  openAgent?: (agentId: string) => void;
  openLink(link: Link): void;
  theme: ThemeMode;
  /** The board the panel shows; a change goes to a loaded view as `board`. */
  board: string;
}

/** The bridge for one embedded view, Go through the plugin RPC. Wire `onMessage` and `onPoster` to `EmbeddedView`. */
export function useHostBridge(config: HostBridgeConfig) {
  const go = useRpc(goRpc);
  const latest = useRef(config);
  latest.current = config;
  const poster = useRef<((message: unknown) => void) | null>(null);

  const capabilities = useMemo(() => {
    const list: Capability[] = ["go"];
    if (config.openAgent) list.push("open-link", "open-session");
    return list;
  }, [config.openAgent !== undefined]);

  const bridge = useRef<HostBridge | null>(null);
  if (!bridge.current) {
    bridge.current = createHostBridge({
      post: (message) => poster.current?.(message),
      capabilities,
      go: (board) => go({ board }),
      openLink: (link) => latest.current.openLink(link),
      openSession: (agentId) => latest.current.openAgent?.(agentId),
    });
  }
  const current = bridge.current;

  useEffect(() => current.setCapabilities(capabilities), [current, capabilities]);
  useEffect(() => current.theme(config.theme), [current, config.theme]);
  useEffect(() => current.board(config.board), [current, config.board]);

  return {
    bridge: current,
    onMessage: (data: unknown) => current.receive(data),
    onPoster: (post: ((message: unknown) => void) | null) => {
      poster.current = post;
    },
  };
}
