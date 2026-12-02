import { describe, expect, it } from "vitest";
import { linkAction } from "../client/links";

describe("linkAction", () => {
  const agents = (id: string) => id === "a1";
  it("opens the agent of a message or transcript where it is an agent of this host", () => {
    expect(linkAction({ kind: "transcript", target: "a1" }, agents)).toEqual({ kind: "agent", agentId: "a1" });
    expect(linkAction({ kind: "message", target: " a1 " }, agents)).toEqual({ kind: "agent", agentId: "a1" });
  });
  it("opens commits on GitHub, and URLs outside", () => {
    expect(linkAction({ kind: "commit", target: "andsens/pinboard@bdea72a" }, agents)).toEqual({
      kind: "external",
      url: "https://github.com/andsens/pinboard/commit/bdea72a",
    });
    expect(linkAction({ kind: "url", target: "https://x.org" }, agents)).toEqual({ kind: "external", url: "https://x.org" });
    expect(linkAction({ kind: "issue", target: "https://github.com/o/r/issues/3" }, agents)).toEqual({
      kind: "external",
      url: "https://github.com/o/r/issues/3",
    });
    expect(linkAction({ kind: "commit", target: "https://git.example/c/1" }, agents)).toEqual({ kind: "external", url: "https://git.example/c/1" });
  });
  it("copies what Paseo can't open: files, issue IDs, transcript files, unknown agents, odd commits and URLs", () => {
    expect(linkAction({ kind: "file", target: "main.go:3" }, agents)).toEqual({ kind: "copy", text: "main.go:3" });
    expect(linkAction({ kind: "issue", target: "bd-12" }, agents)).toEqual({ kind: "copy", text: "bd-12" });
    expect(linkAction({ kind: "transcript", target: "/tmp/t.jsonl" }, agents)).toEqual({ kind: "copy", text: "/tmp/t.jsonl" });
    expect(linkAction({ kind: "message", target: "a9" }, agents)).toEqual({ kind: "copy", text: "a9" });
    expect(linkAction({ kind: "commit", target: "nonsense" }, agents)).toEqual({ kind: "copy", text: "nonsense" });
    expect(linkAction({ kind: "url", target: "javascript:alert(1)" }, agents)).toEqual({ kind: "copy", text: "javascript:alert(1)" });
  });
});
