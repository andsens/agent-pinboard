// The library against the Go core: fixtures/scenario.json is a list of calls, fixtures/go holds what a Go core
// answered to each and the state directory it left, frozen since the Go core left the repository (go-fixtures.ts).
// The library gives the same answers, with the same keys in the same order, and leaves the same files, byte for
// byte, once the times, the random board IDs and the place of the state directory are taken out, and the texts
// the library reworded since are put in.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { AnswerOut, BoardSummary, ReplyInput } from "../src/index";
import { BoardError, callTool, decodeBoard, encodeBoard, goJSON, Store } from "../src/index";
import { goDir, goFixture } from "./go-fixtures";
import { open, pngFile, tempDir } from "./helpers";
import { nodeStorage } from "../node/storage";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const goState = path.join(goDir, "state");

interface Step {
  op: string;
  agent?: string;
  name?: string;
  args?: unknown;
  as?: string;
  board?: string;
  pin?: string;
  body?: Record<string, unknown>;
  /** The error text is one of the Go JSON decoder, which the library words its own way. */
  loose?: boolean;
}

type Got = { isError: boolean; text: string } | { status: number; body: string };

const steps = JSON.parse(fs.readFileSync(path.join(fixtures, "scenario.json"), "utf8")) as Step[];
const go = JSON.parse(goFixture("run.json")) as {
  boards: Record<string, string>;
  steps: Got[];
};

const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g;

/** Every file under a directory, by its path from there. */
function files(dir: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p);
    }
  };
  walk(dir);
  return out;
}

test("a board file of the Go core loads and is written back byte for byte", () => {
  const boards = fs.readdirSync(path.join(goState, "boards")).filter((f) => f.endsWith(".json"));
  expect(boards.length).toBeGreaterThan(1);
  for (const f of boards) {
    const text = fs.readFileSync(path.join(goState, "boards", f), "utf8");
    expect(encodeBoard(decodeBoard(text)), f).toBe(text);
  }
});

