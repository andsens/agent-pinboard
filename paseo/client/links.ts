import type { Link } from "../shared/board/types";

/**
 * What a press on a link of a pin does in Paseo (contract section 7): open an agent of this host, open a URL outside
 * Paseo, or copy the target where Paseo has nothing to open it with.
 */
export type LinkAction = { kind: "agent"; agentId: string } | { kind: "external"; url: string } | { kind: "copy"; text: string };

const HTTP = /^https?:\/\//i;

/**
 * How Paseo opens a link: a `message` or `transcript` target that names a known agent opens that agent; a `commit`
 * (`owner/repo@sha`) opens on GitHub; a `url`, and an `issue` or `commit` given as an http(s) URL, open outside.
 * Everything else, such as a file path, a br issue ID or a transcript file, is copied: the plugin SDK opens no file of
 * the host.
 */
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
