// The funground browser runner, worker side (story S-153, docs/design/Web_Runner_Note.md in funground).
//
// A module worker that runs one learner's file with Pyodide and funground's host API (funground.web.Session).
// The page drives it; every message has a `type`.
//
//   page -> worker
//     init   {runtimeUrl?, pyodideUrl?, onnxruntimeUrl?, modelsScripts?, packages?, install?}   load Pyodide and install everything; answers `ready`.
//                                           `onnxruntimeUrl` is the folder onnxruntime-web loads from (default below); `modelsScripts`
//                                           is {worker, glue}, the addresses of models-worker.js and models-glue.js. `packages` (S-274):
//                                           left out or ["funground"] installs funground; [] loads Pyodide alone (see "Pyodide alone").
//                                           Pyodide packages and host wheels in `packages` are the host's (S-276, see "The host's packages");
//                                           `install` is "on import" (default) or "at start". With `askModels` (S-364) a model the
//                                           browser has not stored waits for `allow-model` before it downloads (see "models")
//     run    {source, filename, width, height, scale, files, seed?, stdin?}   start the file; answers `started`. `files` maps a path
//                                           to bytes: data beside the sketch, and other .py files it may import. `stdin` (S-272)
//                                           is a list of strings, the lines input() and sys.stdin read in order
//     step   {now}                          one display frame, `now` in seconds; answers `stepped`
//     event  {kind, x, y, button, key, keyCode, delta}   one input event (funground's InputEvent vocabulary)
//     microphone {samples}                  a Float32Array of mono samples (-1 to 1, 44 100 Hz) the microphone heard
//     camera {pixels, width, height}        one camera frame: RGBA bytes (a Uint8ClampedArray whose buffer is transferred)
//     camera-unavailable {reason}           the page could not open the camera; funground prints one line with the reason
//     allow-model {task}                    with `askModels`: the learner said yes to this model's download (a `model` message
//                                           with state "asking" asked); its files download and the sketch's requests are answered
//     keep   {id, note}                     run funground's f.keep(note) for the run (S-226): studio/NNN.png, .py and .json in the
//                                           run's folder, written before the answer; answers `kept`
//     check  {source, filename, stdin?, files, tests}   run the file as plain Python, then each test (S-273, D-141 a); answers
//                                           `checked`. `tests` is a list of {name, code}; `code` is Python that sees the file's
//                                           names, `output` (what the file printed) and `source`. Not a sketch: no Session
//     stop                                  end the run (the sketch's finish() runs), so the worker can run another file;
//                                           answers `stopped`. Used by runner.js's `reuse` option (D-083)
//     serial {action, ...}                  a USB board (S-343): the page's status, or bytes the board sent; see serial.js.
//                                           `run` carries the page's last status as `board`; `init` has `serialScript`, serial.js's address
//
//   (worker -> page `serial` {action: "open" | "write" | "close", ...}: a sketch's stand-in for pyserial wants the board; serial.js)
//
//   worker -> page
//     ready    {versions, capabilities, timings, resources, fonts}   everything is installed and checked; capabilities is
//                                           CAPABILITIES (S-275); fonts is "on open" (S-211: each font is fetched when funground first opens it)
//     started  {width, height, running}         the file ran; the canvas size it asked for (logical pixels). Pyodide alone:
//                                               the size `run` was given, and running is false
//     frame    {pixels, width, height}          RGBA bytes (physical pixels); the ArrayBuffer is transferred
//     stepped  {running}                        the step is done; false when the sketch has ended
//     output   {stream, text}                   one line of print() ("stdout") or of an error ("stderr"), without its newline; or
//                                               text with no newline yet, sent when input() reads or the run ends (S-272)
//     error    {message}                        the file or the setup failed (message is a Python traceback)
//     sound    {command, voice, fields, samples} a sound command for Web Audio (funground/platform/browser_audio.py has the
//                                               list); `samples` is a Float32Array whose buffer is transferred, for "load" only
//     microphone {command}                      "start", "stop" or "close": the sketch wants the microphone listened to or let go
//     camera   {command, fields}                "start" {width, height}, "stop" or "close": the sketch wants camera frames at that
//                                               size, or lets the camera go (camera.js)
//     checked  {tests, output, error}           the answer to `check`: `tests` is [{name, passed, message}] in order (message is ""
//                                           when passed); `output` is what the file printed; `error` is the file's traceback
//                                           (then `tests` is []) or null
//     stopped  {}                               the run asked to stop has ended; the worker is ready for another `run`
//     (the models worker, models-worker.js, is started by this worker, not by the page: see Models below)
//     kept     {id, ok, base?, files?, reason?}  the answer to `keep`: `files` names the files it wrote (each also sent as a
//                                               `file` message just before this one); `ok: false` with a plain `reason` when
//                                               there is no run to keep (it was stopped, or has ended)
//     file     {name, bytes, type}              a file the sketch wrote in its folder (S-212): new or changed since the run began,
//                                               or one the page passed in `files` that the sketch then rewrote (S-221); `bytes` is an ArrayBuffer (transferred), `type`
//                                               its MIME type. Sent after the step (or the script, or the stop) that wrote it, and
//                                               before that step's `stepped`
//
// A sketch that never returns (`while True:`) cannot answer `stop`: the page ends such a run by terminating the worker.
// A sketch that ends by itself finishes normally and says `stepped {running: false}`.
//
// Frames. funground hands over each finished frame as the Cairo surface's bytes (BGRA, premultiplied) in a view
// valid only during the call. We copy it once, into a fresh buffer, converting to the RGBA, straight-alpha bytes
// that ImageData wants, and transfer that buffer. Converting here, not on the page, keeps the page's thread free,
// and the copy has to happen anyway because the view dies when the call returns.
//
// Sound. funground makes every sound itself and keeps its own clock; the only thing it asks of a device is to play,
// stop and pause a buffer (platform/browser_audio.py). Each such request leaves as a `sound` message; the page plays
// the buffers with Web Audio (audio.js). A sound's samples travel once, with its first play. pygame is not loaded.
// The microphone is the reverse: the page's AudioWorklet posts chunks, and they go into the ring buffer that the
// desktop's microphone code fills, so level(), pitch() and the rest are unchanged. The camera is the same way round:
// the page sends frames, and funground keeps the latest for the sketch's next draw().
//
// Models (S-232, S-233). ml.pose(cam), ml.hand(cam) and ml.person(cam) find a body, a hand or the outline of a person with the
// same ONNX files as the desktop, run by onnxruntime-web. That takes tens of milliseconds, so it runs in a worker of its own (models-worker.js), started here the
// first time the sketch asks, and never inside the sketch's step. funground's Session is given `postModelsRequest`; a picture
// goes out with its buffer transferred, and at most one is in flight for each source and task (funground drops the others). The
// models worker answers with a message, which this worker handles between two steps, so a result never appears in the middle
// of a frame: it is pushed into the Session (`push_models` for points, `push_models_mask` for the person's mask), and the
// sketch's next ml.pose() call reads it. The answer is therefore the newest result the browser has, and may be one frame behind
// (contract ML3). A request says whether the picture is a camera's frame (`moving`): the models worker then follows and steadies the body from
// one frame to the next (S-328), and a pose answer carries the model's score for each point, which `push_models` hands on as a tuple
// (body.scores). The mask comes as bytes of the mask's own size (256 x 256); funground (Cairo, in C) stretches it over the picture.
// ml.words(mic) (S-234) is the same road for sound: a phrase goes out as float32 bytes (`phrase`), the words come back (`push_models_words`).
// ml.sound(mic) (S-250) sends a window of sound the same way (about twice a second) and gets the model's 521 scores back as float32 bytes
// (`push_models_sound`); the names are chosen in Python.
// ml.teach and ml.guess (S-235) turn a picture into a vector (1,280 or 384 numbers) with the task "picture_mobilenet" or "picture_dinov2". The
// request is the same as a picture's, but its `key` is a job number, and many jobs may be in flight: each is answered, in order. The
// vector comes back as a Float32Array (`push_models_vector`).

const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/";
// What this runner can do, as words a host can look for in `ready` before it sends work (S-275, D-142 a). A word is added
// by the story that ships it and never removed within a version line; tools/test_runner.py fails unless every word has
// passing checks named after it ("stdin: ...").
const CAPABILITIES = ["run", "stop", "stdin", "check", "packages"];

