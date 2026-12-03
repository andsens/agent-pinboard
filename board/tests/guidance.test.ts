// The guidance tests of the Go core (internal/server/server_test.go, in the git history up to v0.3.0). Each test
// carries the name of the Go test it ports.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { Link } from "../src/index";
import {
  callTool,
  description,
  DESCRIPTION_MAX,
  instructions,
  INSTRUCTIONS_MAX,
  KINDS,
  TOOL_NAMES,
  toolDefinitions,
} from "../src/index";
import { goFixture, goRaw, REWORDED } from "./go-fixtures";
import { open } from "./helpers";

const chars = (s: string): number => Array.from(s).length;
const here = path.dirname(fileURLToPath(import.meta.url));

// The instructions name no address: agents point at a pin by its ID, and the host shows the board
test("TestInstructionsNameNoAddress", () => {
  for (const gone of ["http://", "?board=", "pin_html", "browser"]) expect(instructions()).not.toContain(gone);
  for (const want of ["by its ID", "Links and attachments point at your output, artifacts and files"]) {
    expect(instructions()).toContain(want);
  }
});

test("TestGuidanceLengths", () => {
  expect(chars(instructions())).toBeLessThan(INSTRUCTIONS_MAX);
  for (const name of TOOL_NAMES) {
    const d = description(name);
    expect(d, name).not.toBe("");
    expect(chars(d), name).toBeLessThan(DESCRIPTION_MAX);
  }
  expect(instructions()).toContain("the next ask goes on the board too");
  // what the instructions promise of the tools holds: an example in each tool they speak of
  expect(instructions()).not.toContain("Each pin_* tool");
  for (const kind of KINDS) expect(description(`pin_${kind}`), kind).toContain("\nExample");
  expect(instructions()).toContain("go pinboard");
  // The opening states the rule, so an agent with no other context puts its asks on the board.
  const opening = instructions().slice(0, 800);
  for (const want of [
    "Every ask of the user goes on this pinboard, never only in chat",
    "decisions, approvals, offers to do more",
    "tasks only they can do",
    "relayed from workers, critical incidents",
    "don't repeat the question or its options",
    "ends with pins instead",
    "status pin",
    "Chat keeps explanations and results",
    "pin_task with the command in its command field",
    "stays in view and has a copy button",
  ]) {
    expect(opening).toContain(want);
  }
  // The instructions claim no rank over the notes and memory of the user, and chat may show code.
  for (const banned of ["older note", "memory", "code block"]) expect(instructions()).not.toContain(banned);
});

// The example of each tool is a call the tool takes, with links in the form the schema asks for, and no guidance
// text carries a home path or the tracker and setup of one user.
test("TestExamplesFitTheSchema", async () => {
  const { s } = await open();
  const commit = /^[\w.-]+\/[\w.-]+@[0-9a-f]{7,40}$/;
  for (const name of TOOL_NAMES) {
    const d = description(name);
    for (const gone of ["~/", "nixos", "sandbox.nix", "beads", "br ID"]) expect(d, name).not.toContain(gone);
    const i = d.lastIndexOf("\n{");
    if (i < 0) continue;
    const args = JSON.parse(d.slice(i + 1)) as { links?: Link[] };
    for (const l of args.links ?? []) {
      if (l.kind === "commit") expect(l.target, name).toMatch(commit);
    }
    // the tool takes its own example
    expect(await callTool(s, name, "examples", args), name).toMatchObject({ isError: false });
  }
  // a large answer in the answers message is a line followed by its Option lines and the revision note
  for (const text of [instructions(), description("board_take")]) expect(text).not.toContain("one line with");
  expect(description("board_take")).toContain("A dismiss is");
});

// The Claude Code plugin carries the instructions as a skill too, for sessions where a guard plugin keeps them out
// of the system prompt; a change to the instructions goes into the skill too.
test("TestSkillCarriesInstructions", () => {
  const skill = path.join(here, "..", "..", "claude-code", "skills", "pinboard", "SKILL.md");
  expect(fs.readFileSync(skill, "utf8")).toContain(instructions("mcp__pinboard__"));
});

// Not in the Go tests: the texts and schemas are those the Go core served, but for the rewordings of
// go-fixtures.ts, and the prefix reaches every tool name.
test("the tools and instructions are those of the Go core, reworded where they named it", () => {
  expect(instructions()).toBe(goFixture("instructions.txt"));
  expect(toolDefinitions()).toEqual(JSON.parse(goFixture("tools.json")));
});

test("every rewording replaces a text the Go core gave", () => {
  const raw = ["instructions.txt", "tools.json", "run.json"].map(goRaw).join("\n");
  for (const [then, now] of REWORDED) {
    expect(raw, then).toContain(then);
    expect(raw, now).not.toContain(now);
  }
  // no text for agents names the core any more
  const texts = [instructions(), JSON.stringify(toolDefinitions())];
  for (const text of texts) expect(text).not.toMatch(/\bthe core\b|\bthis server\b/);
});

test("a prefix names every tool the texts mention", () => {
  const prefix = "mcp__pinboard__";
  const bare = new RegExp(`(?<!${prefix})\\b(${TOOL_NAMES.join("|")})\\b`);
  const texts = [instructions(prefix), ...toolDefinitions(prefix).map((t) => t.description)];
  for (const text of texts) {
    expect(text).not.toMatch(bare);
    // Claude Code cuts at 4,096 characters
    expect(chars(text)).toBeLessThan(4096);
  }
  expect(instructions(prefix)).toContain("goes in a mcp__pinboard__pin_task with the command");
  expect(instructions(prefix).split(prefix).join("")).toBe(instructions());
  // the definitions keep the bare names, for the host to register its own way
  expect(toolDefinitions(prefix).map((t) => t.name)).toEqual([...TOOL_NAMES]);
});
