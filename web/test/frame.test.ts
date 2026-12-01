// The free-form pin frame (src/frame.ts, contract section 5).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CSP, frameDocument, readFrameMessage } from "../src/frame.ts";
import type { Pin } from "../src/types.ts";

const pin: Pin = {
  id: "p7", kind: "html", summary: "s", from: { agent: "a" }, createdAt: "", updatedAt: "", revision: 3,
  html: "<p>hi</p>", draft: { revision: 3, value: ["</script><script>alert(1)</script>"] },
};

test("the CSP comes first, then the API, then the agent HTML", () => {
  const doc = frameDocument(pin, "dark");
  assert.ok(doc.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}">`));
  assert.ok(doc.endsWith("<p>hi</p>"));
  assert.ok(doc.indexOf("window.pinboard") < doc.indexOf("<p>hi</p>"));
  assert.ok(doc.includes('"theme":"dark"') && doc.includes('"revision":3'));
});

test("a draft can't close the API script", () => {
  const doc = frameDocument(pin, "light");
  assert.equal(doc.split("</script>").length - 1, 1);
});

test("frame messages", () => {
  const m = (o: object) => readFrameMessage({ source: "agent-pinboard-pin", version: 1, ...o });
  assert.deepEqual(m({ type: "save", value: [1] }), { type: "save", value: [1] });
  assert.deepEqual(m({ type: "submit", value: null }), { type: "submit", value: null });
  assert.deepEqual(m({ type: "resize", height: 5000 }), { type: "resize", height: 1200 });
  assert.equal(m({ type: "resize", height: "x" }), null);
  assert.equal(m({ type: "navigate" }), null);
  assert.equal(readFrameMessage({ source: "other", version: 1, type: "save", value: 1 }), null);
});
