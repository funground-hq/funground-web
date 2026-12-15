// Test the model code that is written twice (story S-443), with Node and nothing else:
//
//   node tools/test_twins.mjs
//
// runner/models-glue.js is the JavaScript twin of funground-ml's _glue.py, _speech.py, _whisper.py and _pictures.py. This file runs the
// pure functions of the twins that no other test covers and compares them with the numbers the Python gave for the same inputs
// (twins_reference.json, written by tools/make_twins_reference.py from a funground checkout; see its header for what is in it and
// what is not). Python's numbers are the reference: the desktop's behaviour is the one to match. Each pair has a tolerance, and a
// comment says where it was measured. test_follow.mjs and test_doodle.mjs do the same for the Tracker, Smoother and Steadier, and the
// doodle's input. The models themselves are not run here: tools/test_models.py does that, in Chrome.
//
// The study that counted the pairs (and the ids A3 ... B8 below): docs/research/Model_Code_Twins.md in the lekhagar repository.
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import assert from "node:assert/strict";

import {
  anchors, cut, letterbox, regionOfInterest, sigmoid, stretchToTensor, pictureTensor, toModelRate, logMel, decodeWords, tokenLimit, loopTail,
  POSE_DETECTOR, PALM_DETECTOR,
} from "../runner/models-glue.js";

const reference = JSON.parse(readFileSync(new URL("./twins_reference.json", import.meta.url)));
const tests = [];
const test = (name, body) => tests.push([name, body]);

// ---- the inputs: the same rules as make_twins_reference.py's `picture` and `samples`

/** A 32-bit hash of three small whole numbers (Math.imul wraps as numpy's uint32 does). */
function mix(x, y, c) {
  let h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(c, 83492791);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  return h ^ (h >>> 13);
}

/** An opaque RGBA picture: a smooth slope and 6 bits of noise, or (noisy) 8 bits of noise only. */
function picture(width, height, noisy = false) {
  const rgba = new Uint8Array(width * height * 4), top = 3 * (width - 1) + 5 * (height - 1) + 120;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        const noise = mix(x + 1, y + 1, c + 1);
        rgba[(y * width + x) * 4 + c] = noisy ? noise & 255 : Math.floor((x * 3 + y * 5 + c * 60) * 192 / top) + (noise & 63);
      }
      rgba[(y * width + x) * 4 + 3] = 255;
    }
  }
  return { rgba, width, height };
}

/** Sound as float32: a triangle wave of 36 samples with a little noise, over 1024 (exact). */
function samples(count) {
  const out = new Float32Array(count);
  for (let n = 0; n < count; n++) out[n] = (Math.abs((n * 56) % 1008 - 504) * 2 - 504 + (mix(n + 1, 7, 3) & 31) - 16) / 1024;
  return out;
}

// ---- reading and comparing

const unpack = (text, Type) => { const bytes = inflateSync(Buffer.from(text, "base64")); return new Type(bytes.buffer, bytes.byteOffset, bytes.length / Type.BYTES_PER_ELEMENT); };

/** The largest difference between two arrays, and how many places differ at all. */
function compare(made, want) {
  assert.equal(made.length, want.length, "the lengths differ");
  let largest = 0, differing = 0;
  for (let i = 0; i < want.length; i++) {
    const difference = Math.abs(made[i] - want[i]);
    if (difference > 0) differing++;
    if (difference > largest || Number.isNaN(difference)) largest = difference;
  }
  return { largest, differing, count: want.length };
}

const MASK_ROWS = 3, PICTURE_ROWS = 3;      // make_twins_reference.py keeps every third row of these (its `ROWS`)

/** The rows kept: every third, of `planes` planes of `rows` rows of `width` values. */
function everyThirdRow(values, planes, rows, width) {
  const out = [];
  for (let plane = 0; plane < planes; plane++) for (let row = 0; row < rows; row += 3) for (let x = 0; x < width; x++) out.push(values[(plane * rows + row) * width + x]);
  return out;
}

