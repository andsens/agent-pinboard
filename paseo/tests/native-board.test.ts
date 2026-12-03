import { describe, expect, it, vi } from "vitest";
import { editedDraft, reconcileDrafts, toReport } from "../client/board/drafts";
import { hasGhosts, withGhosts } from "../client/board/ghosts";
import { inFront, inView } from "../client/board/seen";
import { setTooltip } from "../client/board/tooltip";
import { BoardFeed } from "../server/board-feed";
import { canSend, sections } from "../shared/board/logic";
import { fieldPlaceholder, iconRow, pressAction, showField, unknownKind } from "../shared/board/pin-ui";
import type { Board, Pin } from "../shared/board/types";

const pin = (id: string, extra: Partial<Pin> = {}): Pin => ({
  id,
  kind: "decision",
  summary: `pin ${id}`,
  from: { agent: "a1" },
  createdAt: "2026-12-02T10:00:00Z",
  updatedAt: "2026-12-02T10:00:00Z",
  revision: 1,
  ...extra,
});
const board = (pins: Pin[], extra: Partial<Board> = {}): Board => ({
  id: "b-1",
  owner: "a1",
  createdAt: "2026-12-02T10:00:00Z",
  updatedAt: "2026-12-02T10:00:00Z",
  pins,
  ...extra,
});

describe("BoardFeed", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("sends the board the agent owns, again only when it changed, and null once it owns none", async () => {
    let current = board([pin("p1")]);
    const fetchBoard = vi.fn(async () => current);
    const feed = new BoardFeed(fetchBoard);
    const events: unknown[] = [];
    feed.add("a1", (e) => events.push(e));
    feed.setBoards([{ id: "b-1", owner: "a1", pins: 1, queued: 0 }]);
    await settle();
    expect(events).toEqual([{ board: current }]);

    feed.boardChanged("b-1");
    await settle();
    expect(events).toHaveLength(1);

    current = board([pin("p1"), pin("p2")]);
    feed.boardChanged("b-2");
    await settle();
    expect(events).toHaveLength(1);
    feed.boardChanged("b-1");
    await settle();
    expect(events.at(-1)).toEqual({ board: current });

    feed.setBoards([{ id: "b-1", pins: 2, queued: 0 }]);
    await settle();
    expect(events.at(-1)).toEqual({ board: null });
  });

  it("passes on why there are no boards", async () => {
    const feed = new BoardFeed(async () => null);
    const events: unknown[] = [];
    feed.add("a1", (e) => events.push(e));
    feed.setError("no store");
    await settle();
    expect(events).toEqual([{ board: null, error: "no store" }]);
  });

  it("stops sending to a watcher that left", async () => {
    const feed = new BoardFeed(async () => board([pin("p1")]));
    const push = vi.fn();
    const stop = feed.add("a1", push);
    stop();
    feed.setBoards([{ id: "b-1", owner: "a1", pins: 1, queued: 0 }]);
    await settle();
    expect(push).not.toHaveBeenCalled();
  });
});

describe("ghosts", () => {
  it("keeps a pin that left in place after the pin it followed, until dropped", () => {
    const [a, b, c] = [pin("p1"), pin("p2"), pin("p3")];
    const before = withGhosts([], [a, b, c], false);
    const after = withGhosts(before, [a, c], false);
    expect(after.map((s) => [s.pin.id, s.ghost])).toEqual([
      ["p1", false],
      ["p2", true],
      ["p3", false],
    ]);
    expect(hasGhosts(after)).toBe(true);
    const first = withGhosts(before, [b, c], false);
    expect(first.map((s) => s.pin.id)).toEqual(["p1", "p2", "p3"]);
    expect(withGhosts(after, [a, c], true).map((s) => s.pin.id)).toEqual(["p1", "p3"]);
    expect(withGhosts(after, [a, b, c], false).every((s) => !s.ghost)).toBe(true);
  });
});

describe("seen", () => {
  it("counts a pin in view with most of it showing", () => {
    expect(inView({ y: 0, height: 100 }, { scrollY: 0, height: 300 })).toBe(true);
    expect(inView({ y: 250, height: 100 }, { scrollY: 0, height: 300 })).toBe(false);
    expect(inView({ y: 220, height: 100 }, { scrollY: 0, height: 300 })).toBe(true);
    expect(inView({ y: 260, height: 100 }, { scrollY: 0, height: 300 })).toBe(false);
    expect(inView({ y: 0, height: 1000 }, { scrollY: 100, height: 300 })).toBe(true);
    expect(inView({ y: 0, height: 0 }, { scrollY: 0, height: 300 })).toBe(false);
    expect(toReport(pin("p1", { changed: true }))).toBe(true);
    expect(toReport(pin("p1"))).toBe(false);
  });

  it("counts the board as in front only while the app is active and its window has focus", () => {
    expect(inFront("active", { hasFocus: () => true })).toBe(true);
    // a visible window beside the one in use
    expect(inFront("active", { hasFocus: () => false })).toBe(false);
    expect(inFront("background", { hasFocus: () => true })).toBe(false);
    // a phone app has no window
    expect(inFront("active", undefined)).toBe(true);
    expect(inFront("inactive", undefined)).toBe(false);
  });
});

