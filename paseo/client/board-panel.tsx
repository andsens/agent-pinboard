import { type PluginAgentPanelProps, type PluginHostProps, openExternalUrl, useAgents, useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { Text, View } from "react-native";
import type { Link } from "../shared/board/types";
import { storeRpc } from "../shared/contracts";
import { palette } from "./board/colors";
import { NativeBoard } from "./board/native-board";
import type { PinEnv } from "./board/pin-card";
import { useBoard } from "./board/use-board";
import { linkAction } from "./links";
import { waitForPlugin } from "./wait-for-plugin";

/** What the panel shows while the plugin server comes up and opens the boards. */
export const STARTING = "Starting the pinboard…";

/** A quiet line of muted text on the surface colour. */
function Message({ theme, text }: { theme: PluginHostProps["theme"]; text: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foregroundMuted, padding: 16 }}>{text}</Text>
    </View>
  );
}

/** The state directory of the boards, once the plugin server has opened them. Waits while the plugin starts. */
function useStore() {
  const call = useRpc(storeRpc);
  return useQuery({
    queryKey: ["pinboard", "store"],
    queryFn: () => waitForPlugin(async () => (await call({})).state),
    staleTime: Infinity,
    retry: false,
  });
}

/**
 * The board of one agent (the agent panel `board`), drawn natively in every Paseo client (desktop, web, iOS, Android)
 * from the board the plugin server follows (board.watch). Answers go back through the plugin server to the store.
 */
export function BoardPanel(props: PluginAgentPanelProps) {
  const store = useStore();
  const { theme } = props;
  if (store.isError) return <Message theme={theme} text={store.error instanceof Error ? store.error.message : String(store.error)} />;
  if (!store.data) return <Message theme={theme} text={STARTING} />;
  return <LoadedPanel {...props} />;
}

/** Mounted once the plugin server has answered, so the subscription starts against a running plugin. */
function LoadedPanel({ theme, layout, navigation, params }: PluginAgentPanelProps) {
  const board = useBoard(params.agentId);
  const toast = useToast();
  const agents = useAgents();
  const agentIds = useRef(new Set<string>());
  agentIds.current = new Set(agents.map((a) => a.id));
  const p = useMemo(() => palette(theme), [theme]);

  const openAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
    [navigation],
  );
  // Links (contract section 7): an agent of this host opens, a commit or URL opens outside; anything else, and an
  // agent where this client can't navigate, is copied.
  const openLink = (link: Link) => {
    const action = linkAction(link, (id) => agentIds.current.has(id));
    if (action.kind === "agent" && openAgent) return openAgent(action.agentId);
    if (action.kind === "external") return void openExternalUrl(action.url).catch(board.fail);
    const text = action.kind === "copy" ? action.text : action.agentId;
    copyText(text).then(
      () => toast.show(`Copied ${link.kind}: ${text}`),
      () => toast.show(`${link.kind}: ${text}`),
    );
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
  const env: Omit<PinEnv, "touch"> = {
    p,
    web: layout.platform === "web",
    board: feed.board.id,
    actions: board,
    openLink,
    openAgent,
  };
  return <NativeBoard board={feed.board} env={env} compact={layout.compact} />;
}