test("the calls of the scenario give the answers of the Go core and leave its files", async () => {
  const { s, dir } = await open();
  const image = pngFile().file;
  const vars: Record<string, string> = {};
  const expand = (v: unknown): unknown => {
    if (typeof v === "string") return v === "$IMG" ? image : v.startsWith("$") ? (vars[v.slice(1)] ?? v) : v;
    if (Array.isArray(v)) return v.map(expand);
    if (v && typeof v === "object") {
      const repeat = (v as { $repeat?: [string, number] }).$repeat;
      if (repeat) return repeat[0].repeat(repeat[1]);
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
    }
    return v;
  };
  const normal = (text: string): string => {
    let out = text.split(dir).join("<state>");
    if (path.sep === "\\") {
      // the Go core ran with "/": a path under the state directory, escaped in JSON, gets those separators
      out = out
        .split(JSON.stringify(dir).slice(1, -1))
        .join("<state>")
        .replace(/<state>((?:\\\\[^"\\\s]+)+)/g, (_, rest: string) => "<state>" + rest.split("\\\\").join("/"));
    }
    out = out.replace(TIME, "<time>");
    for (const [name, id] of Object.entries(vars)) out = out.split(id).join(`<${name}>`);
    return out;
  };
  /** What the HTTP API of the Go core answered for a call of the user side: the status and the body. */
  const http = async (call: () => Promise<unknown>): Promise<Got> => {
    try {
      const result = await call();
      return result === undefined ? { status: 204, body: "" } : { status: 200, body: goJSON(result) + "\n" };
    } catch (e) {
      if (!(e instanceof BoardError)) throw e;
      return { status: e.status, body: goJSON({ error: e.message }) + "\n" };
    }
  };
  // the list of the Go core is ordered by time and then by the random IDs
  const byName = (body: string): unknown => {
    const list = JSON.parse(body) as { boards: BoardSummary[] };
    return list.boards.sort((a, b) => (a.id < b.id ? -1 : 1));
  };

  let flushed: AnswerOut[] = [];
  for (const [i, step] of steps.entries()) {
    const board = expand(step.board) as string;
    const pin = step.pin ?? "";
    const body = expand(step.body) as ReplyInput;
    let got: Got;
    switch (step.op) {
      case "tool": {
        const { result, isError } = await callTool(s, step.name ?? "", step.agent ?? "", expand(step.args));
        if (step.as) vars[step.as] = (result as { board: string }).board;
        got = { isError, text: goJSON(result) };
        break;
      }
      case "draft":
        got = await http(() => s.putDraft(board, pin, body));
        break;
      case "deleteDraft":
        got = await http(() => s.deleteDraft(board, pin));
        break;
      case "answer":
        got = await http(() => s.putAnswer(board, pin, body));
        break;
      case "deleteAnswer":
        got = await http(() => s.deleteAnswer(board, pin));
        break;
      case "seen":
        got = await http(() => s.seen(board, pin));
        break;
      case "flush":
        got = await http(async () => {
          const { text, answers } = await s.flush(board);
          flushed = answers;
          return { answers, text };
        });
        break;
      case "unflush":
        got = await http(async () => ({ restored: await s.unflush(board, flushed) }));
        break;
      case "owner":
        got = await http(() => s.setOwner(board, (step.body?.agent ?? null) as string | null));
        break;
      case "name":
        got = await http(() => s.setName(board, (step.body?.name ?? null) as string | null));
        break;
      case "get":
        got = await http(() => s.get(board));
        break;
      case "list":
        got = await http(async () => ({ boards: await s.list() }));
        break;
      default:
        throw new Error(`unknown op ${step.op}`);
    }
    if ("text" in got) got.text = normal(got.text);
    else got.body = normal(got.body);
    const want = go.steps[i] as Got;
    const label = `step ${i}: ${JSON.stringify(step).slice(0, 160)}`;
    if (step.loose) {
      expect("isError" in got && got.isError, label).toBe("isError" in want && want.isError);
    } else if (step.op === "list" && "body" in got && "body" in want) {
      expect(byName(got.body), label).toEqual(byName(want.body));
    } else {
      expect(got, label).toEqual(want);
    }
  }

  // the state directory: the same files with the same content
  const names = (name: string, boards: Record<string, string>): string => {
    let out = name;
    for (const [v, id] of Object.entries(boards)) out = out.split(id).join(`<${v}>`);
    return out;
  };
  const text = (data: Buffer, boards: Record<string, string>): string =>
    names(data.toString("latin1"), boards).replace(TIME, "<time>");
  // the markers under owners/ are no part of the state the Go core kept
  const mine = Object.entries(files(dir))
    .filter(([f]) => !f.startsWith("owners" + path.sep))
    // an image has the revision of its pin in its name, which the Go core left out
    .map(([f, data]): [string, Buffer] => [f.replace(/^(boards.*\.\d+)\.r\d+$/, "$1"), data])
    .map(([f, data]) => [names(f, vars), text(data, vars)]);
  const theirs = Object.entries(files(goState)).map(([f, data]) => [names(f, go.boards), text(data, go.boards)]);
  expect(Object.fromEntries(mine)).toEqual(Object.fromEntries(theirs));
});

test("a store carries on with a state directory of the Go core", async () => {
  const dir = tempDir();
  fs.cpSync(goState, dir, { recursive: true });
  const before = files(dir);
  const s = await Store.open(nodeStorage, dir);
  // opening changes nothing
  expect(files(dir)).toEqual(before);
  const A = go.boards.A as string;
  const list = await s.list();
  expect(list.map((b) => b.id).sort()).toEqual([A, go.boards.C].sort());
  expect(await s.ownedBy("d")).toBe(A);
  const read = await s.read("d");
  expect(read.queued).toBeGreaterThan(0);
  // the queue the Go core left goes out, and what its latest flush took can still be put back
  const flushedBefore = decodeBoard(before[path.join("boards", A + ".json")]?.toString("utf8") ?? "").flushed ?? [];
  expect(flushedBefore.length).toBeGreaterThan(0);
  const back = flushedBefore.map((p) => ({ pin: p.id, revision: p.answer?.revision ?? 0 }));
  expect(await s.unflush(A, back)).toBe(back.length);
  const { answers, text } = await s.flush(A);
  expect(answers.length).toBe((read.queued ?? 0) + back.length);
  expect(text.startsWith(`Pinboard answers (${answers.length}), board ${A}:`)).toBe(true);
  // the next pin takes the next number
  const lastPin = decodeBoard(before[path.join("boards", A + ".json")]?.toString("utf8") ?? "").lastPin;
  expect((await s.addPin("d", "status", { summary: "Carried over" })).pin).toBe(`p${lastPin + 1}`);
});
