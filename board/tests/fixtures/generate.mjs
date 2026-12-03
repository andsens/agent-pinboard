// Writes the fixtures of tests/go-compat.test.ts with a Go core: the answers it gives to the calls of
// scenario.json (go/run.json), the state directory it leaves (go/state), and its tools and instructions
// (go/tools.json, go/instructions.txt). Run it while the Go core is still in the repository, from the repository
// root:
//
//   go build -o "$TMP/pinboard" . && PINBOARD_BIN="$TMP/pinboard" node board/tests/fixtures/generate.mjs
//
// The core runs on a state directory of its own in the temporary directory and on a free port.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bin = process.env.PINBOARD_BIN;
if (!bin) throw new Error("PINBOARD_BIN names the Go core to run");

const state = mkdtempSync(join(tmpdir(), "pinboard-fixture-"));
const image = join(mkdtempSync(join(tmpdir(), "pinboard-image-")), "shot.png");
writeFileSync(image, Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.alloc(100)]));

const core = spawn(bin, ["serve", "--state", state, "--listen", "127.0.0.1:0"], { stdio: ["ignore", "pipe", "inherit"] });
const url = await new Promise((resolve, reject) => {
  let out = "";
  core.stdout.on("data", (chunk) => {
    out += chunk;
    const m = /^listening (\S+)$/m.exec(out);
    if (m) resolve(m[1]);
  });
  core.on("exit", () => reject(new Error("the core exited before it listened")));
});

const vars = {};
/** Fills in what a step leaves open: `$IMG`, the boards earlier steps named, and repeated text. */
function expand(v) {
  if (typeof v === "string") return v === "$IMG" ? image : v.startsWith("$") ? (vars[v.slice(1)] ?? v) : v;
  if (Array.isArray(v)) return v.map(expand);
  if (v && typeof v === "object") {
    if (Array.isArray(v.$repeat)) return v.$repeat[0].repeat(v.$repeat[1]);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
  }
  return v;
}

/** Takes out what differs from run to run: times, the state directory and the random board IDs. */
function normal(text) {
  let out = text.split(state).join("<state>").replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, "<time>");
  for (const [name, id] of Object.entries(vars)) out = out.split(id).join(`<${name}>`);
  return out;
}

async function http(method, path, body) {
  const res = await fetch(url + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

async function rpc(agent, method, params) {
  const res = await http("POST", `/mcp?agent=${encodeURIComponent(agent)}`, { jsonrpc: "2.0", id: 1, method, params });
  return JSON.parse(res.body).result;
}

const steps = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const run = [];
let flushed = [];
try {
  for (const step of steps) {
    const board = expand(step.board);
    const pins = `/api/boards/${board}/pins/${step.pin}`;
    let got;
    switch (step.op) {
      case "tool": {
        const result = await rpc(step.agent, "tools/call", { name: step.name, arguments: expand(step.args) });
        if (step.as) vars[step.as] = result.structuredContent.board;
        got = { isError: result.isError, text: result.content[0].text };
        break;
      }
      case "draft":
        got = await http("PUT", `${pins}/draft`, expand(step.body));
        break;
      case "deleteDraft":
        got = await http("DELETE", `${pins}/draft`);
        break;
      case "answer":
        got = await http("PUT", `${pins}/answer`, expand(step.body));
        break;
      case "deleteAnswer":
        got = await http("DELETE", `${pins}/answer`);
        break;
      case "seen":
        got = await http("POST", `${pins}/seen`);
        break;
      case "flush":
        got = await http("POST", `/api/boards/${board}/flush`);
        flushed = JSON.parse(got.body).answers;
        break;
      case "unflush":
        got = await http("POST", `/api/boards/${board}/unflush`, { answers: flushed });
        break;
      case "owner":
        got = await http("PUT", `/api/boards/${board}/owner`, step.body);
        break;
      case "name":
        got = await http("PUT", `/api/boards/${board}/name`, step.body);
        break;
      case "get":
        got = await http("GET", `/api/boards/${board}`);
        break;
      case "list":
        got = await http("GET", "/api/boards");
        break;
      default:
        throw new Error(`unknown op ${step.op}`);
    }
    if ("text" in got) got.text = normal(got.text);
    else got.body = normal(got.body);
    run.push(got);
  }
  const instructions = (await rpc("a", "initialize", {})).instructions;
  const tools = (await rpc("a", "tools/list", {})).tools;
  const out = join(here, "go");
  rmSync(out, { recursive: true, force: true });
  cpSync(join(state, "boards"), join(out, "state", "boards"), { recursive: true });
  cpSync(join(state, "answers"), join(out, "state", "answers"), { recursive: true });
  writeFileSync(join(out, "run.json"), JSON.stringify({ boards: vars, steps: run }, null, 1) + "\n");
  writeFileSync(join(out, "tools.json"), JSON.stringify(tools, null, 1) + "\n");
  writeFileSync(join(out, "instructions.txt"), instructions);
  console.log(`${run.length} steps, boards ${JSON.stringify(vars)}`);
} finally {
  core.kill();
  rmSync(state, { recursive: true, force: true });
  rmSync(dirname(image), { recursive: true, force: true });
}
