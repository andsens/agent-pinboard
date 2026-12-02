// npm run build: static files in dist/ for the core to embed.
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

export const options = {
  entryPoints: [
    { in: "src/main.ts", out: "app" },
    { in: "src/pin-view.ts", out: "pin" },
  ],
  bundle: true,
  format: "esm",
  target: "es2022",
  outdir: "dist",
  sourcemap: true,
  logLevel: "info",
};

if (import.meta.url === `file://${process.argv[1]}`) {
  rmSync("dist", { recursive: true, force: true });
  mkdirSync("dist");
  cpSync("static", "dist", { recursive: true });
  await build({ ...options, minify: true });
}
