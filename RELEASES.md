# funground-web releases

One section per release, newest first (ADR-008). Each says what changed for a page that uses the runner, and which
funground it was built with. `tools/make_release.py` takes a release's notes from its section and refuses a version
without one. The release workflow (`.github/workflows/release.yml`) makes a draft; nothing is published until the
maintainer publishes it.

## 0.2.0 (draft, not released)

The runner built from funground **v0.2.0** (the tag; funground 0.2.0 and funground-ml 0.1.0 on PyPI, 15 Dec), on
Pyodide **314.0.8**. Made by the Release workflow with `version` 0.2.0 and `funground` v0.2.0, after MakerFest
(9-10 January 2027); the maintainer publishes it (S-446, PLT-4).

- Pyodide 314.0.8 instead of 314.0.7 (PLT-1, Q6): the same packages, each with the same SHA-256; only Pyodide's core
  files changed.
- Python that stops: Stop no longer shows a learner "ConversionError" (funground #27, S-432); a Python that fails
  fatally (a wasm trap, out of memory) is replaced, and `onRestart` says why and gives a `ready` promise (S-333,
  S-241).
- Boards: a sketch that imports `serial` gets a pyserial stand-in, and the page opens the USB board with Web Serial
  after one Connect click (S-343).
- Models: `askModels` asks before downloading a model the browser has not stored (S-364); a body is followed in a
  camera's pictures (S-328); `ml.doodle` and `ml.doodle_shape` in Play, with `guess.drawing` equal to the desktop's
  to the bit (S-414, spike 39); the canvas takes a finger drag on a phone (D-208 a).
- What the runtime carries: funground's lesson sketches (S-402), `examples/make/` (S-409), an example's imported
  helper files (S-321) and the data a gallery helper names, with the word games' files fetched from the Hub and
  checked by SHA-256 (S-427).

## 0.1.0 (20 November 2026)

The first release: the runner as Play and the github.dev extension use it on 19 November 2026.

- What a release holds: the runner's scripts (`runner/files.json`), `runtime/` (funground's wheels, the WebAssembly
  wheels from funground-cairo-wasm, svgelements and pypdf, the fonts, `models.json`, `completions.json` and the
  examples), the runner's `README.md`, `LICENSE`, and `release.json`, which lists every other file with its size and
  SHA-256 and names the funground version built in.
- What the runner can do (`ready`'s `capabilities`): `run`, `stop`, `stdin`, `check`, `packages`.
- Since there were no releases before: input lines for `input()` (S-272), a check message (S-273), the capability
  list (S-275), a runner started without funground (S-274), the host's packages (S-276), no requests to PyPI
  (S-277), `input()` without lines says Play cannot wait for typing yet (S-279), `onModel` (S-307).
- Not in the release: Pyodide and onnxruntime-web (the runner loads them from the addresses in `release.json`,
  `uses`, unless the host gives its own), and this repository's checks and test sketches.
