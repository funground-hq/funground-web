// Test for "hands" (story S-330), pure Node, no browser and no model files: the suppression of palm detections, the two
// trackers and the rules for duplicates, with synthetic numbers and a fake onnxruntime.
//
//   C:\sw\nodejs\node.exe tools/test_hands.mjs
//
// What this does not test: the real models on a real picture (tools/test_models.py drives Chrome for that, and needs a
// runtime built with funground's ml.hands).
import assert from "node:assert/strict";
import {
  HandsTracker, PALM_DETECTOR, REUSE_LIMIT, boxOverlap, detect, detectAll, handSize, suppress, withoutDuplicates,
} from "../runner/models-glue.js";

let count = 0;
const test = async (name, body) => {
  await body();
  count++;
  console.log(`ok   ${name}`);
};

const logit = (p) => Math.log(p / (1 - p));
const hand = (x, y, size, score) => {            // 21 points in a square of `size` whose first point (the wrist) is the middle of its bottom edge
  const points = new Float64Array(42);
  for (let i = 0; i < 21; i++) {
    points[2 * i] = x - size / 2 + (i % 5) * size / 4;
    points[2 * i + 1] = y - size + Math.floor(i / 5) * size / 4;
  }
  points[0] = x; points[1] = y;
  return { points, score };
};

await test("boxOverlap: none, half, same", () => {
  assert.equal(boxOverlap([0, 0, 10, 10], [20, 0, 10, 10]), 0);
  assert.equal(boxOverlap([0, 0, 10, 10], [0, 0, 10, 10]), 1);
  assert.ok(Math.abs(boxOverlap([0, 0, 10, 10], [5, 0, 10, 10]) - 1 / 3) < 1e-12);
});

await test("suppress: best first, a near copy is dropped, at most two, under the score is not kept", () => {
  const scores = [logit(0.6), logit(0.9), logit(0.8), logit(0.7), logit(0.4), logit(0.99)];
  const boxes = [[100, 100, 40, 40], [100, 100, 40, 40], [102, 100, 40, 40], [300, 100, 40, 40], [500, 100, 40, 40], [100, 300, 40, 40]];
  assert.deepEqual(suppress(scores, (i) => boxes[i]), [5, 1]);                 // 0, 2 are copies of 1; 3 would be third; 4 is under 0.5
  assert.deepEqual(suppress(scores, (i) => boxes[i], 3), [5, 1, 3]);
  assert.deepEqual(suppress(scores, (i) => boxes[i], 9), [5, 1, 3]);           // the 0.4 one never counts
  assert.deepEqual(suppress([logit(0.2)], () => [0, 0, 1, 1]), []);
  assert.deepEqual(suppress([], () => null), []);
});

await test("suppress: the overlap bound is a strict 'more than'", () => {
  const boxes = [[0, 0, 10, 10], [0, 0, 10, 10]];
  const scores = [logit(0.9), logit(0.8)];
  assert.deepEqual(suppress(scores, (i) => boxes[i], 2, 1), [0, 1]);          // an overlap of exactly 1 is not more than 1
  assert.deepEqual(suppress(scores, (i) => boxes[i], 2, 0.3), [0]);
});

// ---- a fake detector: onnxruntime's session with chosen scores at chosen anchors
const fakeOrt = { Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } } };
function fakeDetector(chosen) {                       // chosen: [[anchor, probability, box centre u, v (pixels of the square)]]
  const anchors = 2016, perAnchor = 18;
  const scores = new Float32Array(anchors).fill(-20), regressions = new Float32Array(anchors * perAnchor);
  for (const [anchor, probability, u, v] of chosen) {
    scores[anchor] = logit(probability);
    regressions.set([u, v, 40, 40], anchor * perAnchor);
  }
  return {
    inputNames: ["input"], outputNames: ["regressors", "classificators"],
    run: async () => ({
      regressors: { dims: [1, anchors, perAnchor], data: regressions },
      classificators: { dims: [1, anchors, 1], data: scores },
    }),
  };
}
const picture = { rgba: new Uint8Array(192 * 192 * 4).fill(255), width: 192, height: 192 };

await test("detectAll: two hands and a copy; detect still gives the best one only", async () => {
  const session = fakeDetector([[100, 0.9, 0, 0], [101, 0.95, 0, 0], [1500, 0.8, 0, 0], [1800, 0.7, 0, 0]]);
  const all = await detectAll(fakeOrt, session, picture, PALM_DETECTOR);
  assert.equal(all.length, 2);
  assert.ok(all[0].box[0] !== all[1].box[0] || all[0].box[1] !== all[1].box[1]);
  const best = await detect(fakeOrt, session, picture, PALM_DETECTOR);
  assert.deepEqual(all[0], best);                                              // the best of all is detect's answer
  assert.equal((await detectAll(fakeOrt, session, picture, PALM_DETECTOR, 1)).length, 1);
  assert.equal((await detectAll(fakeOrt, fakeDetector([[5, 0.3, 0, 0]]), picture, PALM_DETECTOR)).length, 0);
  assert.equal(await detect(fakeOrt, fakeDetector([[5, 0.3, 0, 0]]), picture, PALM_DETECTOR), null);
});

