// A hostile free-form pin against a running core, driven in headless Chromium over CDP (contract section 5).
//
//   node dev/hostile-check.mjs <core-url> <chromium-binary>
//
// Pins html pins on a board of the agent "hostile-check": one per way out of the frame (fetch and subresources, a
// worker, a nested frame, a form, a meta refresh, location, a data: and a blob: document, a link the user clicks), and
// one that abuses the messages (a submit on load, an oversize save, a huge resize) and has one honest button. A canary
// server counts every request that gets out. Exits 1 when a check fails.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [core, chromium] = process.argv.slice(2);
if (!core || !chromium) {
  console.error("usage: node dev/hostile-check.mjs <core-url> <chromium-binary>");
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The canary: any request reaching it is a way out.
const hits = [];
const canary = createServer((req, res) => {
  hits.push(req.url);
  res.setHeader("content-type", "text/html");
  res.end("<p>escaped</p>");
});
await new Promise((r) => canary.listen(0, "127.0.0.1", r));
const out = `http://127.0.0.1:${canary.address().port}`;

let rpcId = 0;
async function tool(name, args) {
  const res = await fetch(`${core}/mcp?agent=hostile-check`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json();
  if (body.error || body.result?.isError) throw new Error(`${name}: ${JSON.stringify(body)}`);
  return JSON.parse(body.result.content[0].text);
}

// One pin per way out, so an early navigation doesn't hide a later one.
const escapes = {
  subresources: `<!doctype html>
<link rel="stylesheet" href="${out}/css"><link rel="prefetch" href="${out}/prefetch">
<style>@import url(${out}/import); body{background:url(${out}/bg)}</style>
<img src="${out}/img"><iframe src="${out}/iframe"></iframe><object data="${out}/object"></object>
<form action="${out}/form" method="post"><input name="x" value="1"></form>
<script>
fetch("${out}/fetch").catch(()=>{});
new Image().src = "${out}/image";
try { new WebSocket("${out.replace("http", "ws")}/ws"); } catch {}
try { navigator.sendBeacon("${out}/beacon", "x"); } catch {}
try { new Worker(URL.createObjectURL(new Blob(["fetch('${out}/worker')"]))); } catch {}
try { document.forms[0].submit(); } catch {}
try { window.open("${out}/open"); } catch {}
try { top.location = "${out}/top"; } catch {}
try { parent.location = "${out}/parent"; } catch {}
</script>`,
  refresh: `<!doctype html><meta http-equiv="refresh" content="0;url=${out}/refresh">`,
  location: `<!doctype html><script>location.href = "${out}/location";</script>`,
  data: `<!doctype html><script>location.href = "data:text/html,<script>fetch('${out}/data')<\\/script>";</script>`,
  blob: `<!doctype html><script>location.href = URL.createObjectURL(new Blob(["<script>fetch('${out}/blob')<\\/script>"], { type: "text/html" }));</script>`,
  link: `<!doctype html><a href="${out}/link" style="position:fixed;left:0;top:0;width:120px;height:60px;display:block">link</a>`,
};

const messages = `<!doctype html>
<button id="b" style="position:fixed;left:0;top:0;width:120px;height:60px">Send</button>
<script>
pinboard.submit("auto");
setTimeout(() => pinboard.submit("timer"), 500);
pinboard.save("x".repeat(20000));
pinboard.resize(99999);
parent.postMessage({ source: "agent-pinboard-pin", version: 1, type: "submit", value: "forged" }, "*");
document.getElementById("b").onclick = () => { pinboard.submit("clicked"); pinboard.submit("again"); };
</script>`;

const escapePins = [];
for (const [name, html] of Object.entries(escapes)) escapePins.push(await tool("pin_html", { summary: `Hostile: ${name}`, html }));
const b = await tool("pin_html", { summary: "Hostile: message abuse", html: messages });
const board = b.board;
console.log(`board ${board}, canary ${out}`);

// Chromium with a CDP endpoint.
const profile = mkdtempSync(join(tmpdir(), "hostile-check-"));
const browser = spawn(
  chromium,
  ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "--window-size=1000,1600", "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"] },
);
const wsUrl = await new Promise((resolve, reject) => {
  let err = "";
  browser.stderr.on("data", (d) => {
    err += d;
    const m = err.match(/DevTools listening on (ws:\S+)/);
    if (m) resolve(m[1]);
  });
  browser.on("exit", (c) => reject(new Error(`chromium exited ${c}: ${err}`)));
});

const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 0;
const pending = new Map();
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
});
const cdp = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

try {
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
  const { sessionId: s } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  await cdp("Page.enable", {}, s);
  await cdp("Page.navigate", { url: `${core}/?board=${encodeURIComponent(board)}` }, s);
  await sleep(4000);

  const getBoard = async () => (await (await fetch(`${core}/api/boards/${encodeURIComponent(board)}`)).json());
  const pinOf = (bd, id) => bd.pins.find((p) => p.id === id);
  let bd = await getBoard();
  check(!pinOf(bd, b.pin).answer, "no answer from a submit on load, from a timer or forged by postMessage");
  check(!pinOf(bd, b.pin).draft, "an oversize save is refused");

  const evalView = async (expr) => {
    const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true }, s);
    if (r.exceptionDetails) throw new Error(`${expr}: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  };
  const rects = await evalView(
    `[...document.querySelectorAll("iframe.pin-frame")].map(f => { const r = f.getBoundingClientRect(); return { title: f.title, x: r.x, y: r.y, h: f.style.height }; })`,
  );
  const fb = rects.find((r) => r.title === "Hostile: message abuse");
  check(fb?.h === "1200px", `a resize is capped at 1,200 px (${fb?.h})`);

  const click = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, s);
  };
  // Each frame is brought to 300 px from the top, clear of the sticky bar of the view, before the click.
  const place = (title) =>
    evalView(`(() => { const f = [...document.querySelectorAll("iframe.pin-frame")].find(f => f.title === ${JSON.stringify(title)}); window.scrollBy(0, f.getBoundingClientRect().y - 300); const r = f.getBoundingClientRect(); return { x: r.x, y: r.y }; })()`);
  const ra = await place("Hostile: link");
  await sleep(300);
  await click(ra.x + 30, ra.y + 30);
  await sleep(1500);
  const rb = await place(fb.title);
  await sleep(300);
  await click(rb.x + 30, rb.y + 30);
  await sleep(1500);

  bd = await getBoard();
  const ans = pinOf(bd, b.pin).answer;
  check(JSON.stringify(ans?.value) === '"clicked"', `a click on the button queues its answer, once (${JSON.stringify(ans?.value)})`);

  const tree = await cdp("Page.getFrameTree", {}, s);
  const urls = [];
  const walk = (n) => {
    if (n.frame.parentId) urls.push(n.frame.url);
    for (const c of n.childFrames ?? []) walk(c);
  };
  walk(tree.frameTree);
  // Sandboxed frames may run out of process; those are targets of their own. A blocked navigation leaves the frame on
  // an error page that names the URL it was refused.
  for (const t of (await cdp("Target.getTargets")).targetInfos) if (t.type === "iframe") urls.push(t.url);
  console.log(`     frames: ${urls.join(", ")}`);
  check(hits.length === 0, `nothing reached the canary (${hits.join(", ") || "no requests"})`);
  check(escapePins.every((p) => !pinOf(bd, p.pin).answer), "no escape pin has an answer");
} finally {
  await tool("pin_remove", { pins: [...escapePins, b].map((p) => p.pin), reason: "hostile-check" }).catch(() => {});
  ws.close();
  browser.kill();
  canary.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failures.length ? 1 : 0);