const PYODIDE_PACKAGES = ["micropip", "fonttools"];     // from the Pyodide distribution, for every run
// onnxruntime-web, from jsDelivr at one exact version (the newest that was at least two weeks old when it was pinned: S-232, 2 November 2026).
// The folder holds ort.wasm.mjs (the library, wasm only) and the .wasm file it loads. The runner's `onnxruntimeUrl` option replaces it.
const ONNXRUNTIME = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/";

// Packages only some sketches need, loaded by run() when the file calls one of the functions listed (a call is a
// name followed by "(", so `f.get(x, y)` counts and `get` alone does not). Python imports cannot wait for a
// download, so the decision is made from the source before it runs; a function missing here fails with "No module
// named 'pygame'", which tools/check_on_demand.py catches. Why each group needs its packages:
//   pictures: funground.imaging decodes and changes pictures with pygame-ce; Pillow does its filters faster.
//   sound:    none. Under the runner funground plays through the page (see Sound above), so no sound function needs
//             pygame-ce. `spectrogram` is a picture (it makes one with load_pixels), so it is in the first group.
//   gifs:     funground writes a GIF with Pillow (export/motion.py), importing it when the save runs: `save_gif(...)`, or
//             `save("x.gif")`, where the file name is the signal and not the call (`contains`). An MP4 needs ffmpeg, which a
//             browser does not have: saving one raises funground's own "cannot find ffmpeg" error.
//   models:   `from funground import ml` imports funground-ml, a pure-Python wheel from our runtime folder (`wheels`, by manifest
//             role). Under the runner it needs no numpy, Pillow or onnxruntime: the models run in the models worker. A sketch
//             is recognised by its import (`matches`, regular expressions), because a call such as pose( is too common a word.
//   solids:   `from funground import solid` imports funground-solid, which needs manifold3d (both wheels from our runtime folder)
//             and numpy (S-451). Its relief() and lithophane() read a picture inside the library, so they need the pictures group's
//             packages though the sketch calls no picture function.
//   physics:  `from funground_physics import World` imports funground-physics (pure Python) on Box2D, which is C compiled for Pyodide, and
//             Box2D calls it through cffi (S-482). 2D needs no numpy. Both wheels come from our runtime folder.
//   circuits: `import funground_circuits` installs funground-circuits (pure Python, from our runtime folder) and loads Repath's
//             WebAssembly, which the circuits are solved by (S-483): `engines` names what `loadEngines` registers as a JS module.
const LINE = String.raw`(?:[^\n#\\]|\\\r?\n)*`;                           // the rest of a line of code, going on after a backslash at its end
const importsLibrary = (name) => [
  new RegExp(String.raw`\bfrom\s+funground\s+import\s+(?:\([^)]*|${LINE})\b${name}\b`),   // from funground import camera, ml    (also in brackets)
  new RegExp(String.raw`\bfrom\s+funground[._]${name}\b`),                              // from funground_physics import World
  new RegExp(String.raw`\bimport\s${LINE}\bfunground[._]${name}\b`),                    // import math, funground_physics as physics
];
const ON_DEMAND = [
  { packages: ["pygame-ce", "pillow"], calls: ["load_image", "load_clip", "get", "load_pixels", "update_pixels", "filter", "apply_filter", "resize", "mask", "remove_color", "remove_background", "outline", "tint", "spectrogram"] },
  { packages: ["pillow"], calls: ["save_gif"], contains: [".gif"] },
  { wheels: ["funground-ml"], matches: importsLibrary("ml") },
  { packages: ["numpy"], wheels: ["manifold3d", "funground-solid"], matches: importsLibrary("solid") },
  { packages: ["pygame-ce", "pillow"], calls: ["relief", "lithophane"] },
  { packages: ["cffi"], wheels: ["box2d-python", "funground-physics"], matches: importsLibrary("physics") },
  { wheels: ["funground-circuits"], engines: ["repath"], matches: importsLibrary("circuits") },
];

// What the sources (the sketch, and the .py files beside it) need: Pyodide packages and wheels of our own, each once.
function neededFor(sources) {
  const packages = new Set(), wheels = new Set(), engines = new Set();
  for (const { packages: pyodide = [], wheels: own = [], engines: wasm = [], calls = [], contains = [], matches = [] } of ON_DEMAND) {
    const wanted = sources.some((source) =>
      (calls.length > 0 && new RegExp(String.raw`\b(${calls.join("|")})\s*\(`).test(source))
      || contains.some((text) => source.includes(text)) || matches.some((pattern) => pattern.test(source)));
    if (wanted) {
      pyodide.forEach((name) => packages.add(name));
      own.forEach((name) => wheels.add(name));
      wasm.forEach((name) => engines.add(name));
    }
  }
  return { packages: [...packages], wheels: [...wheels], engines: [...engines] };
}

let py = null;
let host = null;                        // S-276: the host's packages (prepareHost), or null when `packages` was left out
let withFunground = true;               // false: Pyodide alone (S-274); run() then runs a plain script, never a Session
let fonts = null;                      // {fetchFont, checks} for every Session (fontSupport)
let session = null;
let runtimeFolder = null;               // {url, manifest} of the runtime folder (for wheels installed on demand)
let onnxruntimeUrl = ONNXRUNTIME;
let modelsScripts = null;               // {worker, glue}: where models-worker.js and models-glue.js are
let askModels = false;                  // S-364: a model that is not stored waits for the page's yes
let modelsWorker = null;                // started by the first request for a model
const installed = new Set();            // wheels of our own already installed in this Python
let sketchFile = "sketch.py";
let known = new Map();                  // file name -> "size:modified" for each file of the run's folder already seen or sent

const post = (message, transfer = []) => postMessage(message, transfer);

// Output (S-272). Python writes bytes; each complete line goes to the page as one `output` message, as before. What is left
// without a newline (a prompt, a print(..., end="")) waits here until flushOutput(): before input() reads a line, and when
// a run ends. Pyodide's own line mode cannot do that, because it has no flush (S-271: a last line printed with end="" was lost,
// or, with `reuse`, came out at the front of the next run's output). Python's stdout stays line-buffered with this writer.
function lineWriter(stream) {
  const decoder = new TextDecoder();
  let pending = "";
  return {
    write(bytes) {
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const text of lines) post({ type: "output", stream, text });
      return bytes.length;
    },
    flush() {
      pending += decoder.decode();
      if (pending) post({ type: "output", stream, text: pending });
      pending = "";
    },
  };
}
const writers = { stdout: lineWriter("stdout"), stderr: lineWriter("stderr") };

// Whatever Python still holds, then whatever is waiting here, goes out now.
function flushOutput() {
  if (!py) return;
  py.runPython("import sys\nsys.stdout.flush()\nsys.stderr.flush()");
  writers.stdout.flush();
  writers.stderr.flush();
}

// Input lines (S-272, D-139 a). With `stdin`, input() and sys.stdin read the run's lines in order; Pyodide adds the newline
// that input() takes off. Before each read the output is flushed, so input()'s prompt reaches the page first. When the lines
// run out, input() raises EOFError with one plain sentence (`use_input_lines` in the glue). Without `stdin`, Pyodide's own
// stdin is put back and input() raises one plain sentence (S-279) instead of its OSError [Errno 29].
function setInputLines(stdin) {
  if (stdin === undefined || stdin === null) {
    py.setStdin();
    py.globals.get("use_input_lines")();          // no argument: None in Python (a JS null would arrive as jsnull)
    return;
  }
  if (!Array.isArray(stdin) || stdin.some((line) => typeof line !== "string" || line.includes("\n"))) {
    throw new Error("run(): stdin must be a list of strings, one for each line input() reads, with no newline in them");
  }
  let next = 0;
  // input() has flushed Python's own buffer before it reads (measured, S-272), so only what waits here is sent: no call back into Python
  py.setStdin({ stdin: () => { writers.stdout.flush(); writers.stderr.flush(); return next < stdin.length ? stdin[next++] : null; } });
  py.globals.get("use_input_lines")(stdin.length);
}

