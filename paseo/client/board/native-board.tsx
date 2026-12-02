import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, type LayoutChangeEvent, Pressable, Text, View } from "react-native";
import { type Section, boardTitle, queuedCount, sections, waitingCount } from "../../shared/board/logic";
import type { Board, Pin } from "../../shared/board/types";
import { type Shown, hasGhosts, withGhosts } from "./ghosts";
import { PinCard, type PinEnv } from "./pin-card";
import { SEEN_DELAY_MS, inFront, inView, win } from "./seen";
import { toReport } from "./drafts";

/** How long a pin that left the board stays in place after the last interaction (contract section 6). */
export const TAKEN_LINGER_MS = 2000;

const EMPTY: Record<Section, Shown[]> = { important: [], main: [], status: [] };

/**
 * One scroll region of the board. Reports seen (contract section 4) a changed or new pin that has been in view for a
 * second while the app is in front and the window has focus.
 */
function Region({
  list,
  env,
  onScroll,
  style,
  empty,
}: {
  list: Shown[];
  env: PinEnv;
  onScroll(): void;
  style: object;
  empty?: string;
}) {
  const layouts = useRef(new Map<string, { y: number; height: number }>());
  const viewport = useRef({ scrollY: 0, height: 0 });
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const latest = useRef(list);
  latest.current = list;

  const check = () => {
    const active = inFront(AppState.currentState);
    for (const s of latest.current) {
      const id = s.pin.id;
      const box = layouts.current.get(id);
      const wanted = !s.ghost && toReport(s.pin) && active && !!box && inView(box, viewport.current);
      if (wanted && !timers.current.has(id)) {
        timers.current.set(
          id,
          setTimeout(() => {
            timers.current.delete(id);
            const now = latest.current.find((x) => x.pin.id === id);
            const b = layouts.current.get(id);
            if (now && !now.ghost && toReport(now.pin) && b && inView(b, viewport.current)) env.actions.seen(now.pin);
          }, SEEN_DELAY_MS),
        );
      } else if (!wanted && timers.current.has(id)) {
        clearTimeout(timers.current.get(id));
        timers.current.delete(id);
      }
    }
  };

  useEffect(() => {
    check();
  });
  useEffect(() => {
    const sub = AppState.addEventListener("change", check);
    win.addEventListener?.("focus", check);
    win.addEventListener?.("blur", check);
    return () => {
      sub.remove();
      win.removeEventListener?.("focus", check);
      win.removeEventListener?.("blur", check);
      for (const t of timers.current.values()) clearTimeout(t);
      timers.current.clear();
    };
  }, []);

  return (
    <ScrollView
      style={style}
      contentContainerStyle={{ gap: 6, paddingVertical: 6, paddingHorizontal: 2 }}
      scrollEventThrottle={100}
      onLayout={(e: LayoutChangeEvent) => {
        viewport.current = { ...viewport.current, height: e.nativeEvent.layout.height };
        check();
      }}
      onScroll={(e) => {
        viewport.current = { ...viewport.current, scrollY: e.nativeEvent.contentOffset.y };
        onScroll();
        check();
      }}
    >
      {list.length === 0 && empty ? <Text style={{ color: env.p.muted, fontSize: 13, paddingHorizontal: 8 }}>{empty}</Text> : null}
      {list.map((s) => (
        <PinCard
          key={s.pin.id}
          pin={s.pin}
          ghost={s.ghost}
          env={env}
          onLayout={(e) => {
            layouts.current.set(s.pin.id, { y: e.nativeEvent.layout.y, height: e.nativeEvent.layout.height });
            check();
          }}
        />
      ))}
    </ScrollView>
  );
}

/**
 * The board, drawn natively (contract section 6): a header with the name and the counts, the critical pins at the top
 * (folded on a press of their heading), the other pins in board order, and the status pins at the bottom, newest
 * first, with Clear all.
 */
