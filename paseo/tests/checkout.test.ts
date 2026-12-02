import { describe, expect, it } from "vitest";
import { coreFile, findBundle, findCheckout, paseoHome } from "../server/checkout";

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

  it("passes over a Git install that Paseo manages, and says how to get a release", async () => {
    const read = files({
      "/h/config.json": config({ "agent-pinboard": { source: "directory", path: "/h/plugins/agent-pinboard/u1/checkout/paseo" } }),
      "/h/plugins/agent-pinboard/u1/checkout/paseo/paseo-plugin.json": MANIFEST,
      "/h/plugins/agent-pinboard/u1/checkout/go.mod": MOD,
    });
    await expect(findCheckout("/h", read)).rejects.toThrow(/no agent-pinboard checkout.*--ref release-<version>/);
  });

  it("resolves the Paseo home like Paseo", () => {
    expect(paseoHome({ PASEO_HOME: "/srv/paseo" })).toBe("/srv/paseo");
    expect(paseoHome({})).toMatch(/\/\.paseo$/);
  });
});

describe("coreFile", () => {
  it("names the core of a platform as the release bundles it", () => {
    expect(coreFile("linux", "x64")).toBe("cores/linux-amd64/agent-pinboard");
    expect(coreFile("darwin", "arm64")).toBe("cores/darwin-arm64/agent-pinboard");
    expect(coreFile("win32", "arm64")).toMatch(/^cores[\\/]windows-arm64[\\/]agent-pinboard\.exe$/);
    expect(coreFile("freebsd", "x64")).toBeNull();
    expect(coreFile("linux", "ia32")).toBeNull();
  });
});

describe("findBundle", () => {
  const CORE = "cores/linux-amd64/agent-pinboard";
  const plugins = {
    "/h/config.json": config({
      "agent-pinboard": { source: "directory", path: "/h/plugins/agent-pinboard/u1/checkout/paseo", enabled: true },
      "agent-pinboard-dev": { source: "directory", path: "/src/pb/paseo", enabled: true },
      old: { source: "directory", path: "/old/paseo", enabled: false },
    }),
    "/h/plugins/agent-pinboard/u1/checkout/paseo/paseo-plugin.json": MANIFEST,
    "/src/pb/paseo/paseo-plugin.json": MANIFEST,
    "/old/paseo/paseo-plugin.json": MANIFEST,
  };

  it("finds the core for the platform in the folder of the installed plugin", async () => {
    const isFile = (path: string) => path === `/h/plugins/agent-pinboard/u1/checkout/paseo/${CORE}` || path === `/old/paseo/${CORE}`;
    expect(await findBundle(CORE, "/h", files(plugins), isFile)).toEqual({
      binary: `/h/plugins/agent-pinboard/u1/checkout/paseo/${CORE}`,
      web: "/h/plugins/agent-pinboard/u1/checkout/paseo/web",
    });
  });

  it("is null without a core for the platform, and throws for several", async () => {
    expect(await findBundle(CORE, "/h", files(plugins), () => false)).toBeNull();
    expect(await findBundle(null, "/h", files(plugins), () => true)).toBeNull();
    await expect(findBundle(CORE, "/h", files(plugins), (path) => !path.startsWith("/old/"))).rejects.toThrow(
      /several agent-pinboard plugins with a core are installed .*; set Binary/,
    );
  });
});
