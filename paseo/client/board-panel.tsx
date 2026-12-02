import {
  type PluginAgentPanelProps,
  type PluginHostProps,
  openExternalUrl,
  useAgents,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { type BoardSummary, boardsSubscription, coreUrlRpc } from "../shared/contracts";
import { type Link, boardUrl, linkAction, themeMode } from "./protocol";
import { useHostBridge } from "./use-host-bridge";
import { waitForPlugin } from "./wait-for-plugin";
import { EmbeddedView, canEmbed } from "./web";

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
 * The board of one agent (the agent panel `board`): the view of the core in a frame, wired to the host bridge. Shows
 * a line of text until the core answers, and while the agent owns no board.
 */
export function BoardPanel({ theme, navigation, params }: PluginAgentPanelProps) {
  const core = useCoreUrl();
  if (!canEmbed) return <Message theme={theme} text="The board embeds on desktop and in the browser only." />;
  if (core.isError) return <Message theme={theme} text={core.error instanceof Error ? core.error.message : String(core.error)} />;
  if (!core.data) return <Message theme={theme} text={STARTING} />;
  return <LoadedPanel base={core.data} agentId={params.agentId} theme={theme} navigation={navigation} />;
}

/** Mounted once the plugin server has answered, so the subscription starts against a running plugin. */
function LoadedPanel({
  base,
  agentId,
  theme,
  navigation,
}: { base: string; agentId: string } & Pick<PluginAgentPanelProps, "theme" | "navigation">) {
  const [boards, setBoards] = useState<{ base: string | null; list: BoardSummary[]; error?: string } | null>(null);
  useSubscription(boardsSubscription, {}, (event) => setBoards({ base: event.base, list: event.boards, error: event.error }));
  const board = boards?.list.find((b) => b.owner === agentId)?.id ?? null;

  if (boards?.error) return <Message theme={theme} text={boards.error} />;
  if (!boards) return <Message theme={theme} text={STARTING} />;
  if (!board) {
    return (
      <Message
        theme={theme}
        text="This session has no board. It gets one with its first pin, or by claiming the board of another session."
      />
    );
  }
  // A core that came back on another address (restarted, or the Core URL setting changed) loads the view anew.
  const current = boards.base ?? base;
  return <BoardFrame key={current} base={current} board={board} theme={theme} navigation={navigation} />;
}

function BoardFrame({
  base,
  board,
  theme,
  navigation,
}: { base: string; board: string } & Pick<PluginAgentPanelProps, "theme" | "navigation">) {
  const toast = useToast();
  const mode = themeMode(theme.colors.surface0);
  const agents = useAgents();
  const agentIds = useRef(new Set<string>());
  agentIds.current = new Set(agents.map((a) => a.id));
  // The first board and theme go in the URL; later changes reach the loaded view as messages.
  // A fresh v per mount makes the browser fetch index.html anew, past any copy cached before the core sent no-cache.
  const [url] = useState(() => `${boardUrl(base, board, mode)}&v=${Date.now()}`);
  const openAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
    [navigation],
  );
  const openLink = (link: Link) => {
    const action = linkAction(link, (id) => agentIds.current.has(id));
    if (action.kind === "agent") openAgent?.(action.agentId);
    else if (action.kind === "external") void openExternalUrl(action.url);
    else toast.show(`Paseo can't open ${link.kind} links: ${link.target}`);
  };
  const host = useHostBridge({ openAgent, openLink, theme: mode, board });
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <EmbeddedView url={url} onMessage={host.onMessage} onPoster={host.onPoster} />
    </View>
  );
}
