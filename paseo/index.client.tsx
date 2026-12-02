import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BoardPanel, BoardSidebar } from "./client/board-panel";
import { ICON, PinWithDot } from "./client/pill-icon";
import { BoardPills, type PillTarget, followAgents, pillText } from "./client/session-pills";
import { SettingsScreen } from "./client/settings-screen";
import { waitForPlugin } from "./client/wait-for-plugin";
import { BOARD_PANEL, boardsSubscription, coreUrlRpc } from "./shared/contracts";

/** What a pill shows: the label, and the pin icon with a dot while the board has something new. */
const pillLook = (target: PillTarget) => ({ ...pillText(target), icon: target.unseen ? PinWithDot : ICON });

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({ id: "pinboard", title: "Pinboard", icon: ICON, Component: SettingsScreen });
  client.addAgentPanel({ id: BOARD_PANEL, title: "Pinboard", icon: ICON, Component: BoardPanel });
  // Chosen under Settings > Sidebar > Sidebar view; it takes the place of the workspace list. The SDK (0.18) has no
  // call that opens or selects a sidebar view, so the pill keeps opening the panel.
  client.addSidebarView({
    id: "pinboard",
    title: "Pinboard",
    description: "The board of the agent in focus",
    Component: BoardSidebar,
  });
  client.addCommandCenterItem({
    id: "open-board",
    title: "Pinboard: this agent's board",
    icon: ICON,
    keywords: ["pinboard", "pins", "answers"],
    context: "agent",
    onSelect: ({ openPanel }) => openPanel(BOARD_PANEL),
  });

  // A pill above the composer of every agent that owns a board (contract section 9). A press opens the board in the
  // agent panel.
  const pills = new BoardPills((target) => {
    const open = () => client.openPanel(BOARD_PANEL, { workspaceId: target.workspaceId, agentId: target.agentId });
    const registration = client.addComposerPill({
      id: "pinboard",
      workspaceId: target.workspaceId,
      agentId: target.agentId,
      button: { ...pillLook(target), behavior: { kind: "action", onPress: open } },
    });
    return {
      update: (next) => registration.update(pillLook(next)),
      remove: () => registration.remove(),
    };
  });
  const stopAgents = followAgents(client.paseo, pills, (error) =>
    console.error("[agent-pinboard] watching agents failed:", error),
  );

  // The boards come from the plugin server once it runs; a subscription opened before it is up would stay closed.
  let stopped = false;
  let release: (() => void) | null = null;
  waitForPlugin(() => client.rpc(coreUrlRpc, {})).then(
    () => {
      if (stopped) return;
      const handle = client.subscribe(boardsSubscription, {}, (event) => pills.setBoards(event.boards));
      release = () => handle.release();
    },
    (error: unknown) => console.error("[agent-pinboard] no core, so no pills:", error),
  );

  return () => {
    stopped = true;
    release?.();
    stopAgents();
    pills.clear();
  };
}