describe("tooltips", () => {
  it("puts the label on a DOM node as its title, and leaves a native element alone", () => {
    const attrs = new Map<string, string>();
    setTooltip({ setAttribute: (k: string, v: string) => attrs.set(k, v) }, "Done · Enter");
    expect(attrs.get("title")).toBe("Done · Enter");
    expect(() => setTooltip({ measure() {} }, "Done")).not.toThrow();
    expect(() => setTooltip(null, "Done")).not.toThrow();
  });
});

describe("drafts", () => {
  it("drops a local draft once the store has it, and on a queued pin", () => {
    const local = new Map([
      ["p1", { revision: 1, text: "a" }],
      ["p2", { revision: 1, text: "b" }],
      ["p3", { revision: 1, choices: ["x"] }],
      ["p9", { revision: 1, text: "gone" }],
    ]);
    const b = board([
      pin("p1", { draft: { revision: 1, text: "a" } }),
      pin("p2", { draft: { revision: 1, text: "old" } }),
      pin("p3", { answer: { revision: 1, action: "answer", choices: ["y"] } }),
    ]);
    expect([...reconcileDrafts(local, b, () => false, () => false).keys()]).toEqual(["p2"]);
    expect([...reconcileDrafts(local, b, (id) => id === "p1", (id) => id === "p3").keys()]).toEqual(["p1", "p2", "p3"]);
  });

  it("makes an edited draft current and leaves out empty fields", () => {
    expect(editedDraft(pin("p1", { revision: 3 }), { revision: 1, text: "x", choice: "a" }, { text: "" })).toEqual({ revision: 3, choice: "a" });
  });
});

describe("shared pin UI", () => {
  it("orders the icons of each kind as the contract says", () => {
    const icons = (p: Pin) => iconRow(p, undefined, false).map((e) => (e.kind === "action" ? e.action : e.kind));
    expect(icons(pin("p1"))).toEqual(["answer", "rephrase", "dismiss"]);
    expect(icons(pin("p1", { kind: "approval" }))).toEqual(["approve", "answer", "rephrase", "reject"]);
    expect(icons(pin("p1", { kind: "task" }))).toEqual(["done", "answer", "rephrase", "dismiss"]);
    expect(icons(pin("p1", { kind: "critical" }))).toEqual(["note", "acknowledge"]);
    expect(icons(pin("p1", { kind: "status" }))).toEqual(["dismiss"]);
    expect(icons(pin("p1", { answer: { revision: 1, action: "dismiss" } }))).toEqual(["queued", "take-back"]);
    expect(icons(pin("p1", { answer: { revision: 1, action: "answer", choice: "a" } }))).toEqual(["take-back"]);
  });

  it("names the shortcut only where the field has one", () => {
    const label = (shortcut?: string) => {
      const e = iconRow(pin("p1", { kind: "task" }), undefined, false, shortcut)[0]!;
      return e.kind === "action" ? e.label : "";
    };
    expect(label()).toBe("Done · Enter");
    expect(label("")).toBe("Done");
  });

  it("opens the field for a missing text", () => {
    expect(pressAction(pin("p1"), "answer", undefined)).toBe("open-field");
    expect(pressAction(pin("p1"), "answer", { revision: 1, text: "yes" })).toBe("send");
    expect(showField(pin("p1", { kind: "critical" }), undefined, false)).toBe(false);
    expect(showField(pin("p1", { kind: "critical" }), undefined, true)).toBe(true);
    expect(fieldPlaceholder(pin("p1", { options: [{ id: "a", label: "A" }] }))).toBe("Other answer");
  });

  it("shows a pin of a kind it doesn't know without actions", () => {
    const p = pin("p1", { kind: "note" as never });
    expect(sections([p]).main).toEqual([p]);
    expect(iconRow(p, undefined, false)).toEqual([]);
    expect(canSend(p, "answer", { revision: 1, text: "x" })).toBe("a note pin takes no answer");
    expect(showField(p, undefined, false)).toBe(false);
    expect(unknownKind(p)).toBe('A "note" pin. This version of the board doesn\'t know the kind and can\'t answer it.');
    expect(unknownKind(pin("p1"))).toBeNull();
  });

  it("puts critical pins on top and status newest first at the bottom", () => {
    const s = sections([
      pin("p1", { kind: "status", updatedAt: "2026-12-02T10:00:00Z" }),
      pin("p2", { kind: "critical" }),
      pin("p3"),
      pin("p4", { kind: "status", updatedAt: "2026-12-02T11:00:00Z" }),
    ]);
    expect([s.important, s.main, s.status].map((l) => l.map((p) => p.id))).toEqual([["p2"], ["p3"], ["p4", "p1"]]);
  });
});

