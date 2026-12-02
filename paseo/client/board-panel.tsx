import {
  type PluginAgentPanelProps,
  type PluginHostProps,
  type PluginSidebarViewProps,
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
import { NO_AGENT, NO_BOARD, chooseBoard } from "./choose-board";
import { useHostBridge } from "./use-host-bridge";
import { waitForPlugin } from "./wait-for-plugin";
import { EmbeddedView, canEmbed } from "./web";

type PluginTheme = PluginHostProps["theme"];

/** What the panel shows while the plugin server and the core come up. */
export const STARTING = "Starting the pinboard…";

/** A quiet line of muted text on the surface colour. */
function Message({ theme, text }: { theme: PluginTheme; text: string }) {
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

/** Opens an agent of the host by ID; absent where the host offers no navigation. */
type OpenAgent = ((agentId: string) => void) | undefined;

/** The agent panel `board`: the board of the agent the panel belongs to. */
export function BoardPanel({ theme, navigation, params }: PluginAgentPanelProps) {
  const openAgent = useMemo<OpenAgent>(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
    [navigation],
  );
  return <BoardView agentId={params.agentId} theme={theme} openAgent={openAgent} />;
}

/** The sidebar view: the board of the agent in focus, following focus. */
export function BoardSidebar({ theme, active, navigation }: PluginSidebarViewProps) {
  const agents = useAgents();
  const refs = useRef(agents);
  refs.current = agents;
  const openAgent = useMemo<OpenAgent>(
    () => (agentId: string) => {
      const ref = refs.current.find((a) => a.id === agentId);
      if (ref) navigation.openAgent(ref);
    },
    [navigation],
  );
  return <BoardView agentId={active.agent?.id ?? null} theme={theme} openAgent={openAgent} />;
}

/**
 * The view of the core in a frame, wired to the host bridge, for the board of one agent. Shows a line of text until
 * the core answers, and while there is no agent or it owns no board.
 */
function BoardView({ agentId, theme, openAgent }: { agentId: string | null; theme: PluginTheme; openAgent: OpenAgent }) {
  const core = useCoreUrl();
  if (!canEmbed) return <Message theme={theme} text="The board embeds on desktop and in the browser only." />;
  if (core.isError) return <Message theme={theme} text={core.error instanceof Error ? core.error.message : String(core.error)} />;
  if (!core.data) return <Message theme={theme} text={STARTING} />;
  return <LoadedView base={core.data} agentId={agentId} theme={theme} openAgent={openAgent} />;
}

/** Mounted once the plugin server has answered, so the subscription starts against a running plugin. */
function LoadedView({
  base,
  agentId,
  theme,
  openAgent,
}: { base: string; agentId: string | null; theme: PluginTheme; openAgent: OpenAgent }) {
  const [boards, setBoards] = useState<{ base: string | null; list: BoardSummary[]; error?: string } | null>(null);
  useSubscription(boardsSubscription, {}, (event) => setBoards({ base: event.base, list: event.boards, error: event.error }));

  if (boards?.error) return <Message theme={theme} text={boards.error} />;
  if (!boards) return <Message theme={theme} text={STARTING} />;
  const choice = chooseBoard(agentId, boards.list);
  if (choice.kind === "no-agent") return <Message theme={theme} text={NO_AGENT} />;
  if (choice.kind === "no-board") return <Message theme={theme} text={NO_BOARD} />;
  // A core that came back on another address (restarted, or the Core URL setting changed) loads the view anew.
  const current = boards.base ?? base;
  return <BoardFrame key={current} base={current} board={choice.board} theme={theme} openAgent={openAgent} />;
}

function BoardFrame({
  base,
  board,
  theme,
  openAgent,
}: { base: string; board: string; theme: PluginTheme; openAgent: OpenAgent }) {
  const toast = useToast();
  const mode = themeMode(theme.colors.surface0);
  const agents = useAgents();
  const agentIds = useRef(new Set<string>());
  agentIds.current = new Set(agents.map((a) => a.id));
  // The first board and theme go in the URL; later changes reach the loaded view as messages.
  // A fresh v per mount makes the browser fetch index.html anew, past any copy cached before the core sent no-cache.
  const [url] = useState(() => `${boardUrl(base, board, mode)}&v=${Date.now()}`);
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
