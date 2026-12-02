import { type PluginAgentPanelProps, type PluginHostProps, openExternalUrl, useAgents, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { Text, View } from "react-native";
import type { Link } from "../shared/board/types";
import { coreUrlRpc } from "../shared/contracts";
import { palette } from "./board/colors";
import { NativeBoard } from "./board/native-board";
import type { PinEnv } from "./board/pin-card";
import { useBoard } from "./board/use-board";
import { linkAction, themeMode } from "./protocol";
import { waitForPlugin } from "./wait-for-plugin";
import { canEmbed } from "./web";

/** What the panel shows while the plugin server and the core come up. */
export const STARTING = "Starting the pinboard…";

/** A quiet line of muted text on the surface colour. */
function Message({ theme, text }: { theme: PluginHostProps["theme"]; text: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foregroundMuted, padding: 16 }}>{text}</Text>
    </View>
  );
}

/** The base URL of the core; the plugin server starts the core on the first call. Waits while the plugin starts. */
function useCoreUrl() {
  const call = useRpc(coreUrlRpc);
  return useQuery({
    queryKey: ["agent-pinboard", "core-url"],
    queryFn: () => waitForPlugin(async () => (await call({})).url),
    staleTime: Infinity,
    retry: false,
  });
}

/**
 * Whether this client reaches the core at `base` itself, so a free-form pin can get its frame from the view: only
 * Paseo on desktop or in a browser on the machine that runs the core does.
 */
function useCoreReachable(base: string | null) {
  return useQuery({
    queryKey: ["agent-pinboard", "reachable", base],
    enabled: canEmbed && !!base,
    queryFn: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        return (await fetch(new URL("api/health", base!).toString(), { signal: controller.signal })).ok;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * The board of one agent (the agent panel `board`), drawn natively in every Paseo client (desktop, web, iOS, Android)
 * from the board the plugin server follows (board.watch). Answers go back through the plugin server to the core.
 */
export function BoardPanel(props: PluginAgentPanelProps) {
  const core = useCoreUrl();
  const { theme } = props;
  if (core.isError) return <Message theme={theme} text={core.error instanceof Error ? core.error.message : String(core.error)} />;
  if (!core.data) return <Message theme={theme} text={STARTING} />;
  return <LoadedPanel {...props} />;
}

/** Mounted once the plugin server has answered, so the subscription starts against a running plugin. */
function LoadedPanel({ theme, layout, navigation, params }: PluginAgentPanelProps) {
  const board = useBoard(params.agentId);
  const toast = useToast();
  const agents = useAgents();
  const agentIds = useRef(new Set<string>());
  agentIds.current = new Set(agents.map((a) => a.id));
  const base = board.feed?.base ?? null;
  const reachable = useCoreReachable(base);
  const p = useMemo(() => palette(theme), [theme]);

  const openAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
    [navigation],
  );
  // Links (contract section 9): an agent of this host opens, a commit or URL opens outside; anything else is shown.
  const openLink = (link: Link) => {
    const action = linkAction(link, (id) => agentIds.current.has(id));
    if (action.kind === "agent" && openAgent) openAgent(action.agentId);
    else if (action.kind === "external") void openExternalUrl(action.url).catch(board.fail);
    else toast.show(`Paseo can't open ${link.kind} links: ${link.target}`);
  };

  const feed = board.feed;
  if (!feed) return <Message theme={theme} text={STARTING} />;
  if (feed.error) return <Message theme={theme} text={feed.error} />;
  if (!feed.board) {
    return (
      <Message
        theme={theme}
        text="This session has no board. It gets one with its first pin, or by claiming the board of another session."
      />
    );
  }
  const env: PinEnv = {
    p,
    mode: themeMode(theme.colors.surface0),
    web: layout.platform === "web",
    base,
    frameable: !!reachable.data,
    board: feed.board.id,
    actions: board,
    openLink,
    openAgent,
  };
  return <NativeBoard board={feed.board} env={env} compact={layout.compact} />;
}
