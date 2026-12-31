# The funground browser runner

Runs a learner's funground sketch in a page: Python (Pyodide 314) in a module Web Worker, funground's host
API (`funground.web.Session`), the real Cairo renderer (pycairo), uharfbuzz and skia-pathops compiled to wasm.
Nothing is stubbed. Design: `docs/design/Web_Runner_Note.md` in funground (story S-153).

## Use it from a page

```html
<canvas id="canvas" width="640" height="400"></canvas>
<pre id="output"></pre>
<script type="module">
  import { createRunner } from "./runner/runner.js";

  const runner = await createRunner({
    canvas: document.getElementById("canvas"),
    output: document.getElementById("output"),   // print() and tracebacks; or a function (text, stream) => ...
  });                                             // resolves when Python is loaded
  const started = await runner.run(source, { filename: "sketch.py" });   // {ok, width, height}
  runner.stop();                                  // ends the run now, even `while True:`
</script>
```

- `createRunner({canvas, output, baseUrl, prewarm, onFrame, onFinish, onSound, onFile, ...})` (the options after `onSound` are in the table below). `baseUrl` is the folder holding
  `worker.js` and `runtime/` (default: next to `runner.js`).
- `run(source, {filename, files, width, height})`: `files` maps a path to bytes (`{"data/photo.jpg": Uint8Array}`),
  written beside the sketch before it starts. `width`/`height` are the canvas size `f.full_screen()` fills until
  the sketch calls `f.size()` (default: the canvas element's size). Resolves when `setup()` has run (loop sketch) or
  the script has finished (`f.show()`); `{ok: false}` if the file failed (the traceback is in the output).
- The canvas is resized to the sketch's `canvas_size` (CSS pixels) with `devicePixelRatio` backing pixels. Mouse,
  wheel and keyboard events on the canvas are sent in logical pixels; the canvas takes focus when clicked.
- `stop()` terminates the worker (the sketch's `finish()` does not run). A sketch that ends by itself, or an error,
  ends the run normally. Either way a fresh worker starts loading at once (`prewarm: false` waits for the next `run`).
- Sound and the microphone work with no setup (next section). `onSound(message)` sees each sound command (for tests
  and tools); `runner.audioState()` says whether sound is unlocked and what each voice is doing, and
  `runner.cameraState()` whether the camera is open (`null` when it is not).
- The camera (S-172). When the sketch calls `cam.start()`, the page asks the browser for the camera and, before each frame,
  sends the newest picture to the sketch, scaled to the size it asked for (`camera.js`). `cam.stop()`, Stop and the end of
  a run let it go, so the camera's light goes off. A refusal gives the sketch one line, "The camera is not available:
  ...", and no error. A page that runs sketches in an iframe must allow the camera: `<iframe allow="camera">`.
  Tested by `tools/test_camera.py` with Chrome's fake camera.
- Models (S-232). `ml.pose(cam)` and `ml.hand(cam)` work with the same sketch as on a computer. See "Models" below.
- `runner.info`: library versions, load times per stage and bytes fetched, as the first worker reported them.
- Options for the VS Code panel (S-156, S-158). All are off or default by default, so `demo.html` and the website behave as
  before. They go in `createRunner({...})` unless the table says `run()`.

| Option | Default | What it does |
|---|---|---|
| `pyodideUrl` | jsDelivr (in `worker.js`) | The folder Pyodide loads from. |
| `onnxruntimeUrl` (S-232) | jsDelivr, one exact version (in `worker.js`) | The folder `onnxruntime-web` loads from, for `ml.pose()` and `ml.hand()`. It must hold `ort.wasm.mjs` and the `.wasm` file beside it. |
| `runtimeUrl` | `runtime/` under `baseUrl` | The folder holding `manifest.json` and the wheels. A manifest entry with role `dependency` is installed from there instead of PyPI. |
| `packages` (S-274, S-276) | left out | What learners' code may load. Left out or `["funground"]`: funground and its libraries, as always. `[]`: Pyodide alone, and `run()` runs plain Python. Add Pyodide package names (`"numpy"`) and your own wheels (`{name, url, sha256}`) to offer more. See "What gets loaded" and "The host's packages" below. |
| `install` (S-276) | `"on import"` | When the listed packages and wheels are loaded: `"on import"` (just before a run that imports them) or `"at start"` (all of them, before the runner is ready). Heavy packages belong at start. |
| `reuse` (D-083) | `false` | Run the next sketch in the same worker (the same Python) when the last one has ended, or stops when asked: a re-run takes about 0.1 s instead of loading Python again. funground's `Session` starts each sketch afresh. A sketch that does not stop within a second (`while True:`, or a long `setup()`) still has its worker ended, and a new Python loads (seconds), unless the page is cross-origin isolated: there Stop interrupts Python, a busy sketch stops in milliseconds and its worker is kept (D-150 a, S-241). |
| `onRestart` | none | With `reuse`: called with `{reason, ready}` when that happens (`reason` `"stop"`), or when the sketch's Python failed fatally (`"failed"`: a wasm trap, out of memory; S-333). The page can say why the next run waits; `ready` resolves when the new Python has loaded (rejects if it fails to), so it can also say when the wait is over. |
| `spare` | `false` | While a sketch runs, keep the next run's worker loaded too, so that a re-run starts at once. Costs a second Python's memory. Not needed with `reuse`. |
| `onFile` (S-212) | none | Called with `{name, bytes, type}` for each file the sketch writes in its folder (see "Files the sketch saves" below). |
| `onModel` (S-307) | none | Called with `{task, word, state, done, total, reason}` while a model gets ready, so a page can say why a sketch waits. `word` is the learner's word for the model (`"hand"`). `state` is `"downloading"` (`done` of `total` bytes, up to four times a second), `"starting"` (the files are here and the model is being made: seconds), `"ready"`, or `"failed"` (`reason` is a plain sentence). Only the first run that needs a model downloads; a kept copy goes straight to `"starting"`. With `onModel`, the runner does not print the download line ("Downloading the hand model, 8 MB, once. ..."): the page shows the download itself. |
| `microphoneRefusal` | none | For a host that does not allow the microphone (VS Code's panel): the line a sketch that calls `mic.start()` gets in its output instead. The browser is not asked, and the sketch hears nothing (as after a refusal). |
| `cameraRefusal` (S-172) | none | For a host that does not allow the camera (VS Code's panel): why, in a few words. A sketch that calls `cam.start()` gets "The camera is not available: *reason*." in its output; the browser is not asked, and the camera is never ready (as after a refusal). |
| `fit` (S-311) | `"cover"` | What the page does when the camera gives a picture of another shape than the size the sketch asked for (a phone held upright gives a tall one). `"cover"` (the default, D-154) keeps the shape: it cuts evenly from the long sides, then scales (contract row I4). `"stretch"` scales every frame to the size, so the picture may be squashed; it is the old way, kept for the Play camera check to compare. For hosts only; no sketch can set it. |
| `onCamera` (D-155) | none | For a host with a focus control. Called with `{open: true, focus}` when the camera opens and `{open: false}` when it closes. `focus` is `null` when the camera offers no focus (most do not; Chrome on Android and some webcams do), and also for a front camera (`facingMode: "user"`), which may list focus but does not use it (D-156). A camera facing away, or one with no `facingMode` (a laptop webcam), shows it when it lists focus. Otherwise it is `{modes, distance: {min, max, step} or null, mode, value}`: the focus modes the camera lists, the range of its focus distance, and what it is set to now. Change it with `runner.cameraFocus({mode: "auto"})` or `runner.cameraFocus({mode: "manual", distance})` (the distance is kept inside the range); it gives a promise of the focus now in use, or `null` when the camera is closed or has none. A browser that refuses is not an error. No sketch can set it. |
| `run(source, {seed})` | none | Seed funground's random numbers for this run, so every run draws the same (tests compare frames with goldens). It is applied to the run's own sketch, after funground's `Session` is made. |
| `run(source, {stdin})` (S-272) | none | The lines `input()` reads, as a list of strings (see "Input lines" below). |

  A runner whose files are on another origin (a VS Code webview loads them from its resource origin) starts its worker from a
  `blob:` URL. Results: `vscode-extension/RESULTS.md`.
- Beside the sketch. Each run gets a fresh working folder, which is also first on Python's import path (as the sketch's own
  folder is under `python sketch.py`). `run(..., {files})` writes into it, so `files` can hold data (`data/photo.png`) and
  other `.py` files the sketch imports (`helpers.py`); modules imported that way are forgotten when the run stops, so an
  edited helper is read again.

## What the runner can do (S-275)

`runner.info.capabilities` lists what this runner can do, as words (D-142 a). A host looks for the word before it sends work
that needs it, instead of finding out from an error:

```js
const runner = await createRunner({ output });
if (!runner.info.capabilities?.includes("stdin")) refuse("This exercise needs input lines, which this runner cannot give.");
```

| Word | Since | Means |
|---|---|---|
| `run` | S-275 | `run(source, {...})` runs a file; `print()` and errors reach `output` |
| `stop` | S-275 | `stop()` ends a run at once, even one stuck in `while True:`, and the next run works |
| `stdin` | S-272 | `run(source, {stdin: [lines]})` gives the lines `input()` reads (below) |
| `check` | S-273 | `check(source, {tests})` runs a learner's code and then your tests on it (below) |

- A word is added by the story that ships it, and never removed within a version line. A runner older than S-275 has no
  `capabilities` at all: treat that as `["run", "stop"]`.
- Each word has checks of its own in `tools/test_runner.py`, named after it (`stdin: ...`). The suite fails if a word in the
  list has none, or if any of them fails.

## Input lines (S-272)

A host gives the lines a run reads, one string for each `input()` (D-139 a):

```js
await runner.run('name = input("Your name? ")\nprint("Hello,", name)', { filename: "main.py", stdin: ["Ada"] });
```

- `input()` returns the lines in order, and `sys.stdin.readline()` reads the same lines. A line must not contain a newline.
- The prompt is written to the output as CPython writes it, with no newline. It is sent as its own `output` message when
  `input()` reads, so the example's output is two messages, `Your name? ` and `Hello, Ada`. Joined, they read
  `Your name? \nHello, Ada`; CPython given the same line in a pipe prints `Your name? Hello, Ada` (WEB-D-001).
- When the lines run out, `input()` raises `EOFError: input() has no more lines to read: this run was given 1.`, and the run
  ends with an error, as any uncaught exception does.
- Without `stdin`, `input()` shows its prompt, then raises `RuntimeError: Play cannot wait for typing yet. Run this on your
  computer, or put the answer in the code.` (S-279; before, Pyodide's `OSError: [Errno 29] I/O error`).
- Nobody types: there is no interactive input. Waiting for a person's typing inside the worker needs cross-origin isolation,
  which is a later story.
- Output that has no newline yet, a prompt or a `print(..., end="")`, is sent when `input()` reads and when the run ends
  (the script finishes, the sketch ends or fails, or `stop()` with `reuse`). Before S-272 such a last line was lost, or with
  `reuse` came out at the front of the next run's output (S-271).

## Checks (S-273)

A host sends a learner's code and its tests, and gets one result for each test (D-139 a, D-141 a):

```js
const { tests, output, error } = await runner.check(source, {
  filename: "main.py",                                   // default
  stdin: ["Ada"],                                        // optional: the lines input() reads, as for run()
  files: { "data/words.txt": bytes },                    // optional: as for run()
  tests: [
    { name: "doubles", code: "assert double(4) == 8, 'double(4) should be 8'" },
    { name: "greets", code: "assert 'Hello, Ada' in output" },
  ],
});
// tests: [{ name: "doubles", passed: true, message: "" }, { name: "greets", passed: false, message: "This check failed: assert 'Hello, Ada' in output" }]
```

- The learner's code runs first, as a plain script in a new run folder. It does not go through funground's `Session`: there is no
  canvas and no `setup()` or `draw()`. What it prints is not streamed. It comes back in the answer as `output`, one string,
  exactly as printed, an `input()` prompt too: `"Name? Hello, Ada\n"`.
- If the code raises, or has a syntax error, `error` is the traceback from the learner's file down (with the source line and the
  `^` markers, as Python shows them), `tests` is `[]`, and no test runs. Otherwise `error` is `null`.
- Each test then runs in order, in the same Python. Its `code` is Python. It sees the learner's names (functions, variables) and two more:
  `output` (the string the learner printed) and `source` (the learner's code as one string). A test gets its own shallow copy of
  those names, so a name one test sets is not seen by the next. A list it changes in place is. What a test prints is discarded.
- `passed` is true when the test's code runs without an exception. When it does not, `message` says why:
  - `assert x == 1, "text"` gives `text`.
  - `assert x == 1` with no text gives `This check failed: assert x == 1`.
  - Any other exception gives `The check raised NameError: name 'totl' is not defined`.
  - `message` is `""` when the test passed.
- Messages: the page sends `{type: "check", source, filename, stdin, files, tests}` and the worker answers
  `{type: "checked", tests, output, error}` (the worker's table is at the top of `worker.js`).
- `check()` ends a run in progress first, uses the same worker, and follows the same `reuse` rules as `run()`. It counts as the run
  in progress: `onFinish("ended")` is called when it is answered. A host that never calls `check()` sees no change.
- **A test that never ends** (`while True:`) cannot answer. The host calls `stop()`, which ends the worker as it does for a sketch,
  and the promise resolves with `error: "The check was stopped."`. There is no timeout in the runner: the host decides how long to wait.
- For test writers: a test sees the learner's whole program. A check on the source text (`"for" in source`) is easy to fool, with a
  comment or a string. Prefer checking what the code does: call the function, look at `output`.

## Files the sketch saves (S-212)

`f.save("poster.png")`, `f.save("poster.pdf")`, `f.save("art.svg")`, `f.save_gif(...)` and a plain `open("x.txt", "w")` write into the
sketch's own folder (the one `files` were written to). The runner tells the page about them:

```js
const runner = await createRunner({ canvas, onFile: ({ name, bytes, type }) => offerDownload(name, new Blob([bytes], { type })) });
```

- `name` is the path in the sketch's folder (`"out.png"`, `"frames/0001.png"`), `bytes` a `Uint8Array` with the whole file, `type`
  its MIME type (`image/png`, `application/pdf`, `image/svg+xml`, `image/gif`, `video/mp4`; other files `application/octet-stream`).
- Which files: new or changed since the run began. A file the page passed in `files` is sent only when the sketch
  rewrites it (a take kept in Play's My files and recorded again, S-221). The worker lists the folder (name,
  size, modified time) after every step, after a script's last line, and after the sketch's `finish()` when the run is stopped
  with `reuse`. So a save in an animation arrives within the frame that made it, once; saving the same name again sends it again.
- `onFile` can be called after `onFinish` (the last frame saved, then the run ended). Without `reuse`, `stop()` ends the worker at
  once: files saved up to the last finished step have arrived, a `finish()` that saves has not run.
- A GIF is made with Pillow, loaded when the source says `save_gif(` or `.gif`. An MP4 needs ffmpeg, which a browser does not have:
  the sketch gets funground's "cannot find ffmpeg" error.

## Keeping the picture (S-226)

`runner.keep(note)` asks the run in progress to do what `f.keep(note)` does in a sketch: it saves the picture, a copy of the code and a record as
`studio/001.png`, `studio/001.py` and `studio/001.json` (the next free number) in the sketch's folder. Each file reaches `onFile` as any saved file does,
once, before the promise resolves.

```js
const result = await runner.keep("I kept the low circle because it looks deliberate");
// { ok: true, base: "/tmp/tmpab12/studio/001", files: ["studio/001.json", "studio/001.png", "studio/001.py"] }
// { ok: false, reason: "The sketch is not running, so there is no picture to keep. Run it, then keep." }
```

- It keeps the frame on the screen, now: the files are written before the answer, however the sketch draws. A sketch that called `f.no_loop()` can be kept,
  and so can a script that has finished drawing, with `reuse` (Play's preview uses it): without it the worker is ended with the run. The code in `studio/001.py` is the code that was run.
- Before the first frame there is nothing to keep yet: the files arrive with the first frame, so `files` can be empty. After Stop, after an error or
  after `f.stop()` the picture is gone: the answer is `{ ok: false, reason }`.
- It also resolves `{ ok: false }` if the worker does not answer within ten seconds.

## The runner's files

`files.json` names the runner's own scripts. A site that serves the runner copies exactly those, and `runtime/`
(funground-hq.github.io's `tools/assemble.py`). A new script goes on the list in the same change that adds it:
`tools/check_runner_files.py` fails when a script loads one that is not named, when a named one is missing, or when
a script in `runner/` is not named, and `tools/build_runtime.py` runs it before building. On 7 Nov 2026 the site's
own list lacked `models-glue.js` and `models-worker.js`, and no sketch could start in Play.

## The runtime folder

`runtime/` (git-ignored) holds what the page loads from its own origin: GitHub release downloads carry no CORS
header, so the site copies these at build time.

    C:\Projects\playground\.venv\Scripts\python.exe tools/build_runtime.py --funground C:\Projects\playground-0.2

It downloads the three C-extension wheels from the `funground-cairo-wasm` release (checked against its
`SHA256SUMS.txt`), builds the funground wheel from the checkout, copies the examples, and writes `manifest.json`.
It also puts funground's two pure-Python dependencies, `svgelements` and `pypdf`, in `wheels/` with role `dependency`,
at the exact versions and SHA-256 pinned in `DEPENDENCIES` (S-277), so a page never asks PyPI for them. Pyodide itself
comes from jsDelivr, and `fonttools` from the Pyodide distribution. `pygame-ce` and `pillow` (Pyodide distribution) are loaded only for a sketch that calls a picture
function (`ON_DEMAND` in `worker.js`; `tools/check_on_demand.py` keeps that list complete). Sound does not need them. Pillow alone
is loaded for `save_gif(` or a `.gif` in the source.
The bundled fonts (`funground/fonts/*.ttf`, 2.4 MB of the wheel) are not in the funground wheel (S-211): they are copied to
`runtime/fonts/<name>.ttf.bin` and the manifest lists each (role `font`). Nothing is fetched at start-up. `worker.js` gives the
funground `Session` a `fetch_font` function (a synchronous request) and the manifest's sizes and SHA-256, and funground calls it the
first time it opens a bundled font: a sketch with no text fetches none, plain text fetches `DejaVuSans.ttf` (757 KB), the Noto
fallbacks come only for emoji, symbols or Devanagari. There is no list of names to keep complete. It works on every host,
including one that compresses fonts (GitHub Pages does). A font whose bytes differ from the manifest gives one clear error naming it.
`runner.info.fonts` is `"on open"`. Design and numbers: `RESULTS.md`, section 5.
It also builds `funground_solid-*.whl` and fetches its engine (see "Solids"); with `--physics CHECKOUT` it builds `funground_physics-*.whl` and fetches Box2D (see "2D physics"), with `--circuits CHECKOUT` `funground_circuits-*.whl` and Repath (see "Circuits"), builds `funground_ml-*.whl` from the checkout's `ml/` folder (S-232; `--ml` names another) and writes `models.json`.
`build_runtime.py --offline` rebuilds the funground wheel and the examples without downloading, keeping the
C-extension wheels already in `runtime/wheels/` (checked against `manifest.json`).

## What gets loaded (S-274)

`createRunner({packages})` says what the worker loads besides Python (D-140 a, D-144 e):

| `packages` | What is fetched | What `run()` does |
|---|---|---|
| left out | Pyodide, `micropip`, `fonttools`, `manifest.json`, the three C-extension wheels, `svgelements`, `pypdf` and the funground wheel | funground's `Session` runs the file |
| `["funground"]` | the same as left out, the same files | the same |
| `[]` | Pyodide alone: nothing from `runtime/`, no `micropip`, no wheels, no fonts | the file runs as a plain Python script |

- A host that says nothing gets exactly the start it always had. Play and the VS Code panel do not change.
- Anything else in the list is the host's own: Pyodide packages and wheels (S-276, next section).
- **funground is implicit wherever it is loaded.** It is always installed at start, never when a file imports it: the source cannot say
  for sure whether a file needs it (a file that defines `draw()` and never calls `run()` still runs as a sketch, D-088). When it is loaded, every script and sketch goes through its `Session`,
  with or without `import funground`. There is no plain-script path in a runner that has funground (`check()` is the one exception, S-273).
- **S-271 measured the difference** on a cold load: Pyodide alone transfers 6.24 MB and is ready in 4.3 s, against 10.34 MB and 7.3 s
  for the full start.
- **Pyodide alone.** `run(source, {filename, files, stdin})` writes the files to a new run folder and runs `source` as `python filename`
  would. `print()` is streamed to `output` as in a funground script, an uncaught error is trimmed to the learner's file and line, and
  `started` answers `{ok: true, width, height}` with the size `run()` was given. The run ends then (`onFinish("ended")`, or
  `"error"`), as a script that has finished drawing does. There is no canvas, no frame, no sound, and none of the on-demand packages.
  `check()` and `stop()` work as before.
- A file that imports funground there gets one plain error from its own line, instead of `No module named 'funground'`:
  `ModuleNotFoundError: This runner was started without funground, so "import funground" cannot work here.`
- `runner.info.versions` holds `python` and `pyodide` (a full runner lists its libraries too). `runner.info.fonts` is `"none"`.
  `runner.info.capabilities` is the same list.

## The host's packages (S-276)

A host says what its learners' code may load, and when: `createRunner({packages, install})` (D-144 e). Each entry of `packages` is one of:

| Entry | Meaning |
|---|---|
| `"funground"` | funground, as above. Implicit: always installed at start, and its presence decides whether `run()` uses a `Session`. |
| `"numpy"`, `"scikit-learn"` | A package of the Pyodide distribution, by its name in `pyodide-lock.json` (any case; `_` and `.` count as `-`). What it depends on comes with it: `"scikit-learn"` brings scipy, numpy, joblib and threadpoolctl. |
| `{name, url, sha256, imports?}` | A wheel the host serves. `url` is relative to `baseUrl`. `imports` are the names a learner writes after `import`; the default is the name with `-` changed to `_`. |

```js
const runner = await createRunner({
  canvas, baseUrl,
  packages: ["funground", "numpy", { name: "seaborn", url: "wheels/seaborn-0.13.2-py3-none-any.whl", sha256: "…" }],
  install: "on import",            // or "at start"
});
```

`tools/wheel_entry.py <wheel>` prints the entry for a wheel (`--url` sets the address the page will use).

- **`install: "on import"`** (the default). Before a `run()` or `check()`, the runner reads the learner's file, and the `.py` files passed in `files`,
  with Pyodide's own `find_imports` (it reads the code and runs none), and loads the listed packages and wheels they import. The first run that
  imports numpy waits for it; later runs do not.
- **`install: "at start"`.** Everything listed is loaded before `ready`, so `createRunner` takes longer and the first Run takes no extra time. Use it
  for heavy packages: importing scikit-learn alone takes 7 to 10 s even when its files are cached.
- **What a run costs** (spike S-276, one laptop, medians of three, with the caveats there): numpy adds about 3 MB and
  1 s to a start. scikit-learn adds about 18.5 MB (scipy is 14 MB of it) and takes 20 to 50 s on a first visit, over a fast connection or
  a slow one; warm, 4 s to load and 8 s to import it. Serve the files compressed: the `.wasm` goes from 9.6 MB to 3.4 MB.
- **A name Pyodide does not have** (`packages: ["pandsa"]`) makes `createRunner` reject: `"pandsa" is not a package Pyodide has, so this page cannot offer it.`
  A malformed entry or a bad `install` rejects at once, with one sentence.
- **An import outside the list.** Nothing is fetched for it. The learner's own line gets: `This page does not offer pandas. It offers: numpy, scikit-learn.`
  (the listed names, in the host's order; for `[]`: `It offers Python's own library only.`). Python's own library, a file in the run folder and anything
  already installed are never touched. This holds in a `Session` too, at the top of the file or inside `draw()`. Pyodide's own hint about `micropip` is not shown.
- **A package the browser could not fetch.** `loadPackage` does not fail when a file is blocked (spike finding 4.3); the runner checks what loaded
  and fails the run with `numpy could not be loaded (the browser could not fetch it).`
- **Host wheels.** The runner fetches the wheel, computes its SHA-256 and refuses it when it differs from the host's:
  `Refused seaborn-0.13.2-py3-none-any.whl: its SHA-256 is <actual>, the host listed <listed>. It was not installed.`
  It accepts only the tags `py3-none-any`, `py2.py3-none-any` and this Pyodide's own (`cp314-cp314-pyemscripten_<abi>_wasm32`), and refuses any other,
  naming the file and the tag. It reads the wheel's `METADATA`: each `Requires-Dist` must be a package the page offers (listed, or something a listed package
  depends on, or another host wheel), or the wheel is refused: `seaborn needs pandas, which this page does not offer. Add it to packages.`
  Then it unpacks the wheel into `site-packages` (14 ms). **No micropip, and nothing from PyPI.** A wheel refused at start fails `createRunner`; one refused on import
  fails that run. **Limit:** there is no evaluator for environment markers, so a requirement with a marker (`; python_version < "3.9"`) counts as needed, unless the marker
  mentions `extra` (those are skipped). A wheel that needs an installer's work (entry points, a `.data` folder) is not installed correctly: `unpackArchive` only unpacks.
- `runner.info.versions` lists the version of each package loaded at start (and what it brought), and of each wheel installed at start. `runner.info.capabilities` has `"packages"`.

### Containing learner code needs a Content Security Policy

The runner cannot keep learner code to the list by itself. Learner code can call `pyodide_js.loadPackage(...)` or `fetch(...)`, and what the runner checks (its list, its
sentences) is only help for learners. A host that must contain learner code does it in the browser, with the page's policy (spike S-276, criterion 4):

1. Start the worker from a `blob:` URL (the runner does that when its files are on another origin), or send a `Content-Security-Policy` header with `worker.js`.
   A `blob:` worker obeys the policy of the page that made it. A worker started from an ordinary URL obeys only the header on its own script; the page's `<meta>` policy does nothing to it.
2. Set `connect-src` to the host's own origins. That stops `fetch`, `XMLHttpRequest` and `pyfetch`, and (with the files below) `loadPackage` of anything else.
   `connect-src` does not cover `import()` of a module on another origin: set `script-src` to the host's own origins too, with `'wasm-unsafe-eval'` and without `'unsafe-eval'`.
3. Serve a copy of Pyodide with only the listed files (set `pyodideUrl`), so that the policy allows the host's origin and no CDN. Allowing all of jsDelivr lets learner code load any Pyodide package.
   Cutting the lock file to the host's list stops loading by name but not by full address.

The copy needs exactly these files (Pyodide 314.0.7, numpy and scikit-learn):

| File | Bytes | For |
|---|---|---|
| `pyodide.mjs`, `pyodide.asm.mjs`, `pyodide.asm.wasm`, `python_stdlib.zip` | 17,931 + 1,250,344 + 9,598,218 + 2,545,637 | core |
| `pyodide-lock.json` | 119,077 | core (can be cut to the listed packages) |
| `numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl` | 2,960,568 | numpy |
| `scipy-1.18.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl` | 14,029,750 | scikit-learn |
| `scikit_learn-1.8.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl` | 4,449,204 | scikit-learn |
| `joblib-1.5.3-py3-none-any.whl`, `threadpoolctl-3.6.0-py3-none-any.whl` | 180,317 + 18,638 | scikit-learn |

This copy does not hold what funground's own start loads (`micropip`, `fonttools`): a host that lists `"funground"` adds them. When a request is blocked, the learner sees
`JsException: TypeError: Failed to fetch` (fetch), `AbortError: Failed to fetch` (pyfetch) or `NetworkError: Failed to execute 'send' on 'XMLHttpRequest'`.

## Models (S-232)

`ml.pose(cam)`, `ml.hand(cam)` and `ml.person(cam)` (the `funground-ml` package) find a body, a hand or the outline of a person;
`ml.words(mic)` hears the words in a phrase (S-249), `ml.sound(mic)` names a sound (S-250), and `ml.teach` and `ml.guess` learn
pictures with a picture model (S-235). All seven run in the browser. The sketch is the same file as on a computer
and has no `async`. Design: `docs/design/Web_Runner_Note.md` (Models) and `ML_Package_Note.md` in funground.

- **The models worker.** `models-worker.js` is a module worker that `worker.js` starts the first time a sketch asks for a model, so a
  sketch that asks for none pays nothing. Inference runs there, beside the sketch, never inside its step. `worker.js` relays each picture
  to it (the buffer is transferred) and, between two steps, pushes each answer into funground's `Session` (`push_models`). At most one picture is in flight for each source and task; the others are dropped.
  So `ml.pose(cam)` gives the newest answer the browser has: `None` until the first arrives, and it can be one frame behind.
  `models-glue.js` does the pictures-in, points-out work (the JavaScript twin of funground-ml's `_glue.py`: the same thresholds and the same
  rule for reusing a found box). For `ml.person` it also has the model's input (`stretchToTensor`: Pillow's bilinear resize written out) and output: the worker
  answers with the 256 x 256 mask as bytes (`push_models_mask`), and Python stretches it over the picture in Cairo (3.7 ms at 640 x 480 in Pyodide).
- **onnxruntime-web.** Loaded in the models worker from `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/` (`ONNXRUNTIME` in
  `worker.js`): `ort.wasm.mjs`, the wasm build only, with `wasmPaths` at the same folder. The version is exact; it was the newest that
  was at least two weeks old when it was pinned (2 November 2026). The runner option `onnxruntimeUrl` replaces the folder (it must end with
  the same files). It has no telemetry to switch off: at that version the loader fetches its own `.wasm` file and nothing else.
- **The model files.** `tools/build_runtime.py` writes `runtime/models.json` (manifest role `models`) from funground-ml's
  `_models.py`: the Hugging Face address (pinned to a commit), size and SHA-256 of the five files, and which make each task (two for pose and hand, one for person). The
  worker downloads a file once, checks it with `crypto.subtle.digest`, and keeps it in Cache Storage (`funground-models-v1`). Later runs, offline too,
  read the kept copy, which is checked again when read. The first time, the sketch's output gets one line, the desktop's with the
  folder wording changed: `Downloading the pose model, 18 MB, once. After that the browser keeps a copy.` (`8 MB` for the hand.) With no connection and no copy, or a file that fails its check, the sketch gets one sentence
  (the desktop's, ending "after that the browser keeps a copy") and `None`.
- **Asking first (S-364, D-184 b).** The models are large for a phone or a metered connection (pose 17.5 MB, hand 8.0, person 0.5,
  words 41.8, sound 16.1, the picture models 10.0 or 24.4). With the runner option `askModels: true` (Play's preview sets it), a model
  the browser has not stored is not fetched: `onModel` hears `{state: "asking", total}`, the sketch's requests for it wait unanswered
  (so the model gives `None`, as during a download; other models go on), and nothing is downloaded until the page calls
  `runner.allowModel(task)`. Then the download, the status messages and the kept copy are as above; a stored model is never asked
  about. Without a yes, each new run asks again; a yes lasts while the page is open. Without the option the runner downloads at once.
  Tested in Play's suite (`tools/test_editor.mjs` in funground-hq.github.io, checks 87 and 131), with small fake model files.
- **On demand.** A sketch (or a `.py` file beside it) that contains `from funground import ml` makes `worker.js` install the
  `funground-ml` wheel (`runtime/wheels/funground_ml-*.whl`, pure Python, manifest role `funground-ml`), without its dependencies. No numpy, Pillow or onnxruntime is
  loaded in Python. `ON_DEMAND` has the entry (`wheels` and `matches`); `tools/check_on_demand.py` still checks the pygame list.
- **Tested** by `tools/test_models.py` (see "Demo, tests"). Chrome's WebAssembly runs on one thread here: Play is not cross-origin isolated, so `onnxruntime-web` uses
  one thread.

## Solids (S-451)

`from funground import solid` (in the sketch or a `.py` file beside it) makes `worker.js` load three things before the sketch starts, once
per Python: numpy (from the Pyodide distribution, about 3 MB), and from `runtime/wheels/` the engine `manifold3d` (407 KB, role
`manifold3d`) and `funground-solid` (80 KB, role `funground-solid`). A sketch without that import asks for none of them. `ON_DEMAND` has the entry.
`relief()` and `lithophane()` read a picture inside the library, so a sketch that calls one also gets `pygame-ce` and `pillow`.

- **Where they come from.** `build_runtime.py` builds `funground-solid` from the checkout's `solid/` folder, and downloads the engine and its
  licences (`runtime/licences/`, role `licence`) from the `funground-manifold-wasm` release, each checked against the SHA-256 in `SOLID_ENGINE`.
- **Saving.** `tag.save("tag.3mf")` reaches the page through `onFile`, as every saved file does, with the type `model/3mf` (`model/stl`,
  `model/gltf-binary` for `.stl`, `.glb`).
- **Measured** (19 December 2026, headless Chrome, one PC, three runs): the name tag starts in 2.9 to 6.2 s the first time, downloads included, and
  in 0.07 to 0.16 s the next time. Turning it with `solid.draw()` runs at 3 to 6 frames a second.
- **Python is 32-bit here.** numpy refuses a 64-bit array as an index, which the desktop accepts: library code uses `np.intp`.
- **Tested** by `tools/test_runner.py --only-solid`: the requests above, every solid example of the gallery, and the saved 3MF files read back as
  closed solids (kept in `tests/out/`, to open in a slicer).

## 2D physics (S-482)

`from funground_physics import World` (in the sketch or a `.py` file beside it) makes `worker.js` load, once per Python: `cffi` (from the
Pyodide distribution), and from `runtime/wheels/` the engine Box2D (`box2d_python`, 424 KB, role `box2d-python`) and `funground-physics`
(133 KB, role `funground-physics`). No numpy: 2D does not use it. A sketch without that import asks for none of them. `ON_DEMAND` has the entry.
3D (`funground_physics.three`) is not part of this, because it needs MuJoCo and numpy: a sketch that imports it ends with "3D physics does not run in Play yet" and is
pointed to the 2D `World` (funground-physics says so itself, when it finds no MuJoCo in a browser).

- **Where they come from.** `build_runtime.py --physics CHECKOUT` builds `funground-physics` from that funground-physics checkout. Box2D is C: funground-physics'
  `build-engine` workflow builds it on GitHub (the label `build-engine` on a pull request; the artifact holds the wheel, its licences and
  `SHA256SUMS`). `--box2d DIR` takes that artifact, unpacked; without it the files come from `PHYSICS_RELEASE`. Either way each file is checked
  against the SHA-256 in `PHYSICS_ENGINE`, and the licences go to `runtime/licences/`. Without `--physics` the runtime has no physics wheels and a
  sketch that imports it stops with "the runtime has no box2d-python file". `manifest.json` names the funground-physics commit, as it does funground's, and
  `make_release.py` refuses a runtime built from a checkout with uncommitted changes.
- **Measured** (19 December 2026, headless Chrome, one PC, 6 s of frames after the first; the examples unchanged, from the funground-physics checkout):
  the slowest and fastest of eight runs at normal speed, and one run with the page slowed. The time is from `run()` to the first frame with Python already
  started, the wheels downloaded from localhost and installed:

  | Example | Load, s | Frames a second | Frames a second, Chrome CPU 4x slower |
  |---|---|---|---|
  | 01 Falling ball | 0.60 to 1.16 | 51 to 57 | 56.5 |
  | 05 Bridge | 0.69 to 0.77 | 30 to 48 | 49.6 |
  | 08 Pinball | 1.35 to 1.96 | 52 to 57 | 55.9 |

  Pinball takes longer to load because it also gets `pygame-ce` and Pillow, which it does not use: its `lit.get(bumper, 0)`, a dictionary's `get`, looks like
  funground's `get()` to `ON_DEMAND`, which reads the source and cannot tell the two apart.

  The target was 30 frames a second at normal speed: met by all three in every run, by Bridge only just in its slowest. **The 4x column is not a real 4x slowdown for Python.** Chrome's CPU slowdown
  (`Emulation.setCPUThrottlingRate`, which `chrome_page.mjs --cpu-throttle 4` sets) slows the page's main thread only; sent to a worker it answers
  "Operation is only supported for pages, not workers", and Python runs in a worker. `physics.html` times one loop on both threads to show it: 4x slower on
  the page (about 450 ms against 85 ms), unchanged in a worker (about 150 ms). So the column shows the drawing on a slowed page, not the physics on a slowed CPU.
- **Tested** by `tools/test_runner.py --funground CHECKOUT --only-physics --physics CHECKOUT` (with `--cpu-throttle`, `--example` and `--seconds`), and by the whole run when it has `--physics`: a sketch
  without the import downloads no physics file and has no numpy; each example loads the two wheels and no numpy; a click drops a ball (01) or a crate (05),
  the key `w` drops a weight (05) and the left arrow lifts the flipper and lets it fall (08), each seen in the canvas pixels; a 3D sketch gets its message.

## Circuits (S-483)

`import funground_circuits` (the Night light and the other circuits examples; in the sketch or a `.py` file beside it) makes `worker.js`
load three things before the sketch starts, once per Python: from `runtime/wheels/` the pure-Python `funground-circuits` (232 KB, role
`funground-circuits`), and from `runtime/repath/` Repath's WebAssembly, which solves the circuits: `repath_wasm.js` (34 KB, role `repath-js`)
and `repath_wasm_bg.wasm` (1.2 MB, 333 KB gzipped, role `repath-wasm`). A sketch without that import asks for none of them. `ON_DEMAND` has the
entry, with `engines: ["repath"]`; `loadEngines` imports the script, starts the binary and registers the module as `repath_wasm`, the name
`funground_circuits/repath_engine.py` looks for. The bench draws with funground's own drawing and mouse names, so it needed nothing else.

- **Where they come from.** `build_runtime.py --circuits <funground-circuits checkout>` builds the wheel and records the checkout's commit in the
  manifest ("funground-circuits"). The engine is built on GitHub, never on the PC: funground-circuits' `build-engine` workflow runs on a pull request
  with the `build-engine` label and keeps `web/` and the licences as an artifact. Each file is checked against its SHA-256 in `REPATH_ENGINE`
  (`build_runtime.py`) and comes from `REPATH_RELEASE`, by its bare name, as `SOLID_ENGINE` does; `--repath <the artifact, unpacked>` takes them from
  there instead, checked against the same sums. Without `--circuits` the runtime has no circuits and a sketch that imports them stops with "the runtime
  has no funground-circuits file".
- **Measured** (19 December 2026, headless Chrome through Playwright, one PC, new profile each time). Python ready (Pyodide and funground, before any
  sketch) 7.3 to 8.3 s (33.6 s once, a slow download); the Night light's first frame, with the three files from a local server, 0.58 to 0.66 s; run again,
  0.05 to 0.07 s. **Frames a second, short of the target of 30:** 9.5 to 14.5 over three runs at normal speed (about 20 earlier the same day, on a
  faster moment of the same PC), and 12.2 to 13.0 with the page slowed 4 times. Chrome's slowdown reaches only the page, not the Python worker (see
  "2D physics"): a fixed loop of Python took 277 to 468 ms in both. So that column shows the drawing on a slowed page, not Python on a slowed CPU.
- **Where the frame goes.** Measured on a slower moment of the PC (10.5 to 13.5 frames a second): the Python step took 51 to 56 ms. The sketch's `draw()`
  was 17 to 19 ms of it, of which about 6 ms solving the circuit. Rendering after `draw()` returned was 30 to 33 ms, of which 15 to 17 ms building
  text outlines. Then 15 to 46 ms passed waiting for the next step, cause not found. Any sketch with a lot of text is affected (60 lines of text run at
  27.7 frames a second, 60 rectangles at 60). The fix belongs in funground, not here, and is not part of S-483.
- **Slider.** The pointer events of a mouse drag reach `f.mouse_x`, so the light sensor's slider works; the test drags it to dark and back and
  reads the LED's glow from the canvas.
- **Tested** by `tools/test_runner.py --only-circuits --circuits <checkout>` (the whole run adds it at normal speed when `--circuits` is given; `--cpu-throttle`
  as for physics): the manifest names the checkout's commit; the three requests of the first run and none for a sketch without circuits or for
  the next run; the Night light, unchanged from the checkout, runs; the slider to dark lights the LED and back to light puts it out. `--only-downloads`
  fails each of the three files in turn: the learner gets one plain sentence, and the sketch runs once the files can be had.

## Sound and the microphone (S-137)

funground makes every sound in Python and keeps its own clock; the worker posts each sound's samples (once) and its
play, pause, stop, volume and pan commands as `sound` messages, and `audio.js` plays them with Web Audio. pygame-ce is
not loaded. Design and message list: `docs/design/Web_Runner_Note.md` in funground, "Sound and microphone".

- A browser keeps a page silent until the visitor clicks or presses a key on it. `Run` is such a click, and the first
  click or key on the page also unlocks sound. A sound a sketch starts before that is skipped, with one line in the
  output (it is not an error), and is not started later.
- The microphone is opened when the sketch calls `mic.start()`: the browser asks permission, `microphone-worklet.js`
  (an AudioWorklet) posts chunks of 1024 mono samples, and the worker puts them into the ring buffer the desktop code
  fills. Until you allow it, `level()` is 0 and `pitch()` is `None`. A refusal is one line in the output. The
  microphone is never played back. Choosing a microphone by name (`sound.microphone("USB")`) is desktop-only.
- `sound.load()` reads 16-bit WAV files here; OGG and MP3 raise a `ValueError` that says so.

### Try the sound (for a person, with ears)

Serve the repository (`C:\Projects\playground\.venv\Scripts\python.exe tools/serve.py` from its root), open
`/runner/demo.html` in Chrome and pick an example (the sound ones are in the list).

1. `sound-02_write_a_tune`: press Run. You should hear a tune with a soft pad under it, starting at once, in tune and
   without clicks. Press Stop: the sound must stop at once.
2. `sound-03_sargam_over_a_drone`, `music-04_hear_a_raga`, `music-05_tala`: a drone or a tala that loops. Listen at
   the loop point for a click or a gap (the desktop version has none), and for the tala's accent on the first beat.
3. Left and right: in a sketch, `snd.pan(-1)` should come from the left speaker only, and `snd.pan(1)` from the right.
4. `sound-04_tuner` (or `music-06_see_your_voice`): Chrome asks to use the microphone. Allow it, then sing or whistle a
   steady note. The tuner should name your note, and the bar should move when you speak. Deny it once, to see the line
   in the output (reset it with the icon in the address bar).
5. Reload the page and press Run without clicking anywhere else first. Run is itself a click, so sound should play. To
   see the "Sound is off" line, start a sketch from code that runs on load.

Beyond that, listen for: a delay between a key press and its sound (Web Audio adds a few tens of milliseconds over the
desktop); crackling while a sketch draws heavily (the worker makes the samples and the page plays them, so heavy
drawing should not touch the audio); and a microphone that comes back out of the speakers (it must not).

## A USB board (S-343)

funground has no hardware commands. A sketch written for the desktop talks to a board with pyserial (`import serial`,
`serial.Serial(PORT, 115200)`, `link.write(b"...")`), and in the runner the same code runs unchanged: when a run's code
imports `serial` and Python has no real pyserial (Pyodide never has), `serial.js` installs a small stand-in as the module
`serial`: `Serial(port=None, baudrate=9600, timeout=None, **settings)` (the port name is ignored: the learner picks the board
in the browser), `write(bytes)` (returns the count), `readline()`, `read(size)`, `in_waiting`, `reset_input_buffer()`,
`close()`, `is_open`, `with`, and `SerialException`. Reading never waits, because a frame cannot pause for the page:
`readline()` gives a whole line when the board has sent one and `b""` otherwise, whatever the timeout.

Web Serial needs a click on the page, so the runner never opens a port. The page passes `onSerial` and answers with
`runner.serial(message)` (messages in `serial.js`): `{action: "status", available, reason}` once (kept, sent with every run),
then `{action: "data", bytes}` as the board sends. Writes come to `onSerial` as `{action: "write", bytes}` whether or not
the port is open yet, so the page queues them. A page that says nothing makes `Serial()` raise `SerialException("This page
cannot reach a USB board.")`, so the sketch's own `except` branch runs. Play (funground-hq.github.io, `play/board.js`) is
one such page: it shows a Connect bar and opens the port in Chrome or Edge on a computer.

## Demo, tests

- `runner/demo.html`: serve the repository with `tools/serve.py` (the venv's Python) and open `/runner/demo.html`.
  Not `python -m http.server`: on Windows it can cut a large wheel short, and Python never loads.
- `tools/test_runner.py --funground <checkout>`: headless Chrome, Session 1 and gallery examples against the goldens
  (byte for byte at 1x), Stop, errors, events, fonts on demand (request counts), saved files (`onFile`), and the host's packages (S-276: numpy and
  scikit-learn from Pyodide, small wheels built with `zipfile` and served from `tests/out/wheels/`; it needs the network for Pyodide's packages). Reports in `tests/out/` (git-ignored). `--dpr 1.25` checks a fractional
  scale (size and not blank); `--limit 1 --skip-scenarios [--profile DIR]` measures first load.
- `tools/test_runner.py --funground <checkout> --only-first-start` (S-432): the very first sketch, stopped while it starts, keeps its Python. `ready`
  therefore comes after the worker has started one small sketch that nobody sees (`warm_up` in `worker.js`, about 2 s): that time used to be
  part of the learner's first run, where a page that is not isolated could not stop it within a second.
- `tools/test_runner.py --funground <checkout> --only-downloads` (S-482): the libraries loaded on demand (`ml`, `solid`, and `physics` when the runtime has it) while
  their files cannot be downloaded. Each way to write the import gives the learner one sentence, "This sketch needs files that could not be downloaded. Check your
  internet connection, then run it again." (the details are in the browser's console); a sketch stopped before its download fails leaves the next one running; and the
  sketch runs once the files can be had. This page and the physics ones are opened by `tools/chrome_page.mjs` (Node and `playwright-core`).
- `tools/test_sound.py --funground <checkout>`: sound and the microphone (S-137) in headless Chrome with a fake microphone:
  the examples' sound commands against CPython's, audible output at the speakers, the fake microphone's level reaching
  the sketch, and the skip-before-a-gesture line. Report in `tests/out/sound_report.json`.
- `tools/test_models.py --ml-python <python with funground-ml>`: `ml.pose()` and `ml.hand()` (S-232) in headless Chrome, started by
  `tools/chrome_page.mjs` (Node and `playwright-core`, its own temporary profile). The same sketch (`tests/runner/models_sketch.py`) runs on the desktop
  with `onnxruntime` and in the runner with `onnxruntime-web`, on funground's two test photographs; every point must agree within 5 px.
  It also checks the download line and the cache (a second run reads the kept copy and asks the model site for nothing), the no-connection and wrong-checksum sentences, a camera sketch that loads no numpy or Pillow, and measures
  answers a second. The model site is answered from `ml/tests/.models` (`--live` downloads from huggingface.co for real). Report in `tests/out/models_report.json`.
- Numbers and how they were measured: `RESULTS.md`.

## Frames

funground hands each frame over as Cairo's bytes (BGRA, premultiplied) in a view valid only during the call. The
worker copies it once into a new buffer, converting to RGBA with straight alpha (what `ImageData` wants), and
transfers the buffer. Converting in the worker keeps the page's thread free; the copy is needed anyway.

## Known limits (S-153)

Measured results, criteria and noise caveats: `RESULTS.md`.

- Sound and microphone: S-137, above. Nobody has listened yet (the tests check the samples and that the speakers get a
  signal); the list above is for the maintainer.
- **images-01 is not byte-identical to its golden** (50,454 pixels): Pyodide's JPEG decoder differs from the desktop
  one (PNG decodes identically). The other 14 of the 15 cases are byte-identical at 1x; at `--dpr 1.25` all 15 give a
  full, non-blank frame of the right size. A funground-side decision is needed (see RESULTS.md).
- **First-load budget (S-139) not met on this estimate**: 12.4 MB for a plain sketch (about 10 to 14 s on 10 Mb/s;
  budget 10 s); a repeat visit took 3.3 to 5.5 s here (budget 3 s). Pictures add 2.56 MB (pygame-ce and Pillow) and
  about 1.2 s cold, only for sketches that need them. The bundled fonts were 2.42 MB of the funground wheel; since S-211 they are fetched on demand, which brings a first load of a sketch without text to
  about 10.1 MB (RESULTS.md, section 5).
- A function that needs pygame-ce and is missing from `ON_DEMAND` fails with "No module named 'pygame'":
  `tools/check_on_demand.py --funground <checkout>` finds such a function. `tint` is listed by hand.
- Chrome only was tried. Headless Chrome has no real vsync, so frame rates are not measured here.
- Each run needs a fresh worker (about 5 s on the slow test machine, hidden by `prewarm`).
- The maintainer ran the demo by hand in Chrome on 9 October 2026: animations, interaction, scripts and studios-03
  (an A4 script) render; code editing works. Two bugs found then are fixed: a script's frame was wiped when `started`
  set the canvas size, and at a fractional `devicePixelRatio` the page's rounding differed from funground's by a
  pixel. The canvas's backing size now comes only from the frames.
