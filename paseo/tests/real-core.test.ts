// Against a real `pinboard serve`, when PINBOARD_BIN names the binary (go build -o /tmp/pinboard . in the
// repo root); skipped otherwise.
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BoardFeed, type BoardFeedEvent } from "../server/board-feed";
import { followBoards } from "../server/boards";
import * as coreApi from "../server/core-api";
import { CoreServer, baseOf, checkCore, exitCoreOf, listeningUrl, mcpUrl } from "../server/core";
import { deliverBoard } from "../server/deliver";
import type { BoardSummary } from "../shared/contracts";

const BIN = process.env.PINBOARD_BIN;

describe.skipIf(!BIN)("against the real core", () => {
  const core = new CoreServer(
    ({ command, args }) => spawn(command, args, { stdio: "pipe" }) as ChildProcessWithoutNullStreams,
    async (child) => {
      if (child.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.kill("SIGTERM");
      });
    },
  );
  let base = "";

  beforeAll(async () => {
    base = baseOf(await core.url({ binary: BIN!, state: mkdtempSync(join(tmpdir(), "pinboard-state-")), port: "0" }));
  });
  afterAll(() => core.stop());

  const pin = async (agent: string, summary: string) => {
    const res = await fetch(mcpUrl(base, agent), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pin_decision", arguments: { summary } } }),
    });
    const body = (await res.json()) as { result: { structuredContent: { board: string; pin: string } } };
    return body.result.structuredContent;
  };
  const answer = (board: string, pinId: string, text: string) =>
    fetch(new URL(`api/boards/${board}/pins/${pinId}/answer`, base), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "answer", text }),
    });
  const getBoard = async (board: string) => (await (await fetch(new URL(`api/boards/${board}`, base))).json()) as { owner?: string; pins: { id: string }[] };

  it("follows the boards, sends the queue to the owner, and puts the answers back when the send fails", async () => {
    const seen: BoardSummary[][] = [];
    const stop = followBoards(base, (b) => seen.push(b), () => {}, fetch, 20);
    try {
      const { board, pin: p1 } = await pin("agent-1", "Ship it?");
      const { pin: p2 } = await pin("agent-1", "Rename it?");
      expect((await answer(board, p1, "yes")).status).toBe(204);
      await vi.waitFor(() => expect(seen.at(-1)).toMatchObject([{ id: board, owner: "agent-1", pins: 2, queued: 1, answeredAt: expect.any(String) }]));

      const failed = await deliverBoard(base, board, async () => Promise.reject(new Error("agent closed")));
      expect(failed).toEqual({ ok: false, count: 0, message: "Sending to the agent failed: agent closed; 1 answers are back in the queue" });
      expect((await getBoard(board)).pins.map((p) => p.id)).toEqual([p1, p2]);

      const sent: [string, string][] = [];
      const ok = await deliverBoard(base, board, async (agent, text) => void sent.push([agent, text]));
      expect(ok).toEqual({ ok: true, count: 1, message: "" });
      expect(sent[0]![0]).toBe("agent-1");
      expect(sent[0]![1]).toMatch(/^Pinboard answers \(1\), board b-[0-9a-z]{6}:\n\np1 decision "Ship it\?": answer\n> yes\n/);
      expect((await getBoard(board)).pins.map((p) => p.id)).toEqual([p2]);
      await vi.waitFor(() => expect(seen.at(-1)).toEqual([{ id: board, owner: "agent-1", pins: 1, queued: 0, unseen: 1 }]));
      // the board reports the new pin seen: nothing unseen left
      expect((await fetch(new URL(`api/boards/${board}/pins/${p2}/seen`, base), { method: "POST" })).status).toBe(204);
      await vi.waitFor(() => expect(seen.at(-1)).toEqual([{ id: board, owner: "agent-1", pins: 1, queued: 0 }]));

      // a transfer, as the label mirror makes it
      const moved = await fetch(new URL(`api/boards/${board}/owner`, base), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "agent-2" }),
      });
      expect(moved.status).toBe(200);
      await vi.waitFor(() => expect(seen.at(-1)?.[0]?.owner).toBe("agent-2"));
    } finally {
      stop();
    }
  });

  it("delivers a large answer as a file and puts it back in full after a failed send", async () => {
    const seen: BoardSummary[][] = [];
    const stop = followBoards(base, (b) => seen.push(b), () => {}, fetch, 20);
    try {
      const { board, pin: p1 } = await pin("agent-3", "Why?");
      expect((await answer(board, p1, "because ".repeat(300))).status).toBe(204);
      await vi.waitFor(() => expect(seen.at(-1)?.find((b) => b.id === board)).toMatchObject({ queued: 1 }));

      const failed = await deliverBoard(base, board, async () => Promise.reject(new Error("agent closed")));
      expect(failed.message).toBe("Sending to the agent failed: agent closed; 1 answers are back in the queue");

      const sent: string[] = [];
      expect(await deliverBoard(base, board, async (_, text) => void sent.push(text))).toEqual({ ok: true, count: 1, message: "" });
      const line = new RegExp(`^Pinboard answers \\(1\\), board ${board}:\\n\\n${p1} decision "Why\\?": answer, 2\\.4 kB of text in (/.*/answers/${board}/${p1}-r1\\.txt)\\n$`);
      expect(sent[0]).toMatch(line);
      const file = line.exec(sent[0]!)![1]!;
      expect(readFileSync(file, "utf8")).toBe(`Text:\n${"because ".repeat(300)}\n`);
      await vi.waitFor(() => expect(seen.at(-1)?.find((b) => b.id === board)).toMatchObject({ queued: 0, pins: 0 }));
    } finally {
      stop();
    }
  });

  it("feeds the native board and takes its drafts, answers, take-backs and seen reports", async () => {
    const feed = new BoardFeed((b, id) => coreApi.getBoard(b, id));
    const events: BoardFeedEvent[] = [];
    feed.add("agent-4", (e) => events.push(e));
    const stop = followBoards(base, (b) => feed.setBoards(base, b), () => {}, fetch, 20, (id) => feed.boardChanged(id));
    try {
      const { board, pin: p1 } = await pin("agent-4", "Merge it?");
      const last = () => events.at(-1)?.board?.pins.find((p) => p.id === p1);
      await vi.waitFor(() => expect(last()?.summary).toBe("Merge it?"));
      expect(last()?.unseen).toBe(true);

      await coreApi.putDraft(base, board, p1, { revision: 1, text: "maybe" });
      await vi.waitFor(() => expect(last()?.draft).toEqual({ revision: 1, text: "maybe" }));
      await coreApi.putAnswer(base, board, p1, { revision: 1, action: "answer", text: "yes" });
      await vi.waitFor(() => expect(last()?.answer).toMatchObject({ action: "answer", text: "yes" }));
      // taken back, the answer is the draft again
      await coreApi.putAnswer(base, board, p1, null);
      await vi.waitFor(() => expect(last()?.answer).toBeUndefined());
      expect(last()?.draft).toMatchObject({ text: "yes" });
      await coreApi.markSeen(base, board, p1);
      await vi.waitFor(() => expect(last()?.unseen).toBeUndefined());
      await expect(coreApi.putAnswer(base, board, p1, { revision: 1, action: "approve" })).rejects.toThrow(/400/);
    } finally {
      stop();
      feed.clear();
    }
  });
});

