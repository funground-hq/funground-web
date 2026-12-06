// The models worker (stories S-232, S-233, S-234, docs/design/Web_Runner_Note.md in funground): finds a body, a hand or the outline of a
// person in a picture, the words in a phrase of sound, the name of a sound, the vector of a picture and the scores of a doodle, with
// onnxruntime-web, so that ml.pose(cam), ml.hand(cam), ml.person(cam), ml.words(mic), ml.sound(mic), ml.teach, ml.guess and
// ml.doodle work in a page.
//
// worker.js (the one that runs Python) starts this worker the first time a sketch asks for a model. Inference takes tens of
// milliseconds and runs here, beside the sketch, so it never holds up the sketch's step. Messages are like worker.js's.
//
//   worker.js -> here
//     init   {onnxruntimeUrl, tableUrl, glueUrl, ask}   where onnxruntime-web is (a folder), the table of model files (models.json) and
//                                                  models-glue.js; with `ask` (S-364, D-184 b) a model the browser has not stored is not
//                                                  downloaded until an `allow` for its task comes: its frames and phrases wait, unanswered
//     allow  {task}                                the learner said yes to this task's download: it starts, and the waiting work goes on
//     frame  {task, key, pixels, width, height, moving}   find the "pose", "hand" or "person" in these RGBA bytes (an ArrayBuffer, transferred);
//                                                  `key` is the source they came from; `moving` is true for a camera's frame, false for a still
//                                                  picture: only a camera's body is followed and steadied (S-328, as funground-ml does). For "picture_mobilenet" and "picture_dinov2" (S-235)
//                                                  the pixels are one picture to turn into a vector, and `key` is a job number, not a
//                                                  source: many may be in flight, each is answered, in order
//     phrase {task, key, rate, samples}            hear the "words" in this phrase, or name the "sound" in this window: `samples` is an
//                                                  ArrayBuffer of float32 (mono, -1 to 1, transferred), `rate` how many a second; `key` is
//                                                  the source they came from
//     close  {}                                    the run ended: forget every source and the work waiting for an `allow` (the
//                                                  loaded models stay, and so does every yes)
//
//   here -> worker.js
//     result      {task, key, points, score, width, height, scores}   "pose" and "hand": `points` is a Float64Array x0, y0, x1, y1, ... in
//                                                  the picture's pixels (its buffer is transferred), or null when nobody is there; `scores` (the
//                                                  pose only, else null) is a Float64Array of how sure the model is of each point, 0 to 1
//                                                  (S-328; its buffer is transferred)
//     result      {task, key, mask, maskWidth, maskHeight, width, height}   "person": `mask` is a Uint8Array of the mask's own
//                                                  size (256 x 256, its buffer is transferred): 0 is not the person, 255 is
//     result      {task: "words", key, text, score}   the words heard ("" for none) and the mean probability of the pieces chosen
//     result      {task: "sound", key, scores}      the 521 scores of the sound model, a Float32Array (its buffer is transferred): the mean
//                                                  over the windows of the sound. The names are chosen in Python, not here
//     result      {task: "doodle", key, scores, drawing}   the doodle model's 15 scores for the picture, a Float32Array (its buffer
//                                                  is transferred), or 15 zeros when nothing is drawn (S-414). The answer is chosen in Python.
//                                                  `drawing` is the 28 x 28 the model read, a Float32Array (transferred), or null
//                                                  when nothing is drawn: guess.drawing in Python (spike 39)
//     result      {task: "doodle_shape", key, scores, drawing}   the same for the shape model: 9 scores (spike 39, twist 3)
//     result      {task, key, vector}                  "picture_mobilenet" and "picture_dinov2": the picture's vector, 1,280 or 384 numbers made
//                                                  1 long, a Float32Array (its buffer is transferred); `key` is the job number sent
//     say         {text}                           one line for the learner's output (the first download)
//     model       {task, word, state, done, total, reason}   where a model is, for a page's status line: `word` is the learner's word
//                                                  for it ("hand"). `state` is "asking" (with `ask`: the files are not stored, `total` bytes would be
//                                                  downloaded; nothing is fetched until `allow`), "downloading" (`done` of `total` bytes, at most four times a
//                                                  second), "starting" (the files are here, the sessions are being made: seconds), "ready", or
//                                                  "failed" (`reason` is the same sentence `unavailable` carries)
//     unavailable {task, reason}                   the task cannot run (no connection for the download, a file that fails
//                                                  its check, ...): one plain sentence
//
// onnxruntime-web comes from a CDN at one exact version (worker.js has it), the .wasm build only. It sends nothing anywhere:
// the loader fetches its own .wasm file and nothing else (S-232 checked the source of the pinned version).
//
// The model files. models.json is made by tools/build_runtime.py from funground-ml's own table (ml/funground_ml/_models.py), so
// the addresses, sizes and SHA-256 values here are the desktop's. A file is downloaded once, checked with crypto.subtle, and
// kept in Cache Storage; later runs read the copy and download nothing, offline too. A kept copy is checked again when read:
// one that fails is downloaded again.

