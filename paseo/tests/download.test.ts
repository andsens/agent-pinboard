import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assetName, cacheHome, checksumOf, downloadCore, goPlatform, releasesUrl, untar } from "../server/download";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** A release asset as scripts/bundle-plugins.sh makes it, of a fake core. */
function fakeAsset(dir: string, platform: string): Buffer {
  const root = join(dir, platform);
  const exe = platform.startsWith("windows-") ? "agent-pinboard.exe" : "agent-pinboard";
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "share", "agent-pinboard", "web"), { recursive: true });
  writeFileSync(join(root, "bin", exe), "#!/bin/sh\necho listening http://127.0.0.1:1\n", { mode: 0o644 });
  writeFileSync(join(root, "share", "agent-pinboard", "web", "index.html"), "<p>view</p>");
  const out = join(dir, assetName(platform));
  execFileSync("tar", ["--format=ustar", "-czf", out, "-C", root, "bin", "share"]);
  return readFileSync(out);
}

describe("download", () => {
  let server: Server;
  let base: string;
  let work: string;
  let cache: string;
  const assets = new Map<string, Buffer>();
  const requests: string[] = [];

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "pinboard-download-"));
    const asset = fakeAsset(work, "linux-amd64");
    assets.set("/v1.2.3/agent-pinboard-linux-amd64.tar.gz", asset);
    assets.set("/v1.2.3/SHA256SUMS", Buffer.from(`${sha256(asset)}  agent-pinboard-linux-amd64.tar.gz\n${"0".repeat(64)}  agent-pinboard-darwin-arm64.tar.gz\n`));
    assets.set("/v1.2.3/agent-pinboard-darwin-arm64.tar.gz", Buffer.from("tampered"));
    server = createServer((req, res) => {
      requests.push(req.url ?? "");
      const body = assets.get(req.url ?? "");
      res.writeHead(body ? 200 : 404).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(work, { recursive: true, force: true });
  });
  beforeEach(() => {
    cache = mkdtempSync(join(work, "cache-"));
    requests.length = 0;
  });

  it("downloads, checks and unpacks the core of a release once, then takes it from the cache", async () => {
    const options = { version: "v1.2.3", goPlatform: "linux-amd64", base: releasesUrl({ AGENT_PINBOARD_RELEASES_URL: base }), cache };
    const core = await downloadCore(options);
    const dir = join(cache, "agent-pinboard", "cores", "v1.2.3", "linux-amd64");
    expect(core).toEqual({ binary: join(dir, "bin", "agent-pinboard"), web: join(dir, "share", "agent-pinboard", "web") });
    expect(statSync(core.binary).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(core.web, "index.html"), "utf8")).toBe("<p>view</p>");
    expect(execFileSync(core.binary, { encoding: "utf8" })).toBe("listening http://127.0.0.1:1\n");
    expect(requests).toEqual(["/v1.2.3/SHA256SUMS", "/v1.2.3/agent-pinboard-linux-amd64.tar.gz"]);
    expect(await downloadCore(options)).toEqual(core);
    expect(requests).toHaveLength(2);
  });

  it("refuses an asset whose sum differs, and leaves nothing in the cache", async () => {
    await expect(downloadCore({ version: "v1.2.3", goPlatform: "darwin-arm64", base: base.slice(0, -1), cache })).rejects.toThrow(
      /agent-pinboard-darwin-arm64\.tar\.gz of v1\.2\.3 has the SHA-256 [0-9a-f]{64}; SHA256SUMS says 0{64}/,
    );
    expect(execFileSync("find", [cache, "-mindepth", "4"], { encoding: "utf8" })).toBe("");
  });

  it("says which download failed", async () => {
    await expect(downloadCore({ version: "v9.9.9", goPlatform: "linux-amd64", base: base.slice(0, -1), cache })).rejects.toThrow(
      /downloading http:\/\/127\.0\.0\.1:\d+\/v9\.9\.9\/SHA256SUMS: 404/,
    );
    await expect(downloadCore({ version: "v1.2.3", goPlatform: "windows-arm64", base: base.slice(0, -1), cache })).rejects.toThrow(
      /SHA256SUMS lists no agent-pinboard-windows-arm64\.tar\.gz/,
    );
  });
});

describe("untar", () => {
  const header = (name: string, size: number, type = "0") => {
    const block = Buffer.alloc(512);
    block.write(name, 0);
    block.write("0000644\0", 100);
    block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    block.write(type, 156);
    return block;
  };

  it("refuses an entry outside its folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pinboard-untar-"));
    try {
      const archive = Buffer.concat([header("../evil", 0), Buffer.alloc(1024)]);
      await expect(untar(archive, join(dir, "out"))).rejects.toThrow(/outside its folder/);
      await expect(untar(Buffer.concat([header("/etc/evil", 0), Buffer.alloc(1024)]), join(dir, "out"))).rejects.toThrow(/outside/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads long names from the prefix field", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pinboard-untar-"));
    try {
      const block = header("file.txt", 2);
      block.write("a/".repeat(60).slice(0, -1), 345);
      await untar(Buffer.concat([block, Buffer.from("hi"), Buffer.alloc(510 + 1024)]), dir);
      expect(readFileSync(join(dir, "a/".repeat(60), "file.txt"), "utf8")).toBe("hi");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("platform and cache", () => {
  it("names platforms as Go does", () => {
    expect(goPlatform("linux", "x64")).toBe("linux-amd64");
    expect(goPlatform("win32", "arm64")).toBe("windows-arm64");
    expect(goPlatform("freebsd", "x64")).toBeNull();
    expect(goPlatform("linux", "ia32")).toBeNull();
  });
  it("finds the cache directory", () => {
    expect(cacheHome({ XDG_CACHE_HOME: "/x/cache" }, "linux")).toBe("/x/cache");
    expect(cacheHome({}, "linux")).toMatch(/\/\.cache$/);
    expect(cacheHome({}, "darwin")).toMatch(/\/Library\/Caches$/);
    expect(cacheHome({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "win32")).toBe("C:\\Users\\a\\AppData\\Local");
  });
  it("defaults to the GitHub releases", () => {
    expect(releasesUrl({})).toBe("https://github.com/andsens/pinboard/releases/download");
  });
  it("reads SHA256SUMS", () => {
    expect(checksumOf(`${"a".repeat(64)} *x.tar.gz\n`, "x.tar.gz")).toBe("a".repeat(64));
  });
});
