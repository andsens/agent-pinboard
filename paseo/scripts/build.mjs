// Bundles both entries the way Paseo compiles them, to dist/ (not shipped), and fails on an import Paseo refuses:
// client code may import only the host modules and client/ and shared/; server code only the host modules, node:
// modules, and server/ and shared/. Paseo itself compiles the source; this is a check.
import { build } from "esbuild";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const runtimes = {
  client: {
    entry: "index.client.tsx",
    platform: "browser",
    host: ["@getpaseo/plugin", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "react", "react/jsx-runtime", "react-native", "@tanstack/react-query", "zod"],
    dirs: ["client", "shared"],
    node: false,
  },
  server: {
    entry: "index.server.ts",
    platform: "node",
    host: ["@getpaseo/plugin", "@getpaseo/plugin/server", "zod"],
    dirs: ["server", "shared"],
    node: true,
  },
};

let failed = false;
for (const [name, rt] of Object.entries(runtimes)) {
  const boundary = {
    name: "boundary",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") return;
        if (args.path.startsWith(".")) {
          const target = relative(root, resolve(args.resolveDir, args.path));
          const top = target.split("/")[0];
          if (!rt.dirs.includes(top)) return { errors: [{ text: `${name} code may not import ${target}` }] };
          return;
        }
        if (rt.host.includes(args.path)) return { path: args.path, external: true };
        if (rt.node && args.path.startsWith("node:")) return { path: args.path, external: true };
        return { errors: [{ text: `${name} code may not import ${args.path}` }] };
      });
    },
  };
  try {
    await build({
      absWorkingDir: root,
      entryPoints: [rt.entry],
      bundle: true,
      format: "esm",
      platform: rt.platform,
      jsx: "automatic",
      outfile: `dist/${name}.js`,
      logLevel: "warning",
      plugins: [boundary],
    });
    console.log(`${name}: dist/${name}.js`);
  } catch {
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
