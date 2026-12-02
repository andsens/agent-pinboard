// npm run dev: the view, rebuilt by esbuild on change, behind a stub of the core HTTP API (docs/contracts.md
// section 7) that serves docs/fixtures/board.json and keeps every change in memory.
//
//   http://127.0.0.1:8000/                   the view without a host
//   http://127.0.0.1:8000/?board=b-7k2m9q    the fixture board
//   http://127.0.0.1:8000/dev/host.html      the view in a stub host (delivery, open-link, open-session, theme)
//
// Dev only, not part of the contract: POST /dev/update plays an agent calling pin_update ({"pin", and the fields to
// replace}), POST /dev/pin plays pin_<kind> ({"kind", "summary", and the fields of the kind}), POST /dev/reset
// reloads the fixture. A rebuild sends `event: reload` and the open view reloads.
// PORT, HOST and BOARD (another board file) override the defaults. The fixture board gets the pins of
// dev/extra-pins.json (more decisions and statuses, so the regions scroll) unless EXTRA=0.
import { context } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync, watch } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { options } from "../build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "..");
const fixture = process.env.BOARD ?? join(web, "..", "docs", "fixtures", "board.json");
const port = Number(process.env.PORT ?? 8000);
const host = process.env.HOST ?? "127.0.0.1";

const ACTIONS = {
  decision: ["answer", "rephrase", "dismiss"],
  question: ["answer", "rephrase", "dismiss"],
  critical: ["acknowledge"],
  status: ["dismiss"],
  approval: ["approve", "reject", "answer", "rephrase"],
  task: ["done", "answer", "rephrase", "dismiss"],
  html: ["answer", "rephrase", "dismiss"],
};
const CONTENT = ["summary", "detail", "links", "options", "multiple", "maxChoices", "badge", "attachments", "command", "paste", "warning", "source", "html"];

const boards = new Map();
function reset() {
  boards.clear();
  const b = JSON.parse(readFileSync(fixture, "utf8"));
  if (process.env.EXTRA !== "0" && !process.env.BOARD) {
    // Numbered after the pins of the fixture, so their IDs never clash with it.
    let n = Math.max(b.lastPin ?? 0, ...b.pins.map((p) => Number(p.id.slice(1)) || 0));
    for (const p of JSON.parse(readFileSync(join(here, "extra-pins.json"), "utf8"))) b.pins.push({ ...p, id: `p${++n}` });
    b.lastPin = n;
  }
  boards.set(b.id, b);
  // A second board, so the board list has a choice.
  boards.set("b-0dev01", {
    id: "b-0dev01",
    owner: "c0ffee00-0000-4000-8000-000000000001",
    name: "core worker",
    createdAt: "2026-12-01T19:10:00Z",
    updatedAt: "2026-12-01T19:44:00Z",
    pins: [
      { id: "p1", kind: "status", summary: "Store done; MCP tools next.", from: { agent: "c0ffee00-0000-4000-8000-000000000001" }, createdAt: "2026-12-01T19:10:00Z", updatedAt: "2026-12-01T19:44:00Z", revision: 3 },
    ],
  });
}
reset();

const listeners = new Set();
function broadcast(event, data = "") {
  for (const l of listeners) l.write(`event: ${event}\ndata:${data ? " " + data : ""}\n\n`);
}
function changed(b) {
  b.updatedAt = new Date().toISOString();
  broadcast("board", JSON.stringify({ id: b.id }));
}

let lastBundle;
const reloadOnRebuild = {
  name: "reload-on-rebuild",
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length || !result.outputFiles) return;
      const h = createHash("sha256");
      for (const f of result.outputFiles) if (!f.path.endsWith(".map")) h.update(f.contents);
      const digest = h.digest("hex");
      if (lastBundle !== undefined && digest !== lastBundle) broadcast("reload");
      lastBundle = digest;
    });
  },
};
const ctx = await context({ ...options, outdir: join(web, "static"), write: false, absWorkingDir: web, logLevel: "warning", plugins: [reloadOnRebuild] });
await ctx.watch();
const es = await ctx.serve({ servedir: join(web, "static"), host: "127.0.0.1", port: 0 });
let staticTimer;
watch(join(web, "static"), () => {
  clearTimeout(staticTimer);
  staticTimer = setTimeout(() => broadcast("reload"), 50);
});

function body(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try {
        resolve(b ? JSON.parse(b) : {});
      } catch {
        resolve(null);
      }
    });
  });
}
const json = (res, code, v) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
};
const none = (res) => res.writeHead(204).end();

/** An answer as board_read and flush give it (section 6). */
function wire(pin) {
  const a = pin.answer;
  const out = { pin: pin.id, kind: pin.kind, summary: pin.summary, action: a.action, revision: a.revision, pinRevision: pin.revision };
  const label = (id) => pin.options?.find((o) => o.id === id)?.label ?? id;
  if (a.choice) Object.assign(out, { choice: a.choice, label: label(a.choice) });
  if (a.choices?.length) Object.assign(out, { choices: a.choices, labels: a.choices.map(label) });
  for (const k of ["text", "output", "value"]) if (a[k] !== undefined) out[k] = a[k];
  if (pin.source) out.source = pin.source;
  return out;
}

