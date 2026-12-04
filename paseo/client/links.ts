import type { Link } from "../shared/board/types";

export type LinkAction = { kind: "agent"; agentId: string } | { kind: "external"; url: string } | { kind: "copy"; text: string };

const HTTP = /^https?:\/\//i;

/** The plugin SDK can't open a file of the host, so file paths are copied. */
export function linkAction(link: Link, isAgent: (id: string) => boolean): LinkAction {
  const target = link.target.trim();
  if ((link.kind === "transcript" || link.kind === "message") && isAgent(target)) return { kind: "agent", agentId: target };
  if (link.kind === "commit") {
    const m = /^([\w.-]+)\/([\w.-]+)@([0-9a-f]{4,40})$/i.exec(target);
    if (m) return { kind: "external", url: `https://github.com/${m[1]}/${m[2]}/commit/${m[3]}` };
  }
  if ((link.kind === "url" || link.kind === "issue" || link.kind === "commit") && HTTP.test(target)) {
    return { kind: "external", url: target };
  }
  return { kind: "copy", text: target };
}