const CACHE = "funground-models-v1";
const PICTURES = ["picture_mobilenet", "picture_dinov2"];     // the tasks that give a vector, not points
const post = (message, transfer = []) => postMessage(message, transfer);

let settings = null;                  // {onnxruntimeUrl, tableUrl, glueUrl}
let loaded = null;                    // Promise of {ort, glue, table}: the library, started on the first frame
const tasks = new Map();              // task -> Promise of the task's files (two sessions for "pose" and "hand", one for "person", two sessions and the token table for "words")
const finders = new Map();            // "task:key" -> that source's finder (it keeps the region to reuse or follow, and the filters that steady a body)
const pictures = new Map();           // task -> that picture model, made once (it keeps nothing between pictures)
let queue = Promise.resolve();        // frames are worked on one at a time, in the order they came
const allowed = new Set();            // the tasks whose download the learner said yes to (with `ask`), for as long as this worker lives
const held = new Map();               // task -> the frames and phrases waiting for that yes, in the order they came

function init(message) {
  settings = message;
}

function close() {
  finders.clear();
  held.clear();                       // the work of a run that ended; a new run asks again
  whisper = null;
  yamnet = null;
}

// ---- loading

function library() {
  loaded ??= (async () => {
    const [ort, glue, table] = await Promise.all([
      import(settings.onnxruntimeUrl + "ort.wasm.mjs"),
      import(settings.glueUrl),
      fetch(settings.tableUrl).then((response) => response.json()),
    ]);
    says = table.says ?? {};
    ort.env.wasm.wasmPaths = settings.onnxruntimeUrl;     // the .wasm file beside the library
    ort.env.logLevel = "error";
    return { ort, glue, table };
  })();
  loaded.catch(() => { loaded = null; });                 // a failure is reported by the frame that met it; the next may try again
  return loaded;
}

// ---- the model files

const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function isGood(bytes, model) {
  return bytes.byteLength === model.size && hex(await crypto.subtle.digest("SHA-256", bytes)) === model.sha256;
}

const megabytes = (size) => Math.max(1, Math.round(size / 1e6));
let says = {};                        // models.json's "says": the word a learner knows a task by ("picture" for both picture models)
const call = (task) => (PICTURES.includes(task) ? "teach" : task);         // the call a learner made: ml.teach() for both picture models
const words = (name) => name.replace(/_/g, " ");
const label = (name) => (says[name] ? `${says[name]} model` : words(name));

function short(reason) {
  const text = String(reason?.message ?? reason).trim();
  return (text || "unknown error").slice(0, 80);
}

const PROGRESS_MS = 250;              // a download reports at most four times a second

/** What a page shows of a model's wait: `word` is the learner's word for the task. */
function report(task, state, fields = {}) {
  post({ type: "model", task, word: says[task] ?? task, state, ...fields });
}

/** The body of a response as one buffer. `progress(n)` is told how many bytes came in this step. */
async function readBody(response, progress) {
  const chunks = [];
  let length = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
    progress(value.byteLength);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes.buffer;
}