function flushText(b, answers) {
  const q = (s) => String(s).split("\n").map((l) => `> ${l}`).join("\n");
  const blocks = answers.map((a) => {
    const lines = [`${a.pin} ${a.kind} "${a.summary}": ${a.action}`];
    if (a.source) lines[0] = `${a.pin} ${a.kind} "${a.summary}" (relayed from ${a.source.agent}${a.source.name ? `, ${a.source.name}` : ""}): ${a.action}`;
    if (a.label) lines.push(`Option: ${a.label}`);
    for (const l of a.labels ?? []) lines.push(`Option: ${l}`);
    if (a.text) lines.push(q(a.text));
    if (a.output) lines.push("Output:", q(a.output));
    if (a.value !== undefined) lines.push("Value:", q(JSON.stringify(a.value)));
    if (a.revision < a.pinRevision) lines.push(`(answered against revision ${a.revision}, now ${a.pinRevision})`);
    return lines.join("\n");
  });
  return `Pinboard answers (${answers.length}), board ${b.id}:\n\n${blocks.join("\n\n")}\n\nThe rest of the board: board_read.`;
}

const taken = new Map();

/** Puts flushed answers back after a failed send (section 7), with the pins they took off the board. */
function unflush(b, answers) {
  const t = taken.get(b.id);
  let restored = 0;
  for (const a of answers ?? []) {
    let pin = b.pins.find((p) => p.id === a.pin);
    const back = t?.pins.find(([, p]) => p.id === a.pin);
    if (!pin && back) {
      pin = back[1];
      b.pins.splice(Math.min(back[0], b.pins.length), 0, pin);
    }
    if (!pin || pin.answer) continue;
    if (a.action === "rephrase") delete pin.rephrase;
    pin.answer = { revision: a.revision, action: a.action, ...(a.choice ? { choice: a.choice } : {}), ...(a.choices ? { choices: a.choices } : {}), ...(a.text ? { text: a.text } : {}), ...(a.output ? { output: a.output } : {}), ...(a.value !== undefined ? { value: a.value } : {}), at: new Date().toISOString() };
    restored++;
  }
  taken.delete(b.id);
  return restored;
}

function flush(b) {
  const answered = b.pins.filter((p) => p.answer);
  if (answered.length) b.flushedAt = new Date().toISOString();
  const answers = answered.map(wire);
  for (const p of answered) {
    if (p.answer.action === "rephrase") p.rephrase = { ...(p.answer.text ? { note: p.answer.text } : {}), at: new Date().toISOString() };
    delete p.answer;
  }
  const gone = new Set(answers.filter((a) => a.action !== "rephrase").map((a) => a.pin));
  // Kept so unflush can put them back where they were.
  taken.set(b.id, { pins: b.pins.map((p, i) => [i, p]).filter(([, p]) => gone.has(p.id)) });
  b.pins = b.pins.filter((p) => !gone.has(p.id));
  return { text: answers.length ? flushText(b, answers) : "", answers };
}