// Fonts (S-211, D-114 b). funground's bundled fonts (4.2 MB, 2.4 MB of the wheel) are not in the wheel. Nothing is fetched at
// start-up: the Session is given `fetch_font`, and funground calls it the first time it opens a bundled font (typography.py,
// `_ensure_bundled`) and writes the bytes to its fonts folder. So a sketch that draws no text fetches no font, and one that
// draws text fetches only the fonts it uses (the Noto fallbacks only for emoji, symbols or Devanagari). Nothing here lists
// names: the manifest lists every file of funground/fonts, and funground decides what it opens. Design: RESULTS.md, section 5.
//
// The request is a synchronous XMLHttpRequest (allowed in a worker, and Python waits for the answer). The browser decodes a
// compressed answer (GitHub Pages compresses fonts), so this works on every host. funground checks the bytes against the
// manifest's size and SHA-256 (`fonts`) and raises one clear error if they differ.
function fontSupport(manifest, runtime) {
  const fonts = manifest.files.filter((f) => f.role === "font");
  const urls = new Map(fonts.map((f) => [f.font, new URL(f.name, runtime).href]));
  const checks = Object.fromEntries(fonts.map((f) => [f.font, { size: f.size, sha256: f.sha256 }]));
  const fetchFont = (name) => {
    const request = new XMLHttpRequest();
    request.open("GET", urls.get(name), false);
    request.responseType = "arraybuffer";
    request.send();
    if (request.status !== 200) throw new Error(`font ${name}: HTTP ${request.status}`);
    return new Uint8Array(request.response);
  };
  return { fetchFont, checks };
}

// Fonts from the web (S-230, D-119): `f.load_font("https://...")` calls this the first time, then funground keeps the copy in
// fonts/ beside the sketch with fonts/sources.json. Both are new files, so sendNewFiles passes them to the page, My files keeps
// them, and the next run is given them back: it reads no network. The same synchronous request as fetchFont; the font's site
// must allow the request (CORS), and funground turns a failure into one plain sentence (web.py, `_checked_url_fetcher`).
function fetchUrl(address) {
  const request = new XMLHttpRequest();
  request.open("GET", address, false);
  request.responseType = "arraybuffer";
  request.send();
  if (request.status !== 200) throw new Error(`HTTP ${request.status}`);
  return new Uint8Array(request.response);
}

// ---- setup

// Pyodide alone (S-274, D-140 a, D-144 e). `packages` is what the host asked for: left out or ["funground"] is today's start; []
// is Pyodide and nothing else (S-271: 6.24 MB and 4.3 s cold, against 10.34 MB and 7.3 s). runner.js has checked the value.
//
// funground is implicit wherever it is loaded (the maintainer, 12 Nov): when it is listed it is installed here, at start, never
// when a file imports it. The source cannot say for sure whether a file needs it (a file that defines draw() and never calls
// run() still runs as a sketch, D-088), and an implicit library is there before the first line runs. And when it is loaded
// every file goes through its Session. There is no plain-script path in a runner that has funground; a runner
// without it has nothing but the plain path (plainRun). The two never mix in one worker.
async function init({ runtimeUrl, pyodideUrl = PYODIDE, onnxruntimeUrl: onnxruntimeOption, modelsScripts: scripts, serialScript: serialAddress, packages, install = "on import", interrupt, askModels: ask = false }) {
  askModels = ask === true;
  serialScript = serialAddress ?? new URL("serial.js", import.meta.url).href;
  withFunground = packages === undefined || packages.includes("funground");
  const runtime = new URL(runtimeUrl ?? "runtime/", import.meta.url);
  onnxruntimeUrl = onnxruntimeOption ?? ONNXRUNTIME;
  modelsScripts = scripts ?? { worker: new URL("models-worker.js", import.meta.url).href, glue: new URL("models-glue.js", import.meta.url).href };
  const timings = {};
  let t = performance.now();
  const lap = (name) => { timings[name] = Math.round(performance.now() - t); t = performance.now(); console.debug(`runner: ${name} ${timings[name]} ms`); };

  const { loadPyodide } = await import(pyodideUrl + "pyodide.mjs");
  py = await loadPyodide({
    indexURL: pyodideUrl,
    env: { SDL_VIDEODRIVER: "dummy", FUNGROUND_HEADLESS: "1", PYGAME_HIDE_SUPPORT_PROMPT: "1" },
  });
  if (interrupt) {                                                         // an isolated page: Stop can interrupt Python (see runner.js)
    interruptFlags = new Int8Array(interrupt);
    py.setInterruptBuffer(interruptFlags);
  }
  py.setStdout({ write: writers.stdout.write });
  py.setStderr({ write: writers.stderr.write });
  if (packages !== undefined) await prepareHost(packages, install, pyodideUrl);                // an unknown name stops the start here
  lap("pyodide");

  if (!withFunground) {
    // The glue imports only Python's own library, so it runs as it is. Nothing else is fetched: no micropip, no fonttools, no manifest.
    py.runPython(PYTHON_GLUE, { filename: "<runner>" });
    configureOffer();
    const versions = { python: py.globals.get("python_version")(), pyodide: py.version };
    await loadHostAtStart(versions);
    lap("glue");
    const resources = performance.getEntriesByType("resource").map((e) => ({ name: e.name, bytes: e.encodedBodySize, transfer: e.transferSize }));
    return post({ type: "ready", versions, capabilities: CAPABILITIES, timings, resources, fonts: "none" });
  }

  const manifest = await (await fetch(new URL("manifest.json", runtime))).json();
  const wheelUrls = (role) => manifest.files.filter((f) => f.role === role).map((f) => new URL(f.name, runtime).href);
  await py.loadPackage(PYODIDE_PACKAGES, { messageCallback: console.log, errorCallback: console.error });   // not the learner's output
  lap("packages");

  // funground's dependencies, each from where it is found: the C-extension wheels (pycairo, uharfbuzz, skia-pathops) from
  // our own runtime folder, fonttools from Pyodide, svgelements and pypdf from the runtime folder too (role "dependency",
  // pinned by tools/build_runtime.py since S-277; only a runtime built before that falls back to PyPI), pygame-ce on demand
  // (ON_DEMAND).
  // So funground itself is installed without dependencies: with them, micropip would fetch pygame-ce for every run.
  py.globals.set("c_wheels", wheelUrls("c-extension"));
  py.globals.set("dependency_wheels", wheelUrls("dependency"));
  py.globals.set("funground_wheel", wheelUrls("funground")[0]);
  await py.runPythonAsync(`
import micropip
await micropip.install(list(c_wheels), deps=False)
if dependency_wheels:
    await micropip.install(list(dependency_wheels), deps=False)
else:
    await micropip.install(["svgelements>=1.9", "pypdf>=5"])
await micropip.install(funground_wheel, deps=False)
`);
  fonts = fontSupport(manifest, runtime);
  runtimeFolder = { url: runtime, manifest };
  lap("wheels");

  py.runPython(PYTHON_GLUE, { filename: "<runner>" });                   // its frames are taken out of a learner's traceback (fail)
  configureOffer();
  const versions = py.globals.get("check_real_libraries")().toJs({ dict_converter: Object.fromEntries });
  await loadHostAtStart(versions);
  lap("check");
  py.globals.get("warm_up")();                                           // before "ready": see warm_up in the glue (S-432)
  lap("warm-up");

  const resources = performance.getEntriesByType("resource").map((e) => ({ name: e.name, bytes: e.encodedBodySize, transfer: e.transferSize }));
  post({ type: "ready", versions, capabilities: CAPABILITIES, timings, resources, fonts: "on open" });
}

// ---- the host's packages (S-276, D-144 e)

// `packages` lists what learners' code may load, and `install` says when. An entry is "funground" (implicit, see init), a Pyodide
// package by its name in Pyodide's lock file, or a host wheel {name, url, sha256, imports?}. Nothing else is fetched: Python's own
// library is there, and an import of anything not listed is left to fail, with a sentence naming what is offered (explain_missing in the
// glue). Spike S-276 (branch spike/s276-packages of this repository) has the measurements behind each choice.
//
// A Pyodide package comes with what the lock file says it depends on. A host wheel comes without dependencies and is never resolved
// by an installer: no micropip, never PyPI (14 ms to unpack against 360 ms through micropip). Its METADATA is read, and every
// requirement it names must already be offered (the host lists it too), or the wheel is refused. The check is conservative: it
// has no evaluator for environment markers, so a requirement with a marker other than `extra` counts as needed.
const normalise = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");             // PEP 503

