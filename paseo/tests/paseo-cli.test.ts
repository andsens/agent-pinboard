import { homedir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { Backoff, findPaseoCli } from "../server/paseo-cli";

// Joined by the platform, as the plugin joins what it looks for
const APP = join(sep, "nix", "store", "x-paseo-desktop-0.18.0", "share", "paseo-desktop");
const SCRIPT = join(APP, "packages", "server", "dist", "server", "server", "plugins", "plugin-process.js");
const CLI = join(APP, "packages", "cli", "bin", "paseo");

describe("findPaseoCli", () => {
  const found = (...paths: string[]) => (path: string) => paths.includes(path);

  it("takes the setting first", () => {
    expect(
      findPaseoCli({ setting: " /my/paseo ", fallback: "paseo", env: "/env/paseo", script: SCRIPT, executable: found("/env/paseo") }),
    ).toBe("/my/paseo");
    expect(findPaseoCli({ setting: "~/bin/paseo", fallback: "paseo", env: undefined, script: undefined, executable: found() })).toBe(
      join(homedir(), "bin", "paseo"),
    );
  });
  it("then PASEO_CLI, when it exists", () => {
    const sources = { setting: "", fallback: "paseo", env: "/env/paseo", script: SCRIPT };
    expect(findPaseoCli({ ...sources, executable: found("/env/paseo", CLI) })).toBe("/env/paseo");
    expect(findPaseoCli({ ...sources, executable: found(CLI) })).toBe(CLI);
  });
  it("then the CLI in the app tree the plugin process runs from", () => {
    expect(
      findPaseoCli({ setting: "", fallback: "paseo", env: undefined, script: SCRIPT, executable: found(CLI) }),
    ).toBe(CLI);
  });
  it("else the fallback", () => {
    expect(findPaseoCli({ setting: "", fallback: "paseo", env: undefined, script: SCRIPT, executable: found() })).toBe("paseo");
    expect(findPaseoCli({ setting: "", fallback: "/nix/paseo", env: "", script: undefined, executable: found() })).toBe("/nix/paseo");
  });
});

describe("Backoff", () => {
  it("doubles up to the cap and resets on success", () => {
    let now = 0;
    const b = new Backoff(5, 20, () => now);
    expect(b.wait()).toBe(0);
    expect([b.fail(), b.fail(), b.fail(), b.fail()]).toEqual([5, 10, 20, 20]);
    expect(b.wait()).toBe(20);
    now = 15;
    expect(b.wait()).toBe(5);
    b.succeed();
    expect(b.wait()).toBe(0);
    expect(b.fail()).toBe(5);
  });
});