export function NativeBoard({ board, env: outer, compact }: { board: Board; env: Omit<PinEnv, "touch">; compact: boolean }) {
  const { p } = outer;
  const [criticalOpen, setCriticalOpen] = useState(true);

  // Pins that left the board stay in place until nobody has touched the board for TAKEN_LINGER_MS.
  const shown = useRef<Record<Section, Shown[]>>(EMPTY);
  const [dropTick, setDropTick] = useState(0);
  const dropped = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const regions = useMemo(() => {
    const drop = dropTick !== dropped.current;
    dropped.current = dropTick;
    const s = sections(board.pins);
    const next: Record<Section, Shown[]> = {
      important: withGhosts(shown.current.important, s.important, drop),
      main: withGhosts(shown.current.main, s.main, drop),
      status: withGhosts(shown.current.status, s.status, drop),
    };
    shown.current = next;
    return next;
  }, [board, dropTick]);
  const ghosts = hasGhosts(regions.important) || hasGhosts(regions.main) || hasGhosts(regions.status);
  const arm = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setDropTick((t) => t + 1);
    }, TAKEN_LINGER_MS);
  };
  const ghostsRef = useRef(ghosts);
  ghostsRef.current = ghosts;
  /**
   * Any interaction starts the count again while a pin waits to go: a press, pointer movement, a scroll, a focus
   * change and a key, each as far as the client reports it.
   */
  const bump = () => {
    if (ghostsRef.current) arm();
  };
  const env: PinEnv = { ...outer, touch: bump };
  // A key anywhere on the board, where the board is a web page; elsewhere React Native reports only the keys of a
  // text field, which the fields pass on through `touch`.
  const keys: object = outer.web ? { onKeyDownCapture: bump } : {};
  // Only a pin leaving starts the count; a redraw from an agent update is no interaction.
  const before = useRef(0);
  const count = regions.important.length + regions.main.length + regions.status.length - board.pins.length;
  useEffect(() => {
    if (count > before.current) arm();
    before.current = count;
  }, [count]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const waiting = waitingCount(board);
  const queued = queuedCount(board);
  const critical = regions.important;
  const statusOpen = regions.status.some((s) => !s.ghost && !s.pin.answer);
  const nothing = !board.pins.some((x: Pin) => x.kind !== "status" && x.kind !== "critical");
  const pad = compact ? 8 : 10;

  return (
    <View
      style={{ flex: 1, backgroundColor: p.bg, paddingHorizontal: pad }}
      onStartShouldSetResponderCapture={() => {
        bump();
        return false;
      }}
      onPointerMove={bump}
      onFocus={bump}
      onBlur={bump}
      {...keys}
    >
      <View
        style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingTop: 8, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: p.border }}
      >
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.text, fontSize: 15, fontWeight: "700" }}>
          {boardTitle(board)}
        </Text>
        <Text
          accessibilityLabel={`${waiting} waiting, ${queued} queued. A queued answer goes to the agent when it is idle; until then it can be taken back.`}
          style={{ color: p.muted, fontSize: 13 }}
        >
          {`${waiting} waiting · ${queued} queued`}
        </Text>
      </View>

      {critical.length ? (
        <View style={{ flexShrink: 1, maxHeight: criticalOpen ? "30%" : undefined, borderBottomWidth: 1, borderBottomColor: p.border }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: criticalOpen }}
            accessibilityLabel={criticalOpen ? "Fold the critical pins" : "Show the critical pins"}
            onPress={() => setCriticalOpen((o) => !o)}
            style={{ paddingTop: 4 }}
          >
            <Text style={{ color: p.critical, fontSize: 12, fontWeight: "600" }}>{`${criticalOpen ? "▾" : "▸"} Critical · ${critical.filter((s) => !s.ghost).length}`}</Text>
          </Pressable>
          {criticalOpen ? <Region list={critical} env={env} onScroll={bump} style={{ flexShrink: 1 }} /> : null}
        </View>
      ) : null}

      <View style={{ flex: 1, minHeight: 0 }}>
        {nothing && !regions.main.length ? (
          <Text style={{ color: p.muted, textAlign: "center", paddingVertical: 20 }}>Nothing waiting on you.</Text>
        ) : (
          <Region list={regions.main} env={env} onScroll={bump} style={{ flex: 1 }} />
        )}
      </View>

      <View style={{ flexShrink: 1, maxHeight: "22%", borderTopWidth: 1, borderTopColor: p.border }}>
        {statusOpen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear all: dismiss every status pin"
            onPress={env.actions.clearStatus}
            style={{ position: "absolute", top: -9, right: 28, zIndex: 1, backgroundColor: p.bg, paddingHorizontal: 6 }}
          >
            <Text style={{ color: p.muted, fontSize: 11 }}>Clear all</Text>
          </Pressable>
        ) : null}
        <Region list={regions.status} env={env} onScroll={bump} style={{ flexShrink: 1 }} empty="No status yet." />
      </View>
    </View>
  );
}