async function prepareHost(packages, install, pyodideUrl) {
  const lock = await readLock(pyodideUrl);
  const keys = new Map(Object.keys(lock.packages).map((name) => [normalise(name), name]));      // normalised -> the lock's own spelling
  const wheels = packages.filter((entry) => typeof entry === "object");
  const names = packages.filter((entry) => typeof entry === "string" && entry !== "funground");
  const wheelKeys = new Set(wheels.map((entry) => normalise(entry.name)));
  for (const name of names) {
    if (!keys.has(normalise(name))) throw new Error(`"${name}" is not a package Pyodide has, so this page cannot offer it.`);
  }
  const listed = [...new Set(names.map((name) => keys.get(normalise(name))))];
  const allowed = new Set();                                                   // lock names: the listed packages and what they depend on
  const add = (name) => {
    if (allowed.has(name)) return;
    allowed.add(name);
    (lock.packages[name].depends ?? []).forEach((dependency) => keys.has(normalise(dependency)) && add(keys.get(normalise(dependency))));
  };
  listed.forEach(add);
  const imports = new Map();                                                   // a name a learner imports -> what provides it
  for (const name of allowed) for (const imported of lock.packages[name].imports ?? []) imports.set(imported, { wheel: null, name });
  for (const entry of wheels) for (const imported of entry.imports ?? [entry.name.replace(/-/g, "_")]) imports.set(imported.split(".")[0], { wheel: entry, name: entry.name });
  host = {
    install, lock, keys, wheels, wheelKeys, listed, allowed, imports,
    offered: packages.map((entry) => typeof entry === "string" ? entry : entry.name),
    importable: new Set(imports.keys()),
    platformTag: `cp314-cp314-pyemscripten_${lock.info.abi_version}_wasm32`,
    installedWheels: new Set(),
    versions: {},                                                              // name -> version, for what the host's list has loaded
  };
  if (withFunground) host.importable.add("funground");
}

// The lock file Pyodide has already read (its packages and its info); fetched again from the Pyodide folder if this build does not expose it.
async function readLock(pyodideUrl) {
  const api = py._api;
  if (api?.lockfile_packages && api?.lockfile_info) return { packages: api.lockfile_packages, info: api.lockfile_info };
  const lock = await (await fetch(pyodideUrl + "pyodide-lock.json")).json();
  return { packages: lock.packages, info: lock.info };
}

// The glue is told what the host offers, so that a failed import says it (explain_missing).
function configureOffer() {
  if (!host) return;
  py.globals.get("set_offer")(py.toPy(host.offered), py.toPy([...host.importable]), withFunground);
}

// Everything listed, before `ready` (install: "at start"). The packages first, then the wheels, which may need them.
async function loadHostAtStart(versions) {
  if (!host) return;
  if (host.install === "at start") {
    await loadPyodidePackages(host.listed);
    for (const entry of host.wheels) await installHostWheel(entry);
  }
  Object.assign(versions, host.versions);
}

// What these sources import, found by Pyodide's own find_imports (it reads the code and runs none): the listed packages and wheels
// among them are loaded now (install: "on import"). Anything else is left alone, and nothing is fetched for it.
async function loadForSources(sources) {
  if (!host || host.install !== "on import") return;
  const finder = py.pyimport("pyodide.code");
  const wanted = new Set();
  try {
    for (const source of sources) {
      const found = finder.find_imports(source);
      for (const name of found.toJs()) wanted.add(name.split(".")[0]);
      found.destroy();
    }
  } finally {
    finder.destroy();
  }
  const packages = new Set(), wheels = new Set();
  for (const name of wanted) {
    const provider = host.imports.get(name);
    if (!provider) continue;
    if (provider.wheel) wheels.add(provider.wheel);
    else packages.add(provider.name);
  }
  await loadPyodidePackages([...packages]);
  for (const entry of wheels) await installHostWheel(entry);
}

// loadPackage does not throw when the browser cannot fetch a file (spike S-276, finding 4.3): it prints to stderr and carries on. So
// afterwards each package asked for, and each it depends on, is looked for among the loaded ones, and the run fails naming those missing.
async function loadPyodidePackages(names) {
  const wanted = names.filter((name) => !(name in py.loadedPackages));
  if (!wanted.length) return;
  await py.loadPackage(wanted, { messageCallback: console.log, errorCallback: console.error });   // not the learner's output
  const everything = new Set();
  const add = (name) => {
    if (everything.has(name)) return;
    everything.add(name);
    (host.lock.packages[name].depends ?? []).forEach((dependency) => host.keys.has(normalise(dependency)) && add(host.keys.get(normalise(dependency))));
  };
  wanted.forEach(add);
  const missing = [...everything].filter((name) => !(name in py.loadedPackages));
  if (missing.length) throw new Error(`${missing.join(", ")} could not be loaded (the browser could not fetch it).`);
  for (const name of everything) host.versions[name] = host.lock.packages[name].version;           // with what they brought
}

const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