/** The bytes of a model file: the checked copy in Cache Storage, or a download (checked, then kept). `progress(n)` hears the bytes downloaded. */
async function modelBytes(model, cache, task, progress) {
  const kept = await cache.match(model.url);
  if (kept) {
    const bytes = await kept.arrayBuffer();
    if (await isGood(bytes, model)) return bytes;
    await cache.delete(model.url);                        // a damaged copy is not used again
  }
  let response;
  try {
    response = await fetch(model.url, { credentials: "omit" });
  } catch (error) {
    throw new Error(`ml.${call(task)}(): could not download the ${label(model.name)} from huggingface.co (${short(error)}). Run the sketch once while online; after that the browser keeps a copy.`);
  }
  if (!response.ok) throw new Error(`ml.${call(task)}(): could not download '${model.url}' (the site answered ${response.status}).`);
  const bytes = await readBody(response, progress);
  if (!(await isGood(bytes, model))) {
    throw new Error(`ml.${call(task)}(): the file downloaded for the ${label(model.name)} is not the one funground expects (its checksum is different), so it was not kept. Try again. If it keeps happening, tell the funground team.`);
  }
  await cache.put(model.url, new Response(bytes.slice(0), { headers: { "Content-Type": "application/octet-stream" } }));
  return bytes;
}

const modelsOf = (table, task) => table.tasks[task].map((name) => ({ name, ...table.models[name] }));

/** The models of this list that Cache Storage has no copy of. */
async function notStored(models, cache) {
  const missing = [];
  for (const model of models) if (!(await cache.match(model.url))) missing.push(model);
  return missing;
}

/** With `ask`: the bytes this task would download before it can run, or 0 when it may go on (its files are stored, it is
 *  already loading, or the learner said yes). */
async function toAsk(task) {
  if (!settings.ask || allowed.has(task) || tasks.has(task)) return 0;
  const { table } = await library();
  const missing = await notStored(modelsOf(table, task), await caches.open(CACHE));
  return missing.reduce((sum, model) => sum + model.size, 0);
}

/** The files of a task, in the order of models.json: an ONNX file becomes a session (a detector and a landmark model, the one model
 *  of "person", the encoder and decoder of "words"), a JSON file (the words' token table) is parsed. The first
 *  time a file has to be downloaded, one line says so, as the desktop's does. */
function sessionsFor(task) {
  if (!tasks.has(task)) {
    const made = (async () => {
      const { ort, table } = await library();
      const models = modelsOf(table, task);
      const cache = await caches.open(CACHE);
      const missing = await notStored(models, cache);
      const total = missing.reduce((sum, model) => sum + model.size, 0);
      let done = 0;
      let reported = 0;
      const progress = (count) => {
        done += count;
        const now = performance.now();
        if (now - reported >= PROGRESS_MS) {
          reported = now;
          report(task, "downloading", { done, total });
        }
      };
      if (missing.length) {
        post({ type: "say", text: `Downloading the ${says[task] ?? task} model, ${megabytes(total)} MB, once. After that the browser keeps a copy.` });
        report(task, "downloading", { done, total });
      }
      const files = [];
      for (const model of models) files.push(await modelBytes(model, cache, task, progress));
      if (missing.length) report(task, "downloading", { done, total });            // the last one, whatever the pace
      report(task, "starting");
      const sessions = [];
      for (const [index, model] of models.entries()) {
        const bytes = files[index];
        sessions.push(model.file.endsWith(".json")
          ? JSON.parse(new TextDecoder().decode(bytes))
          : await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ["wasm"], graphOptimizationLevel: "all" }));
      }
      report(task, "ready");
      return sessions;
    })();
    made.catch(() => tasks.delete(task));                 // the next frame may try again
    tasks.set(task, made);
  }
  return tasks.get(task);
}

// ---- finding

async function find({ task, key, pixels, width, height, moving = false }) {
  if (PICTURES.includes(task)) return vector({ task, key, pixels, width, height });
  if (task === "doodle") return doodle({ task, key, pixels, width, height });
  if (task === "doodle_shape") return doodleShape({ task, key, pixels, width, height });       // spike 39, twist 3: the shape model of ml.doodle_shape
  try {
    const { ort, glue } = await library();
    const sessions = await sessionsFor(task);
    const id = `${task}:${key}`;
    if (!finders.has(id)) finders.set(id, glue.createFinder(task, ort, sessions));
    const found = await finders.get(id).find({ rgba: new Uint8Array(pixels), width, height }, moving === true);
    if (task === "person") {
      const { mask, maskWidth, maskHeight } = found;
      post({ type: "result", task, key, mask, maskWidth, maskHeight, width, height }, [mask.buffer]);
      return;
    }
    const points = found === null ? null : found.points;
    const scores = found?.scores ?? null;                 // the pose model's, one for each point; a hand has none
    post({ type: "result", task, key, points, score: found === null ? 0 : found.score, width, height, scores },
      [...(points ? [points.buffer] : []), ...(scores ? [scores.buffer] : [])]);
  } catch (error) {
    unavailable(task, error);
  }
}

