// The free-form pin frame (src/frame.ts, contract section 5).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE_STYLE, CSP, frameDocument, jsonValue, readFrameMessage, SUBMIT_INTERVAL, submitAllowed, VALUE_BYTES_MAX } from "../src/frame.ts";
import type { Pin } from "../src/types.ts";

const pin: Pin = {
  id: "p7", kind: "html", summary: "s", from: { agent: "a" }, createdAt: "", updatedAt: "", revision: 3,
  html: "<p>hi</p>", draft: { revision: 3, value: ["saved"] },
};
const state = { theme: "dark" as const, draft: ["</script><script>alert(1)</script>"] };

test("the CSP comes first, then the API, then the agent HTML", () => {
  const doc = frameDocument(pin, state);
  assert.ok(doc.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}">`));
  assert.ok(doc.endsWith("<p>hi</p>"));
  assert.ok(doc.indexOf("x-dns-prefetch-control") < doc.indexOf("<p>hi</p>"));
  assert.ok(doc.indexOf("window.pinboard") < doc.indexOf("<p>hi</p>"));
  assert.ok(doc.includes('"theme":"dark"') && doc.includes('"revision":3'));
});

test("the CSP closes what default-src leaves open", () => {
  for (const d of ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "img-src data:"]) assert.ok(CSP.includes(d), d);
  assert.ok(!/https?:|blob:|'self'|unsafe-eval/.test(CSP));
});

test("the frame starts from the draft it is given", () => {
  const doc = frameDocument(pin, state);
  assert.ok(doc.includes("alert(1)") && !doc.includes('"saved"'));
});

test("a draft can't close the API script", () => {
  const doc = frameDocument(pin, state);
  assert.equal(doc.split("</script>").length - 1, 1);
  assert.ok(!frameDocument(pin, { theme: "light", draft: "a\u2028b" }).includes("\u2028"));
});

test("frame messages", () => {
  const m = (o: object) => readFrameMessage({ source: "agent-pinboard-pin", version: 1, ...o });
  assert.deepEqual(m({ type: "save", value: [1] }), { type: "save", value: [1] });
  assert.deepEqual(m({ type: "submit", value: null }), { type: "submit", value: null });
  assert.deepEqual(m({ type: "resize", height: 5000 }), { type: "resize", height: 1200 });
  assert.deepEqual(m({ type: "resize", height: -5 }), { type: "resize", height: 40 });
  assert.equal(m({ type: "resize", height: "x" }), null);
  assert.equal(m({ type: "resize", height: Infinity }), null);
  assert.equal(m({ type: "navigate" }), null);
  assert.equal(m({ type: "save" }), null);
  assert.equal(readFrameMessage({ source: "other", version: 1, type: "save", value: 1 }), null);
  assert.equal(readFrameMessage({ source: "agent-pinboard-pin", version: 2, type: "save", value: 1 }), null);
});

test("values are JSON of at most 16 kB", () => {
  const m = (value: unknown) => readFrameMessage({ source: "agent-pinboard-pin", version: 1, type: "submit", value });
  assert.equal(m("x".repeat(VALUE_BYTES_MAX)), null, "the quotes push it over");
  assert.deepEqual(m("x".repeat(VALUE_BYTES_MAX - 2)), { type: "submit", value: "x".repeat(VALUE_BYTES_MAX - 2) });
  assert.equal(m("é".repeat(VALUE_BYTES_MAX / 2)), null, "bytes count, not characters");
  assert.equal(m(undefined), null);
  assert.equal(m(10n), null);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  assert.equal(m(cycle), null);
  // Structured clone brings things JSON doesn't know; only their JSON goes on.
  assert.deepEqual(jsonValue({ when: new Date(0), m: new Map([[1, 2]]) }), { when: "1970-01-01T00:00:00.000Z", m: {} });
  const v = { a: [1] };
  assert.notEqual(jsonValue(v), v);
});

test("a submit counts only during a gesture of the user in the frame", () => {
  assert.ok(submitAllowed(true, true, Infinity));
  assert.ok(submitAllowed(true, undefined, Infinity), "no userActivation API: focus alone");
  assert.ok(!submitAllowed(false, true, Infinity), "a click elsewhere in the view");
  assert.ok(!submitAllowed(true, false, Infinity), "a timer long after the click");
  assert.ok(!submitAllowed(true, true, SUBMIT_INTERVAL - 1), "a burst of submits");
});

test("a base style before the agent HTML gives the board font and system colors", () => {
  const doc = frameDocument(pin, state);
  const at = doc.indexOf(`<style>${BASE_STYLE}</style>`);
  assert.ok(at > doc.indexOf("Content-Security-Policy") && at < doc.indexOf("<p>hi</p>"), "after the CSP, before the agent HTML");
  for (const d of ["font:13px/1.4 system-ui", "background:Canvas", "color:CanvasText", "margin:4px"]) assert.ok(BASE_STYLE.includes(d), d);
  assert.ok(!/!important/.test(BASE_STYLE), "agent CSS can override it");
});

test("the frame sizes itself to its content after load and on changes", () => {
  const doc = frameDocument(pin, state);
  const api = doc.slice(doc.indexOf("<script>"), doc.indexOf("</script>"));
  assert.match(api, /addEventListener\("load"/);
  assert.match(api, /new ResizeObserver\(fit\)\.observe\(document\.documentElement\)/);
  assert.match(api, /post\("resize",\{height:/, "through the resize message, which the view clamps");
});