// A host wheel: refused unless its tag is one this Python takes, its SHA-256 is the one the host listed, and every requirement it names
// is offered; then unpacked into site-packages, and the Pyodide packages and wheels it needs are loaded. Each refusal is one sentence
// that says the wheel was not installed.
async function installHostWheel(entry) {
  if (host.installedWheels.has(entry)) return;
  const file = decodeURIComponent(entry.url.split(/[?#]/)[0].split("/").pop());
  const refuse = (why) => new Error(`Refused ${file}: ${why} It was not installed.`);
  const tag = file.replace(/\.whl$/, "").split("-").slice(-3).join("-");
  const taken = ["py3-none-any", "py2.py3-none-any", host.platformTag];
  if (!file.endsWith(".whl")) throw refuse("it is not a .whl file.");
  if (!taken.includes(tag)) throw refuse(`its tag is ${tag}, and this page takes only ${taken.join(", ")}.`);
  let bytes;
  try {
    const response = await fetch(entry.url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new Error(`${file} could not be fetched (${error.message === "Failed to fetch" ? "the browser could not reach it" : error.message}). It was not installed.`);
  }
  if (!globalThis.crypto?.subtle) throw refuse("this page cannot check its SHA-256 (the browser offers that only on https pages and on localhost).");
  const actual = hex(await crypto.subtle.digest("SHA-256", bytes));
  if (actual !== entry.sha256) throw refuse(`its SHA-256 is ${actual}, the host listed ${entry.sha256}.`);
  let metadata;
  try {
    metadata = JSON.parse(py.globals.get("read_wheel_metadata")(bytes));
  } catch (error) {
    throw refuse(`it has no readable METADATA (${String(error.message ?? error).trim().split("\n").pop()}).`);
  }
  const offeredKeys = new Set([...host.allowed].map(normalise).concat([...host.wheelKeys], withFunground ? ["funground"] : []));
  const absent = metadata.requires.filter((name) => !offeredKeys.has(normalise(name)));
  if (absent.length) {
    const list = absent.length === 1 ? absent[0] : `${absent.slice(0, -1).join(", ")} and ${absent[absent.length - 1]}`;
    throw new Error(`${entry.name} needs ${list}, which this page does not offer. Add ${absent.length === 1 ? "it" : "them"} to packages.`);
  }
  host.installedWheels.add(entry);                                             // before its requirements: two wheels may need each other
  await loadPyodidePackages(metadata.requires.map((name) => host.keys.get(normalise(name))).filter((name) => name && host.allowed.has(name)));
  for (const required of host.wheels) {
    if (required !== entry && metadata.requires.some((name) => normalise(name) === normalise(required.name))) await installHostWheel(required);
  }
  py.unpackArchive(bytes, "wheel", { extractDir: py.runPython("import site\nsite.getsitepackages()[0]") });
  py.runPython("import importlib\nimportlib.invalidate_caches()");
  host.versions[entry.name] = metadata.version;
}

// Python side of the worker: a few small functions, kept here so that this file is the whole worker.
const PYTHON_GLUE = `
import contextlib
import importlib
import importlib.util
import io
import json
import linecache
import os
import re
import shutil
import sys
import tempfile
import traceback
import zipfile
from array import array
from email.parser import Parser

sys.dont_write_bytecode = True          # a helper edited and run again is always read from its source
run_folder = None

import builtins
_builtin_input = builtins.input

offer = None                            # S-276: what the host offers ({names, importable, funground}); None when it gave no list

def set_offer(names, importable, with_funground):
    """S-276: the host's list, so that explain_missing can say what the page offers. Names are in the host's order."""
    global offer
    offer = {"names": list(names), "importable": set(importable), "funground": with_funground}

def explain_missing(error):
    """S-276: an import of something the host did not list gives one plain sentence in place of "No module named 'pandas'". The
    exception keeps its traceback, so the learner's own line is the one shown. Left alone: any module Python can find (its own
    library, a file in the run folder, an installed package), a name the host offers (a dynamic import before its package was loaded),
    and every error that is not a ModuleNotFoundError. The error is exact where a search of the source would not be: an import inside a
    function or a string is not a mistake until it runs. In a runner without funground its name keeps S-274's sentence."""
    if offer is None or not isinstance(error, ModuleNotFoundError) or not error.name:
        return
    top = error.name.split(".")[0]
    if top in offer["importable"] or top in sys.modules:
        return
    try:
        if importlib.util.find_spec(top) is not None:
            return
    except (ImportError, ValueError, AttributeError):
        return
    if top == "funground" and not offer["funground"]:
        message = 'This runner was started without funground, so "import funground" cannot work here.'
    else:
        names = offer["names"]
        message = f"This page does not offer {top}. " + (f"It offers: {', '.join(names)}." if names else "It offers Python's own library only.")
    error.msg = message
    error.args = (message,)
    error._PYODIDE_ADDED_NOTE = True       # Pyodide adds a note when the error reaches JavaScript, telling the learner to call micropip or
                                           # loadPackage; this page does not offer that, and the flag is what makes Pyodide skip the note

def guarded(function, *args):
    """S-276: call a Session method; a ModuleNotFoundError it raises goes up explained (explain_missing)."""
    try:
        return function(*args)
    except ModuleNotFoundError as error:
        explain_missing(error)
        raise

def session_start(session, source, filename):
    return guarded(session.start, source, filename)

def session_step(session, now):
    return guarded(session.step, now)

def read_wheel_metadata(data):
    """S-276: a wheel's version and the names it requires, from its *.dist-info/METADATA (the wheel is read in memory, nothing is
    unpacked). A requirement whose marker mentions "extra" is for an option nobody asked for and is skipped; every other requirement
    counts, whatever its marker says: there is no evaluator for the rest, so this errs on the side of refusing. Returns JSON."""
    with zipfile.ZipFile(io.BytesIO(data.to_bytes())) as wheel:
        paths = [name for name in wheel.namelist() if name.endswith(".dist-info/METADATA") and name.count("/") == 1]
        if not paths:
            raise ValueError("no .dist-info/METADATA")
        text = wheel.read(paths[0]).decode("utf-8", "replace")
    fields = Parser().parsestr(text, headersonly=True)
    requires = []
    for line in fields.get_all("Requires-Dist") or []:
        requirement, _, marker = line.partition(";")
        if "extra" in marker:
            continue
        found = re.match(r"\\s*([A-Za-z0-9][A-Za-z0-9._-]*)", requirement)
        if found:
            requires.append(found.group(1))
    return json.dumps({"version": fields.get("Version", ""), "requires": requires})

NO_INPUT_LINES = "Play cannot wait for typing yet. Run this on your computer, or put the answer in the code."

def use_input_lines(count=None):
    """S-272: with count lines given (setInputLines), input() raises one plain sentence when they run out instead of
    CPython's "EOF when reading a line". S-279: with None (no lines given), input() shows its prompt and raises
    RuntimeError with one plain sentence, instead of Pyodide's "OSError: [Errno 29] I/O error"."""
    if count is None:
        def input(prompt=""):
            sys.stdout.write(str(prompt))
            sys.stdout.flush()
            raise RuntimeError(NO_INPUT_LINES)

        builtins.input = input
        return

    def input(prompt=""):
        try:
            return _builtin_input(prompt)
        except EOFError:
            pass
        raise EOFError(f"input() has no more lines to read: this run was given {count}.")

    builtins.input = input

def enter_run_folder():
    """A new folder for this run's files: the working folder, and first on the import path, where "python sketch.py"
    puts the sketch's own folder. The last run's folder is deleted and leaves the path: a reused worker re-runs on every
    pause in typing, and its files (data/ pictures and sounds) live in memory."""
    global run_folder
    if run_folder is not None:
        if run_folder in sys.path:
            sys.path.remove(run_folder)
        os.chdir(tempfile.gettempdir())
        shutil.rmtree(run_folder, ignore_errors=True)
    run_folder = tempfile.mkdtemp()
    os.chdir(run_folder)
    sys.path.insert(0, run_folder)

def run_files():
    """The files in the run's folder as [name, size, modified] (names relative, with "/"), for the page to learn what the
    sketch saved (S-212)."""
    found = []
    for folder, _, names in os.walk(run_folder):
        for name in names:
            path = os.path.join(folder, name)
            info = os.stat(path)
            found.append([os.path.relpath(path, run_folder).replace(os.sep, "/"), info.st_size, info.st_mtime_ns])
    return found

def push_microphone(session, chunk):
    """Hand a Float32Array from the page to the session as an array of floats (to_bytes copies it once)."""
    samples = array("f")
    samples.frombytes(chunk.to_bytes())
    session.push_microphone(samples)

def push_camera(session, pixels, width, height):
    """Hand a camera frame (a Uint8ClampedArray of RGBA) from the page to the session (to_bytes copies it once)."""
    session.push_camera(pixels.to_bytes(), width, height)

def push_models(session, task, key, points, score, width, height, scores=None):
    """Hand a model result from the page to the session: points is a Float64Array x0, y0, x1, y1, ... or None for nobody; scores
    (the pose only) is a Float64Array with how sure the model is of each point, or None (S-328)."""
    flat = sure = None
    if points is not None:
        flat = array("d")
        flat.frombytes(points.to_bytes())
    if scores is not None:
        sure = array("d")
        sure.frombytes(scores.to_bytes())
    session.push_models(task, key, flat, score, width, height, tuple(sure) if sure is not None else None)

def push_models_mask(session, task, key, mask, mask_width, mask_height, width, height):
    """Hand the person's mask from the page to the session: mask is a Uint8Array of mask_width * mask_height bytes (to_bytes copies it once)."""
    session.push_models_mask(task, key, mask.to_bytes(), mask_width, mask_height, width, height)

def push_models_words(session, task, key, text, score):
    """Hand the words heard in a phrase from the page to the session."""
    session.push_models_words(task, key, text, score)

def push_models_sound(session, task, key, scores):
    """Hand the sound model's 521 scores (a Float32Array) from the page to the session, as float32 bytes."""
    session.push_models_sound(task, key, scores.to_bytes())

def push_models_scores(session, task, key, scores, drawing=None):
    """Hand a model's scores (a Float32Array: the doodle model's 15, S-414) from the page to the session, as float32 bytes,
    with the 28 x 28 drawing the doodle model read (a Float32Array, or None when nothing is drawn; spike 39)."""
    session.push_models_scores(task, key, scores.to_bytes(), None if drawing is None else drawing.to_bytes())

def push_models_vector(session, task, key, vector):
    """Hand a picture's vector (a Float32Array, for ml.teach and ml.guess) from the page to the session, as float32 bytes."""
    session.push_models_vector(task, key, vector.to_bytes())

def _bare_assert_sentence(error, label, code):
    """A failed assert with no message: name the test's own line that failed (the innermost frame in the test's code)."""
    line = ""
    frame = error.__traceback__
    while frame is not None:
        if frame.tb_frame.f_code.co_filename == label:
            lines = code.splitlines()
            line = lines[frame.tb_lineno - 1].strip() if 0 < frame.tb_lineno <= len(lines) else ""
        frame = frame.tb_next
    return f"This check failed: {line}" if line else "This check failed."

def _run_one_check(name, code, namespace, output, source):
    """One test (S-273). It gets a shallow copy of the learner's names plus output and source, so a name it sets is not
    seen by the next test (a list it changes in place is: this is not a sandbox). What it prints is thrown away."""
    scope = dict(namespace)
    scope["output"] = output
    scope["source"] = source
    label = f"<check: {name}>"
    sink = io.StringIO()
    try:
        compiled = compile(code, label, "exec")
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            exec(compiled, scope)
    except AssertionError as error:
        return {"name": name, "passed": False, "message": str(error) or _bare_assert_sentence(error, label, code)}
    except (Exception, SystemExit) as error:
        detail = f": {error}" if str(error) else ""
        return {"name": name, "passed": False, "message": f"The check raised {type(error).__name__}{detail}"}
    return {"name": name, "passed": True, "message": ""}

def run_checks(source, filename, names, codes):
    """S-273: run the learner's source as a plain script (not funground's Session) and capture what it prints; then, if it
    did not raise, each test in order. Returns JSON: {tests, output, error}. The learner's source is put in linecache so
    that a traceback shows its lines with the ^ markers, as CPython does."""
    before = set(sys.modules)
    printed = io.StringIO()
    namespace = {"__name__": "__main__", "__file__": filename}
    linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
    error = None
    results = []
    try:
        try:
            compiled = compile(source, filename, "exec")
            with contextlib.redirect_stdout(printed):
                exec(compiled, namespace)
        except SystemExit:
            pass                                    # exit() ends a script; it is not a failure
        except Exception as raised:
            explain_missing(raised)
            # From the learner's file down: the first frame is this function's, so it is left out (a SyntaxError has none below);
            # the runner's own frames (input() when the lines run out) are left out too, as fail() does for a run
            shown = traceback.TracebackException(type(raised), raised, raised.__traceback__.tb_next)
            shown.stack = traceback.StackSummary.from_list([frame for frame in shown.stack if frame.filename != "<runner>"])
            error = "".join(shown.format()).rstrip()
        if error is None:
            output = printed.getvalue()
            results = [_run_one_check(name, code, namespace, output, source) for name, code in zip(names, codes)]
    finally:
        forget_run_modules(before)
    return json.dumps({"tests": results, "output": printed.getvalue(), "error": error})

def forget_run_modules(before):
    """Helpers the file imported from the run folder are forgotten, as a run's are, so an edited helper is read again."""
    for name in set(sys.modules) - before:
        path = getattr(sys.modules[name], "__file__", None) or ""
        if run_folder and path.startswith(run_folder):
            del sys.modules[name]

def python_version():
    return sys.version.split()[0]

def run_plain(source, filename):
    """S-274: a runner without funground runs the file as a plain script, as "python filename" would. What it prints goes out
    through sys.stdout, which the worker streams. If it raises, the error goes up with the file's own frames, which the
    worker's fail() trims to the learner's file.

    A file that imports funground gets one plain sentence in place of ModuleNotFoundError's "No module named 'funground'". This
    catches the error and does not read the source: the error is exact (a source search would miss an import inside a function
    and would find one inside a string or a comment), it names the learner's own line, and it costs nothing when there is none.
    The exception keeps its traceback, so that line is the one shown. S-276: the same for any import the host did not list
    (explain_missing, which also holds the funground sentence)."""
    before = set(sys.modules)
    linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
    try:
        compiled = compile(source, filename, "exec")
        exec(compiled, {"__name__": "__main__", "__file__": filename})
    except SystemExit:
        pass                                        # exit() ends a script; it is not a failure
    except ModuleNotFoundError as error:
        explain_missing(error)
        raise
    finally:
        forget_run_modules(before)

def check_real_libraries():
    """Nothing is stubbed: the three C libraries are compiled extension modules (.so), and funground imports them."""
    versions = {}
    for module in ("cairo._cairo", "uharfbuzz._harfbuzz", "pathops._pathops"):
        loaded = importlib.import_module(module)
        if not loaded.__file__.endswith(".so"):
            raise RuntimeError(f"{module} is not a compiled library: {loaded.__file__}")
        versions[module.split(".")[0]] = loaded.__file__.rsplit("/", 1)[-1]
    import cairo, fontTools, uharfbuzz
    from funground.renderers.cairo2d import CairoRenderer      # the real renderer, which draws with pycairo
    import funground.typography, funground.pathops             # and the real text and path libraries
    versions.update(pycairo=cairo.version, cairo=cairo.cairo_version_string(), fonttools=fontTools.version,
                    uharfbuzz=uharfbuzz.__version__)
    return versions

def warm_up():
    """Start, draw and stop one small sketch that nobody sees. The first sketch of a Python loads the parts of funground that run a
    sketch, which takes seconds (2.5 s on a PC, 9 s on a slow phone), and later sketches start in milliseconds. Done here, the wait
    is part of loading, where the page says so. In the learner's first sketch it could not be stopped in time, so leaving that
    sketch cost a whole new Python (S-432)."""
    from funground.web import Session
    session = Session(16, 16)
    session.start("""import funground as f
def setup():
    f.size(16, 16)
def draw():
    f.background("white")
    f.circle(8, 8, 4)
f.run()
""", "warm_up.py")
    session.step(0.0)
    session.stop()
`;

// ---- a run

// The learner's code to read for imports: the file, and the .py files passed beside it.
function pythonSources(source, files) {
  return [source, ...Object.entries(files ?? {}).filter(([name]) => name.endsWith(".py")).map(([, bytes]) => new TextDecoder().decode(bytes))];
}

// A new run folder with the files the page passed in: beside the sketch, "data/photo.jpg" and "helpers.py" (run and check).
function startRunFolder(files) {
  py.globals.get("enter_run_folder")();                                    // a folder of its own: the file's files, saves and imports
  for (const [name, bytes] of Object.entries(files ?? {})) {
    const folder = name.split("/").slice(0, -1).join("/");
    if (folder) py.FS.mkdirTree(folder);
    py.FS.writeFile(name, new Uint8Array(bytes));
  }
}

let newestRun = 0;                      // goes up with each run and each stop: a run that waited for packages looks whether it is still wanted

async function run({ source, filename, width, height, scale, files, seed, stdin, board: boardStatus }) {
  const thisRun = ++newestRun;
  sketchFile = filename;
  board?.reset();
  setInputLines(stdin);                                                    // this run's lines, or none (a reused worker forgets the last run's)
  known = new Map();
  startRunFolder(files);
  sendNewFiles({ record: true });                                          // what is there now is not the sketch's: only its later writes are sent,
                                                                           // a passed-in file too once the sketch rewrites it (a kept take.gif, S-221)
  const sources = pythonSources(source, files);
  try {
    await loadForSources(sources);                                         // the host's packages the code imports (S-276)
    await boardFor(sources, boardStatus);                                  // `import serial`: the browser's stand-in for pyserial (S-343)
    if (withFunground && thisRun === newestRun) await loadOnDemand(neededFor(sources));
  } catch (error) {
    if (thisRun === newestRun) throw error;
    console.error(error);                                                  // not the next run's error (S-482)
  }
  if (thisRun !== newestRun) return;                                       // stopped, or another run came, during the waits above
  if (!withFunground) return plainRun({ source, filename, width, height });
  const { Session } = py.pyimport("funground.web");
  session = Session(width, height, scale, postFrame, postSound, postMicrophoneRequest, postCameraRequest,
                    fonts.fetchFont, py.toPy(fonts.checks), fetchUrl, postModelsRequest);
  if (seed !== undefined) py.pyimport("funground").random_seed(seed);    // the Session's own sketch: a repeatable run (goldens)
  try {
    if (host) py.globals.get("session_start")(session, source, filename);
    else session.start(source, filename);
  } catch (error) {
    sendNewFiles();
    return fail(error);
  }
  sendNewFiles();                                                          // a script saves while it runs
  if (!session.running) flushOutput();                                     // a script has ended: its last line, even without a newline
  const [canvasWidth, canvasHeight] = session.canvas_size.toJs();
  post({ type: "started", width: canvasWidth, height: canvasHeight, running: session.running });
}

// A run in a runner without funground (S-274): a plain script in the run folder, already made by run() with its `files` and `stdin`.
// print() streams as a funground script's does (the writers above); an error goes through fail(). The answer is `started` with
// the size run() was given and `running: false`, so the page ends the run as it ends a finished script. No ON_DEMAND installs:
// those groups are funground's needs (its pictures, GIFs and models), and there is no funground to need them.
function plainRun({ source, filename, width, height }) {
  try {
    py.globals.get("run_plain")(source, filename);
  } catch (error) {
    sendNewFiles();
    return fail(error);
  }
  sendNewFiles();                                                          // a script saves while it runs
  flushOutput();                                                           // its last line, even without a newline
  post({ type: "started", width, height, running: false });
}

// Check (S-273, D-141 a): the file runs as plain Python and then the tests do, all in run_checks (the glue). Nothing is streamed:
// what the file prints comes back in the answer. A failure of the call itself (a bad `tests`, a bad `stdin`) is the answer's `error`.
// A test that never ends cannot answer: the page ends the worker, as for a sketch stuck in `while True:`.
async function check({ source, filename = "main.py", stdin, files, tests }) {
  const thisRun = ++newestRun;
  sketchFile = filename;
  let answer;
  try {
    if (!Array.isArray(tests) || tests.some((test) => typeof test?.name !== "string" || typeof test?.code !== "string")) {
      throw new Error("check(): tests must be a list of {name, code}, both strings");
    }
    setInputLines(stdin);
    startRunFolder(files);
    await loadForSources(pythonSources(source, files));                    // the host's packages the code imports (S-276)
    if (thisRun !== newestRun) return;                                     // stopped meanwhile: the page has had its answer
    answer = JSON.parse(py.globals.get("run_checks")(source, filename, py.toPy(tests.map((test) => test.name)), py.toPy(tests.map((test) => test.code))));
  } catch (error) {
    if (thisRun !== newestRun) return;                                     // and this error is not the next check's
    answer = { tests: [], output: "", error: String(error.message ?? error) };
  }
  try { flushOutput(); } catch { /* Python itself is broken: the answer says why */ }
  post({ type: "checked", ...answer });
}

// What a sketch needs (neededFor), loaded before it starts. One load at a time: a sketch stopped while it loads leaves its load
// going, and the next sketch's waits for it, so nothing is fetched twice. A download that fails gives the learner one sentence (the
// details are in the console), and the next run tries again. Another kind of thing to load belongs beside installWheels (S-482).
let lastLoad = Promise.resolve();
function loadOnDemand({ packages, wheels, engines }) {
  if (!packages.length && !wheels.length && !engines.length) return undefined;   // most sketches
  wheels.forEach(runtimeFile);                                             // a runtime built without one says so: no download has failed
  engines.forEach((name) => ENGINE_ROLES.forEach((role) => runtimeFile(`${name}-${role}`)));
  const load = lastLoad.then(async () => {
    try {
      await loadDistributionPackages(packages);
      await installWheels(wheels);
      await loadEngines(engines);
    } catch (error) {
      if (causedByStop(error)) throw error;                                // on an isolated page, Stop interrupts an install too
      console.error(error);
      throw new Error("This sketch needs files that could not be downloaded. Check your internet connection, then run it again.");
    }
  });
  lastLoad = load.catch(() => {});
  return load;
}

// Packages of the Pyodide distribution. loadPackage does not throw when a download fails: it tells errorCallback and carries on.
async function loadDistributionPackages(names) {
  const errors = [];
  await py.loadPackage(names, { messageCallback: console.log, errorCallback: (text) => errors.push(text) });   // not the learner's output
  if (errors.length) throw new Error(errors.join("\n"));
}

// The address of the runtime folder's file with this role in the manifest.
function runtimeFile(role) {
  const file = runtimeFolder.manifest.files.find((f) => f.role === role);
  if (!file) throw new Error(`the runtime has no ${role} file: build it with tools/build_runtime.py`);
  return new URL(file.name, runtimeFolder.url).href;
}

// Wheels of our own that a sketch needs (ON_DEMAND), by their role in the manifest, without their dependencies: funground-ml asks
// for onnxruntime, numpy and Pillow, which a page never uses (the models run in the models worker).
async function installWheels(roles) {
  const wanted = roles.filter((role) => !installed.has(role));
  if (!wanted.length) return;
  py.globals.set("own_wheels", wanted.map(runtimeFile));
  await py.runPythonAsync("import micropip\nawait micropip.install(list(own_wheels), deps=False)");
  wanted.forEach((role) => installed.add(role));
}

// WebAssembly engines of our own, each loaded once and registered as a JS module, which is how Python reaches it (S-483: Repath,
// `import repath_wasm`). The manifest has the engine's script (wasm-bindgen's ES module) and its binary, by role.
const ENGINE_ROLES = ["js", "wasm"];
const loadedEngines = new Set();
async function loadEngines(names) {
  for (const name of names.filter((name) => !loadedEngines.has(name))) {
    const engine = await import(runtimeFile(`${name}-js`));
    await engine.default({ module_or_path: runtimeFile(`${name}-wasm`) });
    py.registerJsModule(`${name}_wasm`, engine);
    loadedEngines.add(name);
  }
}

function step({ now }) {
  let running = false;
  try {
    running = host ? py.globals.get("session_step")(session, now) : session.step(now);
  } catch (error) {
    fail(error);
  }
  sendNewFiles();                                                          // f.save() writes at the end of a frame: seen by the step that ends it
  if (!running) flushOutput();                                             // the sketch has ended
  post({ type: "stepped", running });
}

function microphone({ samples }) {
  if (session) py.globals.get("push_microphone")(session, samples);
}

function camera({ pixels, width, height }) {
  if (session) py.globals.get("push_camera")(session, pixels, width, height);
}

function cameraUnavailable({ reason }) {
  session?.camera_unavailable(reason);
}

// ---- models

// The models worker comes up with the first request, so a sketch that asks for no model never pays for it. Its answers are
// ordinary messages, handled here between two steps.
function startModelsWorker() {
  modelsWorker = new Worker(modelsScripts.worker, { type: "module" });
  modelsWorker.onmessage = (e) => {
    const message = e.data;
    try {
      if (message.type === "result" && message.vector) {
        if (session) py.globals.get("push_models_vector")(session, message.task, message.key, message.vector);
      } else if (message.type === "result" && (message.task === "doodle" || message.task === "doodle_shape")) {
        if (session) py.globals.get("push_models_scores")(session, message.task, message.key, message.scores, message.drawing ?? undefined);
      } else if (message.type === "result" && message.task === "sound") {
        if (session) py.globals.get("push_models_sound")(session, message.task, message.key, message.scores);
      } else if (message.type === "result" && message.task === "words") {
        if (session) py.globals.get("push_models_words")(session, message.task, message.key, message.text, message.score);
      } else if (message.type === "result" && message.mask) {
        if (session) py.globals.get("push_models_mask")(session, message.task, message.key, message.mask, message.maskWidth, message.maskHeight, message.width, message.height);
      } else if (message.type === "result") {
        // `?? undefined`: Pyodide turns a JavaScript null into its own null object, and funground wants None
        if (session) py.globals.get("push_models")(session, message.task, message.key, message.points ?? undefined, message.score, message.width, message.height, message.scores ?? undefined);
      } else if (message.type === "say") {
        post({ type: "output", stream: "stdout", text: message.text, models: true });   // the download line: a page with onModel shows it itself
      } else if (message.type === "model") {
        post(message);                      // the page's status line: downloading, starting, ready, failed
      } else if (message.type === "unavailable") {
        session?.models_unavailable(message.task, message.reason);
      }
    } catch (error) {
      post({ type: "output", stream: "stderr", text: `A model answer could not be used: ${String(error.message ?? error).trimEnd().split("\n").pop()}` });
    }
  };
  modelsWorker.onerror = (e) => post({ type: "output", stream: "stderr", text: `The models worker failed to load: ${e.message}` });
  modelsWorker.postMessage({
    type: "init", onnxruntimeUrl,
    tableUrl: new URL("models.json", runtimeFolder.url).href, glueUrl: modelsScripts.glue, ask: askModels,
  });
}

// on_models(command, fields) from funground. `fields` is a Python dict that dies when the call returns, so what is needed is
// copied out: the picture's bytes into a new buffer, which is transferred.
function postModelsRequest(command, fields) {
  if (command === "close") return modelsWorker?.postMessage({ type: "close" });
  if (!modelsWorker) startModelsWorker();
  const request = fields.toJs({ dict_converter: Object.fromEntries });
  if (request.task === "words" || request.task === "sound") {              // a phrase or a window: float32 bytes, not a picture
    const samples = new Uint8Array(request.samples);                       // a copy that is ours to transfer
    return modelsWorker.postMessage({ type: "phrase", ...request, samples: samples.buffer }, [samples.buffer]);
  }
  const pixels = new Uint8Array(request.pixels);                           // a copy that is ours to transfer
  modelsWorker.postMessage({ type: "frame", ...request, pixels: pixels.buffer }, [pixels.buffer]);
}

// The learner said yes to a model's download (S-364). Before any request there is no models worker and nothing waits.
function allowModel({ task }) {
  modelsWorker?.postMessage({ type: "allow", task });
}

function event({ kind, x, y, button, key, keyCode, delta }) {
  session?.push_event(kind, x, y, button ?? undefined, key ?? undefined, keyCode ?? undefined, delta ?? 0);
}

// A learner sees the traceback from their own file down, not the host's frames above it, nor the runner's own (input(): S-272).
// What the run printed comes first, a last line without a newline too.
let interruptFlags = null;                                                 // [Pyodide's interrupt signal, the page asked to stop]; null when the page is not isolated

// The page's stop signal comes out as a KeyboardInterrupt, or as another error that it caused: taken inside a conversion
// (sendNewFiles' toJs(), measured in tests/runner/interrupt_tojs.html), Pyodide raises ConversionError "from" it, and the
// learner saw that traceback after Stop (funground #27). Either way its traceback names KeyboardInterrupt on a line of its own.
const causedByStop = (error) => error.type === "KeyboardInterrupt" || /^KeyboardInterrupt\b/m.test(String(error.message ?? ""));

function fail(error) {
  if (interruptFlags?.[1] && causedByStop(error)) return;                  // the page asked to stop: not the learner's error
  try { flushOutput(); } catch { /* Python itself is broken: the error says why */ }
  const message = String(error.message ?? error).replace(/^ {2}File "<runner>", line \d+, in .*\n(?: {4}.*\n)*/gm, "");
  const first = message.indexOf(`File "${sketchFile}"`);
  const trimmed = first < 0 ? message : "Traceback (most recent call last):\n  " + message.slice(first);
  post({ type: "error", message: trimmed, fatal: !pythonAlive() });
}

// After a fatal error inside Pyodide (a wasm trap, out of memory) every later call fails with "Pyodide already fatally failed":
// this worker can never run again, and the runner must replace it (S-333). A Python exception from the probe (a PythonError,
// which has the exception's `type`) means Python is alive: on an isolated page the stop signal may still be raised (S-241), and
// the probe then gets a KeyboardInterrupt. The fatal error is a plain Error. (py.ffi cannot be used here: after a fatal error
// reading it throws too.)
function pythonAlive() {
  try {
    py.runPython("None");
    return true;
  } catch (error) {
    return typeof error?.type === "string";
  }
}

// ---- files the sketch wrote (S-212)

const MIME_TYPES = { png: "image/png", pdf: "application/pdf", svg: "image/svg+xml", gif: "image/gif", mp4: "video/mp4",
  jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain", json: "application/json", csv: "text/csv", py: "text/x-python",
  "3mf": "model/3mf", stl: "model/stl", glb: "model/gltf-binary" };

// Compare the run folder's listing (name, size, modified time) with the last one: a file that is new or changed is sent to the
// page. `record` only notes what is there. funground has no hook for a save, and none is needed: a listing costs
// microseconds, and this runs after every step.
function sendNewFiles({ record = false } = {}) {
  const sent = [];
  for (const [name, size, modified] of py.globals.get("run_files")().toJs()) {
    const stamp = `${size}:${modified}`;
    if (known.get(name) === stamp) continue;
    known.set(name, stamp);
    if (record) continue;
    const bytes = py.FS.readFile(name);                                    // a copy, so its buffer can be transferred
    post({ type: "file", name, bytes: bytes.buffer, mime: MIME_TYPES[name.split(".").pop().toLowerCase()] ?? "application/octet-stream" }, [bytes.buffer]);
    sent.push(name);
  }
  return sent;
}

// Keep (S-226, D-113 b): the page's "Keep this" asks the running sketch to run f.keep(note). The Session writes the files at
// once (funground/web.py), so the same listing that finds a saved file finds them, and they are sent before the answer.
function keep({ id, note }) {
  if (!session) return post({ type: "kept", id, ok: false, reason: "The sketch is not running." });
  let base;
  try {
    base = session.keep(note ?? "");
  } catch (error) {
    const last = String(error.message ?? error).split("\n").filter((line) => line.trim()).pop() ?? "";
    const reason = last.replace(/^\w*Error: /, "");              // funground's own plain sentence, without the class name
    return post({ type: "kept", id, ok: false, reason });
  }
  const number = String(base).split("/").pop();                            // base is the run folder's path, ending studio/001
  const files = sendNewFiles().filter((name) => name.startsWith(`studio/${number}.`));
  post({ type: "kept", id, ok: true, base, files });
}

// ---- frames

// on_frame(data, width, height, stride) from funground: `data` is a Python memoryview of BGRA bytes, premultiplied.
function postFrame(data, width, height, stride) {
  const view = data.getBuffer("u8");
  try {
    const pixels = bgraToRgba(view.data, width, height, stride);
    post({ type: "frame", pixels: pixels.buffer, width, height }, [pixels.buffer]);
  } finally {
    view.release();
  }
}

// Little-endian words: BGRA bytes read as 0xAARRGGBB, RGBA bytes as 0xAABBGGRR. Cairo's colours are
// premultiplied by alpha, ImageData's are not, so a pixel that is not opaque is divided by its alpha.
function bgraToRgba(bytes, width, height, stride) {
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
  const source = new Uint32Array(aligned.buffer, aligned.byteOffset, (stride * height) >> 2);
  const rowWords = stride >> 2;
  const pixels = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = source[y * rowWords + x];
      const a = v >>> 24;
      pixels[y * width + x] = a === 255 ? (v & 0xff00ff00) | ((v & 0xff) << 16) | ((v >>> 16) & 0xff) : unpremultiply(v, a);
    }
  }
  return pixels;
}

function unpremultiply(v, a) {
  if (a === 0) return 0;
  const unscale = (c) => Math.min(255, Math.round((c * 255) / a));
  return (a << 24 | unscale(v & 0xff) << 16 | unscale((v >>> 8) & 0xff) << 8 | unscale((v >>> 16) & 0xff)) >>> 0;
}

// ---- sound and microphone

// on_sound(command, voice, fields, samples) from funground. The arguments are Python proxies that die when the call
// returns, so everything the page needs is copied out here: `fields` into an object, `samples` (float32, interleaved)
// into a new buffer that is transferred.
function postSound(command, voice, fields, samples) {
  const message = { type: "sound", command, voice, fields: fields.toJs({ dict_converter: Object.fromEntries }), samples: null };
  if (!samples) return post(message);
  const view = samples.getBuffer();
  try {
    message.samples = new Float32Array(view.data);                 // a copy: the view dies when this call returns
    post(message, [message.samples.buffer]);
  } finally {
    view.release();
  }
}

function postMicrophoneRequest(command) {
  post({ type: "microphone", command });
}

// on_camera(command, fields): `fields` is a Python dict that dies when the call returns, so it is copied out.
function postCameraRequest(command, fields) {
  post({ type: "camera", command, fields: fields.toJs({ dict_converter: Object.fromEntries }) });
}

// ---- messages

function stop() {
  newestRun++;                                                             // a run still waiting for its packages does not start
  // The sketch's finish() runs with interrupts off: the page keeps raising the signal until this worker answers (runner.js),
  // and a signal inside finish() would cut short what it saves.
  if (interruptFlags) py.setInterruptBuffer(undefined);
  try {
    session?.stop();
  } catch (error) {
    fail(error);                                                           // an error in the sketch's finish()
  } finally {
    if (session) sendNewFiles();                                           // what the sketch saved in finish(), before the next run deletes its folder
    session = null;
    flushOutput();                                                         // what finish() printed, before the next run's output
    if (interruptFlags) {                                                  // interrupts on again for the next run, with nothing pending
      Atomics.store(interruptFlags, 0, 0);
      Atomics.store(interruptFlags, 1, 0);
      py.setInterruptBuffer(interruptFlags);
    }
    post({ type: "stopped" });
  }
}

// ---- a USB board (S-343): serial.js is loaded, and its `serial` module installed, only when a run imports `serial` and this
// Python has no real pyserial (Pyodide never has). The page's status comes with each run; its bytes come as `serial` messages.

let serialScript = null;                // serial.js's address (init)
let board = null;                       // serial.js's board, once a run has wanted it

async function boardFor(sources, status) {
  if (!board && !sources.some((source) => /\bserial\b/.test(source))) return;
  if (!board) {
    const serial = await import(serialScript);
    if (!serial.importsSerial(sources) || py.pyimport("importlib.util").find_spec("serial")) return;
    board = serial.createBoard(post);
    board.install(py);
  }
  if (status) board.message({ action: "status", ...status });
}

function serialMessage(message) {
  board?.message(message);
}

const handlers = { init, run, check, step, event, microphone, camera, "camera-unavailable": cameraUnavailable, "allow-model": allowModel, keep, stop, serial: serialMessage };

self.onmessage = async (e) => {
  try {
    await handlers[e.data.type](e.data);
  } catch (error) {
    fail(error);
  }
};