/** A picture's vector, for ml.teach and ml.guess. The job number `key` comes back with the answer. */
async function vector({ task, key, pixels, width, height }) {
  try {
    const { ort, glue } = await library();
    const files = await sessionsFor(task);
    if (!pictures.has(task)) pictures.set(task, glue.createPicture(ort, files, task));
    const numbers = await pictures.get(task).vector({ rgba: new Uint8Array(pixels), width, height });
    post({ type: "result", task, key, vector: numbers }, [numbers.buffer]);
  } catch (error) {
    unavailable(task, error);
  }
}

/** A doodle's 15 scores, for ml.doodle. The model keeps nothing between pictures. */
let doodler = null;

async function doodle({ task, key, pixels, width, height }) {
  try {
    const { ort, glue } = await library();
    doodler ??= glue.createDoodle(ort, await sessionsFor(task));
    const { scores, drawing } = await doodler.read({ rgba: new Uint8Array(pixels), width, height });
    post({ type: "result", task, key, scores, drawing }, [scores.buffer, ...(drawing ? [drawing.buffer] : [])]);
  } catch (error) {
    unavailable(task, error);
  }
}

/** Spike 39, twist 3: a picture's 9 shape scores, for ml.doodle_shape. */
let shaper = null;

async function doodleShape({ task, key, pixels, width, height }) {
  try {
    const { ort, glue } = await library();
    shaper ??= glue.createDoodleShape(ort, await sessionsFor(task));
    const { scores, drawing } = await shaper.read({ rgba: new Uint8Array(pixels), width, height });
    post({ type: "result", task, key, scores, drawing }, [scores.buffer, ...(drawing ? [drawing.buffer] : [])]);
  } catch (error) {
    unavailable(task, error);
  }
}

// ---- hearing

let whisper = null;                   // Whisper, made once; it keeps nothing between phrases
let yamnet = null;                    // YAMNet, made once; the same

async function hear({ task, key, rate, samples }) {
  try {
    const { ort, glue } = await library();
    const files = await sessionsFor(task);
    if (task === "sound") {
      yamnet ??= glue.createSound(ort, files);
      const scores = await yamnet.classify(new Float32Array(samples), rate);
      post({ type: "result", task, key, scores }, [scores.buffer]);
      return;
    }
    whisper ??= glue.createWords(ort, files.slice(0, 2), files[2]);
    const { text, score } = await whisper.transcribe(new Float32Array(samples), rate);
    post({ type: "result", task, key, text, score });
  } catch (error) {
    unavailable(task, error);
  }
}

// Our own sentences ("ml.pose(): ...") are for the learner as they are; anything else (the library failed to load, a model
// file would not open) is made into one.
function errorSentence(task, error) {
  const text = String(error?.message ?? error);
  return text.startsWith(`ml.${call(task)}()`) ? text : `ml.${call(task)}(): the browser could not run the ${says[task] ?? task} model (${short(error)}).`;
}

function unavailable(task, error) {
  const reason = errorSentence(task, error);
  post({ type: "unavailable", task, reason });
  report(task, "failed", { reason });
}

// ---- asking first (S-364, D-184 b)

// Work for a task whose files are not stored waits in `held` until the learner says yes; the first of it asks the page, once.
// Nothing comes back for it meanwhile, so funground sends no more for that source and the model gives None, as it does while a
// download runs. Other tasks go on.
function take(message, work) {
  queue = queue.then(async () => {
    const { task } = message;
    if (held.has(task)) return void held.get(task).push(message);
    let total = 0;
    try {
      total = await toAsk(task);
    } catch (error) {
      return unavailable(task, error);    // models.json or Cache Storage could not be read
    }
    if (total === 0) return work(message);
    held.set(task, [message]);
    report(task, "asking", { done: 0, total });
  });
}

function allow({ task }) {
  allowed.add(task);
  const waiting = held.get(task) ?? [];
  held.delete(task);
  for (const message of waiting) take(message, message.type === "phrase" ? hear : find);
}

const handlers = {
  init,
  close,
  allow,
  frame: (message) => take(message, find),
  phrase: (message) => take(message, hear),
};

self.onmessage = (e) => handlers[e.data.type](e.data);
