// Test doodleTensor (S-414), the twin of funground-ml's _doodle.py `ink_picture`, with Node and nothing else:
//
//   C:\sw\nodejs\node.exe tools/test_doodle.mjs
//
// doodle_reference.json holds the drawings _doodle.py made for four pictures, at the doodle model's fit (24) and the shape model's
// (27); tools/make_doodle_reference.py wrote it. The JavaScript must give the same numbers. The models are not run here:
// tools/test_models.py does that, in Chrome.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { doodleTensor, DOODLE_FIT, SHAPE_FIT } from "../runner/models-glue.js";

const reference = JSON.parse(readFileSync(new URL("./doodle_reference.json", import.meta.url)));
const tests = [];
const test = (name, body) => tests.push([name, body]);

// The same pictures as make_doodle_reference.py's `picture`.
function picture(kind, width, height) {
  const gray = new Float64Array(width * height).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const r = Math.hypot(x - width / 2, y - height / 2), side = Math.min(width, height);
      if (kind === "ring" && r > 0.35 * side && r < 0.35 * side + 6) gray[y * width + x] = 20;
      if (kind === "cross") {
        if (y >= Math.trunc(height * 0.2) && y < Math.trunc(height * 0.8) && x >= Math.trunc(width * 0.45) && x < Math.trunc(width * 0.45) + 7) gray[y * width + x] = 40;
        if (y >= Math.trunc(height * 0.5) && y < Math.trunc(height * 0.5) + 7 && x >= Math.trunc(width * 0.1) && x < Math.trunc(width * 0.9)) gray[y * width + x] = 90;
      }
      if (kind === "inverted") gray[y * width + x] = Math.abs(x - y) < 4 ? 250 : 0;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([gray[i], gray[i], gray[i], 255], i * 4);
  return { rgba, width, height };
}

test("the fits are 24 for the doodle model and 27 for the shape model", () => {
  assert.equal(DOODLE_FIT, 24);
  assert.equal(SHAPE_FIT, 27);
});

for (const row of reference) {
  for (const fit of [24, 27]) {
    test(`${row.kind} at fit ${fit} is _doodle.py's drawing`, () => {
      const made = doodleTensor(picture(row.kind, row.width, row.height), fit), want = row[`fit${fit}`];
      if (want === null) return assert.equal(made, null);
      assert.equal(made.length, 784);
      assert.deepEqual(Array.from(made), want);
    });
  }
}

test("with no fit the doodle's 24 is used", () => {
  const row = reference[0];
  assert.deepEqual(Array.from(doodleTensor(picture(row.kind, row.width, row.height))), row.fit24);
});

let failed = 0;
for (const [name, body] of tests) {
  try { await body(); console.log("ok   ", name); } catch (error) { failed++; console.log("FAIL ", name, "\n", error.message.slice(0, 600)); }
}
console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`);
process.exit(failed ? 1 : 0);