describe.skipIf(!BIN)("one core per state directory", () => {
  // stops as terminateProcess of the SDK does: the signal, without waiting for the exit
  // `failureMs`: how long a failed start stands, 0 where the test starts again at once
  const plugin = (failureMs?: number) =>
    new CoreServer(
      ({ command, args }) => spawn(command, args, { stdio: "pipe" }) as ChildProcessWithoutNullStreams,
      async (child, signal) => void child.kill(signal),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      failureMs,
    );
  // a core started by hand
  const byHand = async (state: string) => {
    const child = spawn(BIN!, ["serve", "--listen", "127.0.0.1:0", "--state", state], { stdio: "pipe" });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const url = listeningUrl(await new Promise<string>((resolve) => child.stdout.once("data", (d) => resolve(String(d).trim()))))!;
    return { child, exited, url };
  };

  const tempState = () => mkdtempSync(join(tmpdir(), "pinboard-state-"));
  const health = (url: string) =>
    fetch(`${url}/api/health`).then(
      (res) => res.status,
      () => "refused",
    );

  it("takes the state directory from the core a killed daemon left, and keeps the URL", async () => {
    const config = { binary: BIN!, state: tempState(), port: "0" };
    // the core of the daemon before, whose plugin is gone
    const left = spawn(BIN!, ["serve", "--listen", "127.0.0.1:0", "--state", config.state], { stdio: "pipe" });
    const exited = new Promise<number | null>((resolve) => left.once("exit", resolve));
    const url = listeningUrl(await new Promise<string>((resolve) => left.stdout.once("data", (d) => resolve(String(d).trim()))));
    const core = plugin();
    try {
      expect(await core.url(config)).toBe(url);
      expect(await exited).toBe(0);
      expect(await health(url!)).toBe(200);
    } finally {
      await core.stop();
      left.kill("SIGKILL");
    }
  });

  it("leaves the core to the plugin that loaded last: the other fails with the holder, and gets it back after a stop", async () => {
    const config = { binary: BIN!, state: tempState(), port: "0" };
    const one = plugin(0);
    const two = plugin();
    try {
      const url = await one.url(config);
      await expect(checkCore(baseOf(url))).resolves.toBeUndefined();
      // pinboard and pinboard-dev enabled together, or a second daemon: the first start of the second takes the core
      expect(await two.url(config)).toBe(url);
      await vi.waitFor(() => expect(one["running"]).toBeNull());
      // the first does not take it back: its core was not left behind, another plugin runs one
      const error: Error = await one.url(config).then(
        () => new Error("the first plugin took the core back"),
        (e) => e,
      );
      expect(error.message).toContain(`${config.state} is served by the core at ${url} (pid `);
      expect(error.message).toMatch(/Another core serves the state directory/);
      expect(error.message.endsWith(` stop that core with: ${BIN} stop --state ${config.state}`)).toBe(true);
      expect(await two.url(config)).toBe(url);
      expect(await health(url)).toBe(200);
      // the switch between pinboard and pinboard-dev: one plugin stops its core, the other starts one
      await two.stop();
      expect(await one.url(config)).toBe(url);
    } finally {
      await one.stop();
      await two.stop();
    }
  });

  it("stops a Binary that is a script without exec, and takes the core the script left at the next start", async () => {
    const wrapper = join(mkdtempSync(join(tmpdir(), "pinboard-core-")), "pinboard");
    writeFileSync(wrapper, `#!/bin/sh\n"${BIN}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const config = { binary: wrapper, state: tempState(), port: "0" };
    const core = plugin();
    try {
      const url = await core.url(config);
      const before = Date.now();
      await core.stop();
      expect(Date.now() - before).toBeLessThan(2000);
      // the signal ended the script alone
      expect(await health(url)).toBe(200);
      expect(await core.url(config)).toBe(url);
    } finally {
      await core.stop();
      await exitCoreOf(config.state);
    }
  });

  it("leaves a core started by hand on the directory of a changed State setting, and names a stop command that works there", async () => {
    // the default path of macOS has a space
    const state = join(tempState(), "Application Support", "pinboard");
    const hand = await byHand(state);
    const core = plugin(0);
    try {
      const own = await core.url({ binary: BIN!, state: tempState(), port: "0" });
      // the State setting changes: the own core stops, and the one on the new directory is not its leftover
      const error: Error = await core.url({ binary: BIN!, state, port: "0" }).then(
        () => new Error("the plugin took the core started by hand"),
        (e) => e,
      );
      expect(error.message).toContain(`is served by the core at ${hand.url} (pid `);
      expect(await health(own)).toBe("refused");
      expect(await health(hand.url)).toBe(200);
      expect(hand.child.exitCode).toBeNull();

      const command = error.message.slice(error.message.indexOf("stop that core with: ") + "stop that core with: ".length);
      expect(command).toBe(`${BIN} stop --state '${state}'`);
      execFileSync("sh", ["-c", command], { stdio: "pipe" });
      expect(await hand.exited).toBe(0);
      expect(await core.url({ binary: BIN!, state, port: "0" })).toBe(hand.url);
    } finally {
      await core.stop();
      hand.child.kill("SIGKILL");
    }
  });

  it("takes the core that a Binary script put in the background before it ended", async () => {
    const wrapper = join(mkdtempSync(join(tmpdir(), "pinboard-core-")), "pinboard");
    writeFileSync(wrapper, `#!/bin/sh\n"${BIN}" "$@" &\n`);
    chmodSync(wrapper, 0o755);
    const config = { binary: wrapper, state: tempState(), port: "0" };
    const pid = () => (JSON.parse(readFileSync(join(config.state, "core.json"), "utf8")) as { pid: number }).pid;
    const core = plugin();
    try {
      const url = await core.url(config);
      const first = pid();
      await vi.waitFor(() => expect(core["running"]!.child.exitCode).toBe(0));
      await core.stop();
      expect(await health(url)).toBe(200);
      // a start that took nothing over would fail on the lock
      expect(await core.url(config)).toBe(url);
      expect(pid()).not.toBe(first);
    } finally {
      await core.stop();
      await exitCoreOf(config.state);
    }
  });

  it("keeps the failure of a start on a taken port, so the next agent launch waits for no second start", { timeout: 30_000 }, async () => {
    const holder = await byHand(tempState());
    const core = plugin();
    const config = { binary: BIN!, state: tempState(), port: new URL(holder.url).port };
    const failure = () => core.url(config).then(() => new Error("started"), (e: Error) => e);
    try {
      const first = await failure();
      expect(first.message).toMatch(/address already in use.*Another program holds the port/);
      const before = Date.now();
      expect(await failure()).toBe(first);
      expect(Date.now() - before).toBeLessThan(500);
      expect(await health(holder.url)).toBe(200);
    } finally {
      await core.stop();
      holder.child.kill("SIGTERM");
      await holder.exited;
    }
  });
});
