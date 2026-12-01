import { describe, expect, it, vi } from "vitest";
import { createHostBridge } from "../client/bridge";
import { boardUrl, envelope, fromView, linkAction, originOf, parseViewMessage, themeMode } from "../client/protocol";
import type { GoResult } from "../shared/contracts";

const msg = (type: string, fields: Record<string, unknown> = {}) => ({ source: "agent-pinboard", version: 1, type, ...fields });

describe("parseViewMessage", () => {
  it("reads the view messages of section 8", () => {
    expect(parseViewMessage(msg("ready"))).toEqual({ type: "ready" });
    expect(parseViewMessage(msg("go", { board: "b-1" }))?.type).toBe("go");
    expect(parseViewMessage(msg("open-session", { agent: "a1" }))?.type).toBe("open-session");
    expect(parseViewMessage(msg("open-link", { link: { kind: "file", target: "x.go:3" } }))?.type).toBe("open-link");
  });
  it("ignores other sources, versions, types and bad fields", () => {
    expect(parseViewMessage({ ...msg("ready"), source: "beads-graph" })).toBeNull();
    expect(parseViewMessage({ ...msg("ready"), version: 2 })).toBeNull();
    expect(parseViewMessage(msg("dance"))).toBeNull();
    expect(parseViewMessage(msg("go"))).toBeNull();
    expect(parseViewMessage(msg("go", { board: "" }))).toBeNull();
    expect(parseViewMessage(msg("open-link", { link: { kind: "file" } }))).toBeNull();
    expect(parseViewMessage(null)).toBeNull();
    expect(parseViewMessage("ready")).toBeNull();
  });
  it("wraps host messages in the envelope", () => {
    expect(envelope({ type: "theme", mode: "dark" })).toEqual(msg("theme", { mode: "dark" }));
  });
});

describe("fromView", () => {
  const view = { name: "view window" };
  const pin = { name: "pin frame inside the view" };
  const origin = "http://127.0.0.1:4000";
  it("takes messages from the window of the view at its origin", () => {
    expect(fromView({ source: view, origin }, view, origin)).toBe(true);
  });
  it("refuses a forged message from a pin frame, even with the source field of the view", () => {
    // a free-form pin calls top.postMessage({ source: "agent-pinboard", version: 1, type: "go", board })
    expect(fromView({ source: pin, origin: "null" }, view, origin)).toBe(false);
    expect(fromView({ source: pin, origin }, view, origin)).toBe(false);
  });
  it("refuses another origin, and everything while there is no frame", () => {
    expect(fromView({ source: view, origin: "http://evil.example" }, view, origin)).toBe(false);
    expect(fromView({ source: null, origin }, null, origin)).toBe(false);
    expect(fromView({ source: undefined, origin }, undefined, origin)).toBe(false);
  });
});

describe("helpers", () => {
  it("tells light from dark by the surface colour", () => {
    expect(themeMode("#ffffff")).toBe("light");
    expect(themeMode("#111")).toBe("dark");
    expect(themeMode("rgb(0,0,0)")).toBe("dark");
  });
  it("finds the origin for postMessage", () => {
    expect(originOf("http://127.0.0.1:4000/?board=b")).toBe("http://127.0.0.1:4000");
    expect(originOf("https://Example.org:443/x")).toBe("https://example.org");
    expect(originOf("file:///x")).toBeNull();
  });
  it("builds the view URL of a board", () => {
    expect(boardUrl("http://127.0.0.1:4000/", "b-7k2m9q", "dark")).toBe("http://127.0.0.1:4000/?board=b-7k2m9q&theme=dark");
    expect(boardUrl("http://h/?board=old&x=1#frag", "b-2", "light")).toBe("http://h/?board=b-2&x=1&theme=light");
  });
  it("opens agents, commits and URLs, nothing else", () => {
    const agents = (id: string) => id === "a1";
    expect(linkAction({ kind: "transcript", target: "a1" }, agents)).toEqual({ kind: "agent", agentId: "a1" });
    expect(linkAction({ kind: "message", target: " a1 " }, agents)).toEqual({ kind: "agent", agentId: "a1" });
    expect(linkAction({ kind: "transcript", target: "/tmp/t.jsonl" }, agents)).toEqual({ kind: "none" });
    expect(linkAction({ kind: "commit", target: "andsens/agent-pinboard@bdea72a" }, agents)).toEqual({
      kind: "external",
      url: "https://github.com/andsens/agent-pinboard/commit/bdea72a",
    });
    expect(linkAction({ kind: "commit", target: "nonsense" }, agents)).toEqual({ kind: "none" });
    expect(linkAction({ kind: "url", target: "https://x.org" }, agents)).toEqual({ kind: "external", url: "https://x.org" });
    expect(linkAction({ kind: "url", target: "javascript:alert(1)" }, agents)).toEqual({ kind: "none" });
    expect(linkAction({ kind: "issue", target: "bd-dkvlu.4" }, agents)).toEqual({ kind: "none" });
    expect(linkAction({ kind: "file", target: "main.go:3" }, agents)).toEqual({ kind: "none" });
  });
});

