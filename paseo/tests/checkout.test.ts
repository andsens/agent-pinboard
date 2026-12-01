import { describe, expect, it } from "vitest";
import { findCheckout, paseoHome } from "../server/checkout";

/** A file reader over a map of paths. */
const files = (map: Record<string, string>) => async (path: string) => {
  if (!(path in map)) throw new Error(`ENOENT ${path}`);
  return map[path]!;
};
const config = (plugins: Record<string, unknown>) => JSON.stringify({ plugins });
const MOD = "module github.com/andsens/agent-pinboard\n\ngo 1.26\n";
const MANIFEST = JSON.stringify({ id: "agent-pinboard" });

describe("findCheckout", () => {
  it("finds the checkout among the directory plugins, past the packaged copy", async () => {
    const read = files({
      "/h/config.json": config({
        "agent-pinboard": { source: "directory", path: "/nix/store/x-agent-pinboard-paseo-plugin", enabled: false },
        "agent-pinboard-dev": { source: "directory", path: "/src/pb/paseo", enabled: true },
        "beads-graph-dev": { source: "directory", path: "/src/bg/paseo", enabled: true },
      }),
      "/nix/store/x-agent-pinboard-paseo-plugin/paseo-plugin.json": MANIFEST,
      "/src/pb/paseo/paseo-plugin.json": MANIFEST,
      "/src/pb/go.mod": MOD,
      "/src/bg/paseo/paseo-plugin.json": JSON.stringify({ id: "beads-graph" }),
    });
    expect(await findCheckout("/h", read)).toBe("/src/pb");
  });

  it("says so when there is none, or more than one enabled", async () => {
    await expect(findCheckout("/h", files({ "/h/config.json": config({}) }))).rejects.toThrow(/no agent-pinboard checkout/);
    const read = files({
      "/h/config.json": config({
        a: { source: "directory", path: "/a/paseo" },
        b: { source: "directory", path: "/b/paseo" },
        c: { source: "directory", path: "/c/paseo", enabled: false },
      }),
      "/a/paseo/paseo-plugin.json": MANIFEST,
      "/a/go.mod": MOD,
      "/b/paseo/paseo-plugin.json": MANIFEST,
      "/b/go.mod": MOD,
      "/c/paseo/paseo-plugin.json": MANIFEST,
      "/c/go.mod": MOD,
    });
    await expect(findCheckout("/h", read)).rejects.toThrow(/several agent-pinboard checkouts are installed \(\/a, \/b\)/);
  });

  it("resolves the Paseo home like Paseo", () => {
    expect(paseoHome({ PASEO_HOME: "/srv/paseo" })).toBe("/srv/paseo");
    expect(paseoHome({})).toMatch(/\/\.paseo$/);
  });
});
