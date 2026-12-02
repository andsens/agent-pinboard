import type { BoardSummary } from "../shared/contracts";

/** What a board view shows for an agent, given the board list: its board, or why there is none. */
export type BoardChoice = { kind: "board"; board: string } | { kind: "no-agent" } | { kind: "no-board" };

export function chooseBoard(agentId: string | null, boards: readonly BoardSummary[]): BoardChoice {
  if (!agentId) return { kind: "no-agent" };
  const board = boards.find((b) => b.owner === agentId)?.id;
  return board ? { kind: "board", board } : { kind: "no-board" };
}

export const NO_BOARD =
  "This session has no board. It gets one with its first pin, or by claiming the board of another session.";
export const NO_AGENT = "Open an agent to see its board here.";
