// The dev controls box (src/dev-controls.ts, from beads-graph).
import assert from "node:assert/strict";
import { test } from "node:test";
import { valueOf, valuesText, type SliderControl, type ToggleControl } from "../src/dev-controls.ts";

const slider: SliderControl = { kind: "slider", id: "seen.delay", job: "bd-x.1", label: "delay", min: 0, max: 5000, step: 100, default: 1000, set: () => {} };
const toggle: ToggleControl = { kind: "toggle", id: "x.on", job: "bd-x.1", label: "on", default: false, set: () => {} };

test("the stored value applies only while the control shows; then the code default", () => {
  assert.equal(valueOf(slider, true, 200), 200);
  assert.equal(valueOf(slider, false, 200), 1000, "outside dev mode: the default, whatever is stored");
  assert.equal(valueOf(slider, true, undefined), 1000);
  assert.equal(valueOf(slider, true, "x"), 1000, "a stored value of the wrong kind");
  assert.equal(valueOf(slider, true, 9000), 5000, "clamped to the range");
  assert.equal(valueOf(toggle, true, true), true);
  assert.equal(valueOf(toggle, false, true), false);
  assert.equal(valueOf(toggle, true, 1), false);
});

test("the copied values name job, control and value", () => {
  assert.equal(
    valuesText([
      { id: "seen.delay", job: "bd-x.1", value: 300, default: 1000 },
      { id: "x.on", job: "bd-x.1", value: false, default: false },
    ]),
    "bd-x.1 seen.delay = 300\naim-x.1 x.on = false (default)",
  );
});