// ---- A3, A4, A5: cut, letterbox, regionOfInterest (and the Crop's scale and way back)
// Measured on 27 crops of 3 pictures: 0 pixels differ, scale and points differ by at most 1.4e-14 picture pixels (the cosines of numpy and
// of V8 can differ in the last place). The pixels are whole numbers made by a cut-off, so a last-place difference could in principle
// move one by a grey level: allow none to differ, until one does. The points get 1e-9 of a pixel: far below anything a person can see.
const CROP_POINT_TOLERANCE = 1e-9;

const pictures = new Map();
const pictureOf = (width, height, noisy = false) => { const key = `${width}x${height}${noisy}`; if (!pictures.has(key)) pictures.set(key, picture(width, height, noisy)); return pictures.get(key); };

test("A3 cut, A4 letterbox, A5 regionOfInterest: the same crop, scale and way back", () => {
  let worst = 0;
  for (const row of reference.crops) {
    const image = pictureOf(...row.picture), p = row.parameters;
    const crop = row.kind === "cut" ? cut(image, ...p)
      : row.kind === "letterbox" ? letterbox(image, ...p)
        : regionOfInterest(image, ...p.slice(1));
    const label = `${row.kind} ${p[0]} on ${row.picture.join("x")}`;
    const pixels = compare(crop.pixels, unpack(row.pixels, Uint8Array));
    assert.equal(pixels.differing, 0, `${label}: ${pixels.differing} of ${pixels.count} pixels differ, by up to ${pixels.largest}`);
    assert.ok(Math.abs(crop.scale - row.scale) <= CROP_POINT_TOLERANCE, `${label}: scale ${crop.scale} against ${row.scale}`);
    const way = compare(crop.toPicture(Float64Array.from(row.points.flat())), row.mapped);
    assert.ok(way.largest <= CROP_POINT_TOLERANCE, `${label}: points differ by ${way.largest}`);
    worst = Math.max(worst, way.largest);
  }
  return `${reference.crops.length} crops, pixels all equal, points within ${worst.toExponential(1)}`;
});

// ---- A6: sigmoid
// Measured: largest difference 0 on these 17 inputs. Math.exp and numpy's exp could differ in the last place, so the tolerance is
// 1e-12 (a float64 sum has 1e-16 to spare), far under anything a score threshold notices.
const SIGMOID_TOLERANCE = 1e-12;

test("A6 sigmoid: the same, and clipped at 50", () => {
  const made = reference.sigmoid.inputs.map(sigmoid), { largest } = compare(made, reference.sigmoid.outputs);
  assert.ok(largest <= SIGMOID_TOLERANCE, `differ by ${largest}`);
  assert.equal(sigmoid(1000), sigmoid(50));
  assert.equal(sigmoid(-1000), sigmoid(-50));
  return `largest difference ${largest.toExponential(1)}`;
});

// ---- A7: anchors, for both detectors
// Measured: largest difference 0 (the study, and here): both sides do (column + 0.5) / cells in float64. So the tolerance is 0.
test("A7 anchors: pose and palm detectors give the same grid", () => {
  const lines = [];
  for (const [name, spec] of [["POSE_DETECTOR", POSE_DETECTOR], ["PALM_DETECTOR", PALM_DETECTOR]]) {
    const want = reference.anchors[name];
    assert.equal(spec.size, want.size, `${name}: size`);
    assert.deepEqual(spec.strides, want.strides, `${name}: strides`);
    const made = anchors(spec.size, spec.strides), { largest, count } = compare(made, unpack(want.values, Float64Array));
    assert.equal(count, 2 * want.rows);
    assert.equal(largest, 0, `${name}: differ by ${largest}`);
    lines.push(`${name} ${want.rows} anchors`);
  }
  return lines.join(", ") + ", all equal";
});