function setup(go: (board: string) => Promise<GoResult> = async () => ({ ok: true, count: 2, message: "" })) {
  const posted: Record<string, unknown>[] = [];
  const openLink = vi.fn();
  const openSession = vi.fn();
  const bridge = createHostBridge({
    post: (m) => posted.push(m),
    capabilities: ["go", "open-link", "open-session"],
    go: vi.fn(go),
    openLink,
    openSession,
  });
  return { bridge, posted, openLink, openSession };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("host bridge", () => {
  it("answers ready with hello and the capabilities", () => {
    const { bridge, posted } = setup();
    bridge.receive(msg("ready"));
    expect(posted).toEqual([msg("hello", { host: "paseo", capabilities: ["go", "open-link", "open-session"] })]);
  });

  it("sends theme and board only to a ready view", () => {
    const { bridge, posted } = setup();
    bridge.theme("light");
    bridge.board("b-1");
    expect(posted).toEqual([]);
    bridge.receive(msg("ready"));
    bridge.theme("light");
    bridge.board("b-2");
    expect(posted.slice(1)).toEqual([msg("theme", { mode: "light" }), msg("board", { id: "b-2" })]);
  });

  it("answers go with go-result", async () => {
    const { bridge, posted } = setup();
    bridge.receive(msg("go", { board: "b-1" }));
    await flush();
    expect(posted).toEqual([msg("go-result", { board: "b-1", ok: true, count: 2, message: "" })]);
  });

  it("answers a failed go with ok false and the reason", async () => {
    const { bridge, posted } = setup(async () => {
      throw new Error("Plugin is gone");
    });
    bridge.receive(msg("go", { board: "b-1" }));
    await flush();
    expect(posted).toEqual([msg("go-result", { board: "b-1", ok: false, count: 0, message: "Plugin is gone" })]);
  });

  it("refuses a second go while the first is on its way", async () => {
    let release!: () => void;
    const { bridge, posted } = setup(
      () => new Promise((resolve) => (release = () => resolve({ ok: true, count: 1, message: "" }))),
    );
    bridge.receive(msg("go", { board: "b-1" }));
    bridge.receive(msg("go", { board: "b-1" }));
    expect(posted).toEqual([msg("go-result", { board: "b-1", ok: false, count: 0, message: "Go is already on its way." })]);
    release();
    await flush();
    expect(posted[1]).toEqual(msg("go-result", { board: "b-1", ok: true, count: 1, message: "" }));
    bridge.receive(msg("go", { board: "b-1" }));
    release();
    await flush();
    expect(posted).toHaveLength(3);
  });

  it("passes on links and sessions", () => {
    const { bridge, openLink, openSession } = setup();
    bridge.receive(msg("open-link", { link: { kind: "transcript", target: "a2" } }));
    bridge.receive(msg("open-session", { agent: "a3" }));
    expect(openLink).toHaveBeenCalledWith({ kind: "transcript", target: "a2" });
    expect(openSession).toHaveBeenCalledWith("a3");
  });

  it("ignores requests for what it doesn't offer, and says hello again when that changes", async () => {
    const { bridge, posted, openSession } = setup();
    bridge.receive(msg("ready"));
    bridge.setCapabilities(["go"]);
    expect(posted[1]).toEqual(msg("hello", { host: "paseo", capabilities: ["go"] }));
    bridge.receive(msg("open-session", { agent: "a3" }));
    expect(openSession).not.toHaveBeenCalled();
    bridge.setCapabilities(["go"]);
    expect(posted).toHaveLength(2);
    bridge.setCapabilities([]);
    bridge.receive(msg("go", { board: "b-1" }));
    await flush();
    expect(posted).toHaveLength(3);
  });
});