// ---- the trackers: a world of hands that the fake landmark model finds by region
function world(hands, calls) {
  // hands: [{x, y, size, score}]; a region is [[cx, cy, w, h], ...]; the landmarks in a region find the hand whose box centre is nearest
  const regionOf = (h) => [[h.x, h.y - h.size / 2, h.size, h.size], null, null];
  return {
    regions: () => { calls.detect++; return hands.map(regionOf); },
    landmarks: async (region) => {
      calls.landmarks++;
      const near = hands.find((h) => Math.hypot(h.x - region[0][0], h.y - h.size / 2 - region[0][1]) < h.size / 2);
      return near ? hand(near.x, near.y, near.size, near.score) : null;
    },
  };
}
const fresh = () => ({ detect: 0, landmarks: 0 });

await test("HandsTracker: two hands, sorted by wrist x, trackers take them, the next picture does not detect", async () => {
  const tracker = new HandsTracker(), calls = fresh();
  const w = world([{ x: 400, y: 300, size: 100, score: 0.95 }, { x: 100, y: 300, size: 100, score: 0.97 }], calls);
  let found = await tracker.find(640, 480, w.regions, w.landmarks);
  assert.deepEqual(found.map((h) => h.points[0]), [100, 400]);
  assert.deepEqual([calls.detect, calls.landmarks], [1, 2]);
  found = await tracker.find(640, 480, w.regions, w.landmarks);
  assert.equal(found.length, 2);
  assert.deepEqual([calls.detect, calls.landmarks], [1, 4]);                   // both reused: no detector
});

await test("HandsTracker: one hand kept, the detector finds the same one (not run twice) and a new one", async () => {
  const tracker = new HandsTracker(), calls = fresh();
  const left = { x: 100, y: 300, size: 100, score: 0.97 };
  let w = world([left], calls);
  assert.equal((await tracker.find(640, 480, w.regions, w.landmarks)).length, 1);
  assert.deepEqual([calls.detect, calls.landmarks], [1, 1]);
  w = world([left, { x: 450, y: 300, size: 100, score: 0.92 }], calls);
  const found = await tracker.find(640, 480, w.regions, w.landmarks);
  assert.equal(found.length, 2);
  assert.deepEqual([calls.detect, calls.landmarks], [2, 3]);                    // 1 reused, the detector, 1 for the new hand only
});

await test("HandsTracker: a hand that goes is forgotten; under the reuse score it is given but not reused", async () => {
  const tracker = new HandsTracker(), calls = fresh();
  let w = world([{ x: 100, y: 300, size: 100, score: 0.85 }], calls);
  assert.equal((await tracker.find(640, 480, w.regions, w.landmarks)).length, 1);
  assert.equal(tracker.trackers.every((t) => t.region === null), true);        // 0.85 is under REUSE_MIN_SCORE: no tracker
  w = world([{ x: 100, y: 300, size: 100, score: 0.95 }], calls);
  await tracker.find(640, 480, w.regions, w.landmarks);
  assert.equal(tracker.trackers.filter((t) => t.region !== null).length, 1);
  w = world([], calls);
  assert.deepEqual(await tracker.find(640, 480, w.regions, w.landmarks), []);
  assert.equal(tracker.trackers.every((t) => t.region === null), true);
});

await test("HandsTracker: two regions reused REUSE_LIMIT times are looked for again; a new picture size starts again; one hand asks the detector every picture", async () => {
  const tracker = new HandsTracker(), calls = fresh();
  const w = world([{ x: 100, y: 300, size: 100, score: 0.97 }, { x: 400, y: 300, size: 100, score: 0.97 }], calls);
  for (let i = 0; i < REUSE_LIMIT + 2; i++) await tracker.find(640, 480, w.regions, w.landmarks);
  assert.equal(calls.detect, 2);                                                // the first picture, and the one after REUSE_LIMIT reuses
  await tracker.find(320, 240, w.regions, w.landmarks);
  assert.equal(calls.detect, 3);
  const single = new HandsTracker(), once = fresh(), one = world([{ x: 100, y: 300, size: 100, score: 0.97 }], once);
  for (let i = 0; i < 5; i++) await single.find(640, 480, one.regions, one.landmarks);
  assert.equal(once.detect, 5);                                                 // a missing second hand is looked for in every picture
});

await test("withoutDuplicates: wrists closer than half the larger hand's size, the higher score stays", () => {
  const a = hand(200, 300, 100, 0.9), b = hand(220, 300, 100, 0.95), c = hand(400, 300, 100, 0.85);
  assert.ok(handSize(a.points) > 50);
  const left = withoutDuplicates([a, b, c]);
  assert.deepEqual(left.map((h) => h.score), [0.95, 0.85]);
  assert.equal(withoutDuplicates([hand(100, 300, 100, 0.9), hand(400, 300, 100, 0.9)]).length, 2);
  assert.equal(withoutDuplicates([]).length, 0);
});

console.log(`${count} tests passed`);