// ---- A17: the person mask's input, stretched to 256 x 256
// Measured: Pillow's BILINEAR and the hand-written filter differ in 114 of 196,608 values (0.06 %), every one by one grey level (0.0039),
// in the study; here, see the line printed. One grey level is the most a rounding tie can move a whole number, so that is the bound on
// the size of a difference. How many places differ depends on the picture: 0.06 % in the study (a 321 x 257 photograph's grain),
// 0 on the smooth pictures here, and 0.6 % on 640 x 480 of pure noise, the worst of the pictures here (shrunk by 2.5, so each value is
// an average of many with ties to settle). The count is bounded at 2 %, three times the worst; a filter with a wrong edge or weight
// would differ in far more places, and by more than one grey level.
const MASK_MAX_DIFFERENCE = 1, MASK_MAX_FRACTION = 0.02;

test("A17 stretchToTensor: the mask's input is Pillow's BILINEAR, to one grey level", () => {
  const lines = [];
  for (const row of reference.maskInput) {
    const tensor = stretchToTensor(pictureOf(...row.picture, row.noisy), 256);
    const made = everyThirdRow(Array.from(tensor, (v) => Math.round(v * 255)), 3, 256, 256);
    const { largest, differing, count } = compare(made, unpack(row.bytes, Uint8Array));
    assert.ok(largest <= MASK_MAX_DIFFERENCE, `${row.picture.join("x")}: differ by ${largest} grey levels`);
    assert.ok(differing <= MASK_MAX_FRACTION * count, `${row.picture.join("x")}: ${differing} of ${count} values differ`);
    lines.push(`${row.picture.join("x")}${row.noisy ? " noisy" : ""}: ${differing} of ${count} differ, by up to ${largest}`);
  }
  return lines.join("; ");
});

// ---- D1: the picture input for teach and guess
// Measured: largest difference 0.0175 in the study, which is one grey level (1/255) over the smallest spread (0.224); it is compared here
// in grey levels, which is what Pillow's bicubic filter and the JavaScript one both make whole numbers of. The bound is one grey level, and
// 1 % of the values may differ (the study's file says "a cosine of 0.99+" for the whole vector; one grey level in 1 % cannot take a
// picture's vector below that).
const PICTURE_MAX_DIFFERENCE = 1, PICTURE_MAX_FRACTION = 0.01;
const IMAGENET_MEAN = [0.485, 0.456, 0.406], IMAGENET_SPREAD = [0.229, 0.224, 0.225];

test("D1 pictureTensor: the picture's input is Pillow's BICUBIC, to one grey level", () => {
  const lines = [];
  for (const row of reference.pictureInput) {
    const tensor = pictureTensor(pictureOf(...row.picture, row.noisy)), plane = 224 * 224;
    const grey = Array.from(tensor, (v, i) => Math.round((v * IMAGENET_SPREAD[Math.floor(i / plane)] + IMAGENET_MEAN[Math.floor(i / plane)]) * 255));
    const { largest, differing, count } = compare(everyThirdRow(grey, 3, 224, 224), unpack(row.bytes, Uint8Array));
    assert.ok(largest <= PICTURE_MAX_DIFFERENCE, `${row.picture.join("x")}: differ by ${largest} grey levels`);
    assert.ok(differing <= PICTURE_MAX_FRACTION * count, `${row.picture.join("x")}: ${differing} of ${count} values differ`);
    lines.push(`${row.picture.join("x")}${row.noisy ? " noisy" : ""}: ${differing} of ${count} differ, by up to ${largest}`);
  }
  return lines.join("; ");
});

