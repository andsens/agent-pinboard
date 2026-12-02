import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { answerFrom, draftEmpty, sections, shownDraft } from "../../shared/board/logic";
import { editedDraft, reconcileDrafts, toReport } from "./drafts";
import type { Action, Board, Draft, Pin } from "../../shared/board/types";
import { boardSubscription, pinAnswerRpc, pinDraftRpc, pinSeenRpc } from "../../shared/contracts";

/** How long typing waits before the draft goes to the core, as in the view. */
export const DRAFT_SAVE_MS = 400;

export interface BoardFeedState {
  board: Board | null;
  base: string | null;
  error?: string;
}

/**
 * The board an agent owns, live from the plugin server (board.watch), with the drafts typed here and the actions that
 * answer through the plugin server. The same rules as the view (web/src/main.ts).
 */
export function useBoard(agentId: string) {
  const toast = useToast();
  const [feed, setFeed] = useState<BoardFeedState | null>(null);
  const [, setVersion] = useState(0);
  const rerender = useCallback(() => setVersion((v) => v + 1), []);

  const local = useRef(new Map<string, Draft>());
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const redrafting = useRef(new Set<string>());
  const boardRef = useRef<Board | null>(null);

  const subscription = useSubscription(boardSubscription, { agent: agentId }, (event) => {
    local.current = reconcileDrafts(
      local.current,
      event.board,
      (id) => saveTimers.current.has(id),
      (id) => redrafting.current.has(id),
    );
    boardRef.current = event.board;
    setFeed(event);
  });

  const callDraft = useRpc(pinDraftRpc);
  const callAnswer = useRpc(pinAnswerRpc);
  const callSeen = useRpc(pinSeenRpc);

  const fail = useCallback((e: unknown) => toast.error(e instanceof Error ? e.message : String(e)), [toast]);

  useEffect(
    () => () => {
      for (const t of saveTimers.current.values()) clearTimeout(t);
    },
    [],
  );

  return useMemo(() => {
    const boardId = () => boardRef.current?.id ?? "";
    const current = (pin: Pin) => boardRef.current?.pins.find((p) => p.id === pin.id) ?? pin;

    /** What the pin shows as its draft: typed here, else the queued set of a multiple-choice pin, else the saved one. */
    const draft = (pin: Pin): Draft | undefined => local.current.get(pin.id) ?? shownDraft(current(pin));

    const saveDraft = (pin: Pin) => {
      if (!saveTimers.current.has(pin.id)) return;
      clearTimeout(saveTimers.current.get(pin.id));
      saveTimers.current.delete(pin.id);
      const d = local.current.get(pin.id);
      if (!d) return;
      callDraft({ board: boardId(), pin: pin.id, draft: draftEmpty(d) ? null : d }).catch(fail);
    };

    const editDraft = (pin: Pin, change: Partial<Draft>) => {
      local.current.set(pin.id, editedDraft(pin, draft(pin), change));
      clearTimeout(saveTimers.current.get(pin.id));
      saveTimers.current.set(
        pin.id,
        setTimeout(() => saveDraft(pin), DRAFT_SAVE_MS),
      );
      rerender();
    };

    const send = (pin: Pin, action: Action, from?: Draft) => {
      clearTimeout(saveTimers.current.get(pin.id));
      saveTimers.current.delete(pin.id);
      const answer = answerFrom(pin, action, from ?? draft(pin));
      callAnswer({ board: boardId(), pin: pin.id, answer, seen: toReport(pin) }).then(() => {
        local.current.delete(pin.id);
        rerender();
      }, fail);
    };

    const takeBack = (pin: Pin) => {
      callAnswer({ board: boardId(), pin: pin.id, answer: null }).catch(fail);
    };

    /** Takes the queued answer back and puts `d` in its place as the draft (a tick on a queued pin). */
    const redraft = (pin: Pin, d: Draft) => {
      const board = boardId();
      local.current.set(pin.id, d);
      redrafting.current.add(pin.id);
      rerender();
      (async () => {
        try {
          await callAnswer({ board, pin: pin.id, answer: null });
          await callDraft({ board, pin: pin.id, draft: draftEmpty(d) ? null : d });
        } finally {
          redrafting.current.delete(pin.id);
        }
      })().catch(fail);
    };

    /** Dismisses every status pin that has no answer yet, like the dismiss icon of each. */
    const clearStatus = () => {
      const board = boardId();
      const open = sections(boardRef.current?.pins ?? []).status.filter((p) => !p.answer);
      Promise.all(open.map((p) => callAnswer({ board, pin: p.id, answer: answerFrom(p, "dismiss", undefined) }))).catch(fail);
    };

    const seen = (pin: Pin) => {
      callSeen({ board: boardId(), pin: pin.id }).catch(fail);
    };

    return { feed, subscription, draft, editDraft, send, takeBack, redraft, clearStatus, seen, fail };
    // `feed` changes with every event; the helpers read the latest board through refs.
  }, [feed, subscription, callDraft, callAnswer, callSeen, fail, rerender]);
}

export type BoardActions = ReturnType<typeof useBoard>;