/** A tiny placeholder for image attachments: the fixture has no files. */
function placeholder(name) {
  const t = String(name).replace(/[<&>"]/g, "");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="200"><rect width="100%" height="100%" fill="#8884"/><text x="50%" y="50%" text-anchor="middle" font-family="sans-serif" font-size="16">${t}</text></svg>`;
}

async function api(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean).slice(2).map(decodeURIComponent); // after api/boards
  if (parts.length === 0 && req.method === "GET") {
    const list = [...boards.values()]
      .map((b) => ({ id: b.id, owner: b.owner, name: b.name, pins: b.pins.length, queued: b.pins.filter((p) => p.answer).length, updatedAt: b.updatedAt }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return json(res, 200, { boards: list });
  }
  const b = boards.get(parts[0]);
  if (!b) return json(res, 404, { error: "no such board" });
  if (parts.length === 1) {
    if (req.method === "GET") return json(res, 200, b);
    if (req.method === "DELETE") {
      boards.delete(b.id);
      broadcast("boards");
      return none(res);
    }
  }
  if (parts[1] === "flush" && req.method === "POST") {
    const r = flush(b);
    if (r.answers.length) changed(b);
    return json(res, 200, r);
  }
  if (parts[1] === "unflush" && req.method === "POST") {
    const restored = unflush(b, (await body(req))?.answers);
    if (restored) changed(b);
    return json(res, 200, { restored });
  }
  if (parts[1] === "attachments" && req.method === "GET") {
    const a = b.pins.find((p) => p.id === parts[2])?.attachments?.[Number(parts[3])];
    if (a?.type !== "image") return json(res, 404, { error: "no such image" });
    res.writeHead(200, { "content-type": "image/svg+xml" });
    return res.end(placeholder(a.name));
  }
  if (parts[1] !== "pins") return json(res, 404, { error: "not found" });
  const pin = b.pins.find((p) => p.id === parts[2]);
  if (!pin) return json(res, 404, { error: "no such pin" });
  const what = parts[3];
  if (what === "draft") {
    if (req.method === "DELETE") delete pin.draft;
    else if (req.method === "PUT") {
      const d = await body(req);
      if (!d) return json(res, 400, { error: "not JSON" });
      pin.draft = { ...d, revision: d.revision ?? pin.revision };
    }
    changed(b);
    return none(res);
  }
  if (what === "answer") {
    if (req.method === "DELETE") {
      if (pin.answer) {
        const { action, at, ...draft } = pin.answer;
        pin.draft = draft;
        delete pin.answer;
      }
    } else if (req.method === "PUT") {
      const a = await body(req);
      if (!a || !ACTIONS[pin.kind].includes(a.action)) return json(res, 400, { error: `a ${pin.kind} takes no ${a?.action}` });
      if (a.choice && !pin.options?.some((o) => o.id === a.choice)) return json(res, 400, { error: "no such option" });
      if (a.choice && pin.multiple) return json(res, 400, { error: "this pin takes choices" });
      if (a.choices?.length && !pin.multiple) return json(res, 400, { error: "this pin takes one choice" });
      if (a.choices?.some((c) => !pin.options?.some((o) => o.id === c))) return json(res, 400, { error: "no such option" });
      if (pin.maxChoices && a.choices?.length > pin.maxChoices) return json(res, 400, { error: `at most ${pin.maxChoices} options` });
      if ((a.text?.length ?? 0) > 4000 || (a.output?.length ?? 0) > 16000) return json(res, 400, { error: "over the cap" });
      pin.answer = { ...a, revision: a.revision ?? pin.revision, at: new Date().toISOString() };
      delete pin.draft;
      delete pin.changed;
      delete pin.unseen;
    }
    changed(b);
    return none(res);
  }
  if (what === "seen" && req.method === "POST") {
    delete pin.changed;
    delete pin.unseen;
    changed(b);
    return none(res);
  }
  return json(res, 404, { error: "not found" });
}

/** Plays an agent calling pin_update (section 4). */
function devUpdate(op) {
  for (const b of boards.values()) {
    const pin = b.pins.find((p) => p.id === op.pin) && (op.board ? b.id === op.board : true) ? b.pins.find((p) => p.id === op.pin) : null;
    if (!pin) continue;
    const previous = { revision: pin.revision };
    for (const k of CONTENT) if (pin[k] !== undefined) previous[k] = structuredClone(pin[k]);
    for (const k of CONTENT) if (op[k] !== undefined) pin[k] = op[k];
    pin.previous = previous;
    pin.revision++;
    pin.updatedAt = new Date().toISOString();
    if (pin.kind !== "status") pin.changed = true;
    delete pin.rephrase;
    changed(b);
    return true;
  }
  return false;
}

/** Plays an agent pinning a new pin on the fixture board (or `op.board`). */
function devPin(op) {
  const b = boards.get(op.board ?? [...boards.keys()][0]);
  if (!b || !ACTIONS[op.kind] || typeof op.summary !== "string") return false;
  const now = new Date().toISOString();
  b.lastPin = (b.lastPin ?? b.pins.length) + 1;
  const pin = { id: `p${b.lastPin}`, kind: op.kind, summary: op.summary, from: { agent: b.owner ?? "dev" }, createdAt: now, updatedAt: now, revision: 1 };
  for (const k of CONTENT) if (op[k] !== undefined) pin[k] = op[k];
  b.pins.push(pin);
  changed(b);
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/boards")) return api(req, res, url);
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": hello\n\n");
    listeners.add(res);
    req.on("close", () => listeners.delete(res));
    return;
  }
  // Dev mode, as the core gives it with --dev (section 7).
  if (url.pathname === "/api/dev" && req.method === "GET") return json(res, 200, { dev: true });
  if (url.pathname === "/dev/update" && req.method === "POST") return devUpdate((await body(req)) ?? {}) ? none(res) : json(res, 404, { error: "no such pin" });
  if (url.pathname === "/dev/pin" && req.method === "POST") return devPin((await body(req)) ?? {}) ? none(res) : json(res, 400, { error: "needs a kind and a summary" });
  if (url.pathname === "/dev/reset" && req.method === "POST") {
    reset();
    broadcast("boards");
    return none(res);
  }
  if (url.pathname === "/dev/host.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(readFileSync(join(here, "host.html")));
  }
  const p = http.request({ host: es.hosts[0] ?? "127.0.0.1", port: es.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  p.on("error", () => res.writeHead(502).end());
  req.pipe(p);
});

server.listen(port, host, () => {
  console.log(`listening http://${host}:${port}/`);
  console.log(`stub host: http://${host}:${port}/dev/host.html`);
});