// ---- B2: to_model_rate
// Measured: 0 of 16,000 samples differ (the study, with a 44.1 kHz tone); the JavaScript rounds to float32 where Python's float32 does
// (Math.fround). So the tolerance is 0.
test("B2 toModelRate: the same samples, bit for bit, at five rates", () => {
  const lines = [];
  for (const row of reference.rate) {
    const made = toModelRate(samples(row.count), row.rate), { largest, count } = compare(made, unpack(row.values, Float32Array));
    assert.equal(largest, 0, `${row.rate} Hz: differ by ${largest}`);
    lines.push(`${row.rate} Hz: ${count}`);
  }
  return lines.join(", ") + " samples, all equal";
});

// ---- B4: log_mel
// Measured: largest difference 4.8e-7 in the study, on a 3 s tone (float32 rfft in numpy, float64 sums by hand here); 2.0e-6 to 3.8e-6 on
// this file's three waves, whose quiet bands are more sensitive to float32 noise (the line printed gives each case). The values are between
// about -0.5 and 1.5, and the encoder's input is a float32 (one step is 1.2e-7 near 1). The bound is 2e-5: five times the largest
// difference measured, and two thousandths of a per cent of the range.
const LOG_MEL_TOLERANCE = 2e-5;

test("B4 logMel: the same log-mel picture to float noise", () => {
  const lines = [];
  for (const row of reference.logMel) {
    const mel = logMel(samples(row.count)), frames = 3000;
    assert.equal(mel.length, 80 * frames);
    const made = [];
    for (let band = 0; band < 80; band++) for (const column of row.columns) made.push(mel[band * frames + column]);
    const { largest, count } = compare(made, unpack(row.values, Float32Array));
    assert.ok(largest <= LOG_MEL_TOLERANCE, `${row.seconds} s: differ by ${largest}`);
    lines.push(`${row.seconds} s: ${count} values, largest difference ${largest.toExponential(1)}`);
  }
  return lines.join("; ");
});

// ---- B7, B8: tokenLimit and loopTail. Whole numbers: no tolerance.
test("B7 tokenLimit: the same limit for every length of sound", () => {
  for (const [seconds, want] of reference.limits.token_limit) assert.equal(tokenLimit(seconds), want, `${seconds} s`);
  return `${reference.limits.token_limit.length} lengths`;
});

test("B8 loopTail: the same loops found", () => {
  for (const [chosen, want] of reference.limits.loop_tail) assert.equal(loopTail(chosen), want, JSON.stringify(chosen));
  return `${reference.limits.loop_tail.length} runs of pieces`;
});

// ---- B6: decodeWords against decode. Text: no tolerance.
test("B6 decodeWords: the same text for the study's edge cases and ordinary words", () => {
  const { vocabulary, cases } = reference.decode;
  for (const { name, numbers, text } of cases) assert.equal(decodeWords(numbers, vocabulary), text, name);
  return `${cases.length} cases`;
});

test("B6 decodeWords: takes off exactly the characters Python's strip does (every character of the Basic Multilingual Plane)", () => {
  const { vocabulary, space } = reference.decode, spaces = new Set(space), encoder = new TextEncoder();
  const wrong = [];
  for (let c = 0; c < 0x10000; c++) {
    if (c >= 0xD800 && c <= 0xDFFF) continue;                             // not characters on their own
    const character = String.fromCodePoint(c), numbers = Array.from(encoder.encode(character + "a" + character));
    const want = spaces.has(c) ? "a" : character + "a" + character;
    if (decodeWords(numbers, vocabulary) !== want) wrong.push("U+" + c.toString(16).toUpperCase().padStart(4, "0"));
  }
  assert.deepEqual(wrong, [], `the strip differs for ${wrong.join(" ")}`);
  return `${space.length} characters stripped in all of Unicode, ${[...spaces].filter((c) => c < 0x10000).length} of them in the plane tested`;
});

// ---- run

let failed = 0;
for (const [name, body] of tests) {
  try {
    const note = await body();
    console.log(`ok    ${name}${note ? `  (${note})` : ""}`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}\n      ${String(error.message).split("\n").join("\n      ")}`);
  }
}
console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`);
process.exit(failed ? 1 : 0);
