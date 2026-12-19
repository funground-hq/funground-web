r"""Test the browser runner in headless Chrome (story S-153).

    C:\Projects\playground\.venv\Scripts\python.exe tools/test_runner.py --funground C:\Projects\playground-0.2 [--profile DIR] [--dpr 2]
    ... --only-stop   (only the stop pages of S-241: a busy sketch with and without the isolation headers, about 2 minutes)
    ... --only-solid   (only S-451's page: the solid library and its gallery examples)
    ... --only-physics --physics DIR [--cpu-throttle 1]   (only S-482's pages: funground-physics' examples in Play, and their speeds)
    ... --only-circuits --circuits <funground-circuits checkout> [--cpu-throttle 1 --cpu-throttle 4]   (only S-483's page: the Night light in Play, measured)
    ... --only-downloads   (only downloads.html: the libraries loaded on demand, with their downloads failing, about 30 s)
    ... --only-first-start   (only S-432's page: the very first sketch stopped while it starts, about 30 s)

Every form needs --funground. With --physics DIR the whole run has the physics pages too. The pages of S-482 are opened by
tools/chrome_page.mjs, which needs Node and playwright-core.

Needs runner/runtime/ (tools/build_runtime.py). A localhost server (this script) serves the repository, counts the
bytes it sends, hands tests/runner/test.html its list of cases, and receives the page's report and the canvas
snapshots. Chrome (--headless=new, its own profile) is started and stopped by its PID; the maintainer's Chrome is never
touched. By default the profile is new and deleted afterwards (a cold start); --profile DIR keeps it, so a second
run with the same DIR measures a warm start.

Pixel check: the runner's frame (1x) must equal the golden of tests/golden byte for byte, with two stated exceptions
(TOLERANCE): a sketch that loads a JPEG (D-101 a, the browser's libjpeg decodes colour edges a little differently) and a
picture scaled up (one step at the edge of the scaled picture, measured; cause unverified). A frame outside its
tolerance fails the run. Pillow reads the PNGs.
At another scale (--dpr 1.25) there is no golden: the check is that the frame is the golden's size times the scale
(to within a pixel) and not blank.
"""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import http.server
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter
from pathlib import Path

from PIL import Image

CHROME = r"C:\Users\samirj\AppData\Local\Google\Chrome\Application\chrome.exe"
REPO = Path(__file__).resolve().parent.parent
FLAGS = ["--no-first-run", "--no-default-browser-check", "--disable-renderer-backgrounding",
         "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"]
TYPES = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
         ".py": "text/plain", ".whl": "application/zip", ".jpg": "image/jpeg", ".svg": "image/svg+xml"}
PHYSICS_EXAMPLES = ("01_falling_ball", "05_bridge", "08_pinball")      # S-482: run unchanged, from the funground-physics checkout
NODE = os.environ.get("NODE", r"C:\sw\nodejs\node.exe")
FRAMES = 30                                                   # the golden frame of a sketch (tests/conftest.py run_sketch)

# How far a frame may differ from its golden, for the sketches that cannot be exact. A pixel's difference is its largest
# channel difference (0 to 255). "mean" bounds the average over all pixels, "p99" the 99th percentile, "max" every pixel.
# Measured 18 Oct 2026: images-01 (a JPEG) mean 0.57, p99 9, max 87; images-08 (a 160 x 120 GIF drawn at 480 x 360) two
# corner pixels off by 1.
TOLERANCE = {
    "jpeg": {"why": "a JPEG decodes a little differently in the browser (D-101 a, contract P4)", "mean": 1.0, "p99": 16},
    "images-08_play_a_take": {"why": "a scaled-up picture: one step at its top corners", "max": 1},
}
JPEG = re.compile(r"\.jpe?g\b", re.I)                         # a sketch that names a JPEG file loads one

# Session 1 (all with a golden) and six gallery examples: text, paths and path operations, a script with f.show(),
# pictures, marks and Grid, a clip loaded from a GIF (S-220), and a picture made see-through (S-218).
SESSION1 = [f"{n:02d}" for n in (1, 2, 3, 4, 5, 6, 7, 8, 9, 10)]
GALLERY = ["text-01_text", "paths-05_booleans", "basics-03_a_script", "images-01_load_image", "studios-03_rhythm",
           "images-08_play_a_take", "images-10_in_front_of_a_picture"]


def build_cases(funground: Path, runtime: Path) -> list[dict]:
    index = {e["id"]: e for e in json.loads((runtime / "examples" / "index.json").read_text(encoding="utf-8"))}
    cases = []
    for number in SESSION1:
        entry = next(e for i, e in index.items() if i.startswith("session1-" + number))
        golden = funground / "tests" / "golden" / (Path(entry["source"]).stem + ".png")
        cases.append({**entry, "golden": str(golden), "frames": FRAMES})
    for case_id in GALLERY:
        entry = index[case_id]
        source = (runtime / "examples" / entry["source"]).read_text(encoding="utf-8")
        is_script = not re.search(r"^f\.run\(", source, re.M)
        cases.append({**entry, "golden": str(funground / "tests" / "golden" / "gallery" / f"{case_id}.png"),
                      "frames": 1 if is_script else FRAMES})
    for case in cases:
        source = (runtime / "examples" / case["source"]).read_text(encoding="utf-8")
        case["tolerance"] = TOLERANCE.get(case["id"]) or (TOLERANCE["jpeg"] if JPEG.search(source) else None)
    return cases


def build_wheel(folder: Path, file: str, files: dict[str, str], requires: list[str] = ()) -> dict:
    """A tiny wheel written with zipfile (no pip, no network): the module(s) in `files`, and a .dist-info with METADATA, WHEEL and
    RECORD. The name and version come from the file name. Returns its file name and SHA-256."""
    name, version = file.split("-")[:2]
    dist = f"{name}-{version}.dist-info"
    metadata = f"Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n" + "".join(f"Requires-Dist: {r}\n" for r in requires)
    tag = "-".join(file.removesuffix(".whl").split("-")[-3:])
    files = {**files, f"{dist}/METADATA": metadata, f"{dist}/WHEEL": f"Wheel-Version: 1.0\nGenerator: test_runner\nRoot-Is-Purelib: true\nTag: {tag}\n"}
    record = []
    for path, text in files.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(text.encode()).digest()).rstrip(b"=").decode()
        record.append(f"{path},sha256={digest},{len(text.encode())}")
    files[f"{dist}/RECORD"] = "\n".join(record + [f"{dist}/RECORD,,"]) + "\n"
    with zipfile.ZipFile(folder / file, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, text in files.items():
            info = zipfile.ZipInfo(path, (2026, 11, 12, 0, 0, 0))        # a fixed date: the same bytes every build
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, text)
    return {"file": file, "sha256": hashlib.sha256((folder / file).read_bytes()).hexdigest()}


def build_test_wheels(folder: Path) -> dict:
    """S-276: the host wheels the packages scenario lists, in `folder` (which the test server serves), with index.json."""
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    wheels = {
        "good": build_wheel(folder, "fgtest_good-0.1.0-py3-none-any.whl", {"fgtest_good/__init__.py": 'VERSION = "0.1.0"\n\n\ndef hello(name):\n    return f"hello, {name}"\n'},
                            ['pytest ; extra == "test"', "sphinx; extra == 'docs'"]),
        "badsum": build_wheel(folder, "fgtest_badsum-0.1.0-py3-none-any.whl", {"fgtest_badsum/__init__.py": "VALUE = 1\n"}),
        "pandas": build_wheel(folder, "fgtest_pandas-0.1.0-py3-none-any.whl", {"fgtest_pandas/__init__.py": "VALUE = 2\n"}, ["pandas (>=2)"]),
        "numpy": build_wheel(folder, "fgtest_numpy-0.1.0-py3-none-any.whl",
                             {"fgtest_numpy/__init__.py": "def total():\n    import numpy as np\n    return int(np.arange(4).sum())\n"}, ["numpy>=1"]),
        "tag": build_wheel(folder, "fgtest_tag-0.1.0-cp312-cp312-win_amd64.whl", {"fgtest_tag/__init__.py": "VALUE = 3\n"}),
        "two": build_wheel(folder, "fgtest_two-0.1.0-py3-none-any.whl",
                           {"fgtest_two/__init__.py": "def both():\n    import fgtest_good\n    import numpy as np\n    return fgtest_good.hello('two') + ' ' + str(int(np.arange(4).sum()))\n"},
                           ["fgtest-good", "numpy"]),
    }
    (folder / "index.json").write_text(json.dumps(wheels, indent=1), encoding="utf-8")
    return wheels


# What makes a page cross-origin isolated (S-241): the two headers, and CORP so that the page's own worker and files may load under COEP.
ISOLATION_HEADERS = {"Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp",
                     "Cross-Origin-Resource-Policy": "cross-origin"}


def serve(cases: list[dict], snaps: Path, box: dict, done: threading.Event, sent: dict, requests: list[str], extra_headers: dict | None = None,
          folders: dict[str, Path] | None = None):
    """`requests` gets one entry per request, "GET /path"; the page asks for the ones since a mark. `extra_headers` go on every GET.
    `folders` serves other folders beside the repository, each under its URL folder: {"/physics/": <a funground-physics checkout>}."""
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"                           # keep-alive: a closed connection can cut a large body short

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/cases.json":
                self.reply(json.dumps(cases).encode(), ".json")
                return
            if path == "/requests.json":                         # the requests since the last "mark" entry, then a new mark
                since = next((i for i in range(len(requests) - 1, -1, -1) if requests[i].startswith("MARK")), -1)
                self.reply(json.dumps(requests[since + 1:]).encode(), ".json")
                return
            requests.append(f"GET {path}")
            prefix, root = next(((p, folder) for p, folder in (folders or {}).items() if path.startswith(p)), ("/", REPO))
            target = Path(os.path.normpath(root / path.removeprefix(prefix).lstrip("/")))      # not resolve(): runner/runtime may be a link to a built runtime elsewhere
            if root not in target.parents or not target.is_file():
                self.send_error(404)
                return
            data = target.read_bytes()
            sent[path] = sent.get(path, 0) + len(data)
            if "/runtime/fonts/" in path and box.get("font_mode") == "compress":      # what GitHub Pages does to a font
                self.reply(gzip.compress(data), target.suffix, headers={"Content-Encoding": "gzip"})
            elif "/runtime/fonts/" in path and box.get("font_mode") == "corrupt":     # same length, last byte changed
                self.reply(data[:-1] + bytes([data[-1] ^ 0xFF]), target.suffix)
            else:
                self.reply(data, target.suffix)

        def reply(self, data: bytes, suffix: str, status: int = 200, headers: dict | None = None):
            self.send_response(status)
            self.send_header("Content-Type", TYPES.get(suffix, "application/octet-stream"))
            self.send_header("Content-Length", str(len(data)))
            for name, value in {**(extra_headers or {}), **(headers or {})}.items():
                self.send_header(name, value)
            self.end_headers()
            for i in range(0, len(data), 65536):                # the default single write stalls on large bodies here
                self.wfile.write(data[i:i + 65536])
                self.wfile.flush()

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path.startswith("/snap"):
                query = dict(p.split("=") for p in self.path.split("?")[1].split("&"))
                Image.frombuffer("RGBA", (int(query["w"]), int(query["h"])), body, "raw", "RGBA", 0, 1).save(snaps / f"{query['id']}.png")
            elif self.path.startswith("/fontmode"):                 # ?mode=compress, corrupt or off: how the fonts are served
                box["font_mode"] = self.path.split("mode=")[1]
            elif self.path == "/mark":
                requests.append("MARK")
            elif self.path == "/log":
                print(f"page: {body.decode()}", file=sys.stderr, flush=True)
            else:
                box["report"] = json.loads(body)
                done.set()
            self.reply(b"ok", ".txt")                             # with a length: on keep-alive a bodiless reply never ends

        def log_message(self, *args):
            pass

    class Server(http.server.ThreadingHTTPServer):
        request_queue_size = 128

        def handle_error(self, request, client_address):
            if not isinstance(sys.exc_info()[1], ConnectionError):   # Chrome closing an idle keep-alive connection is normal
                super().handle_error(request, client_address)

    server = Server(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def pixel_check(case: dict, snaps: Path) -> dict:
    actual, golden = Image.open(snaps / f"{case['id']}.png"), Image.open(case["golden"])
    if actual.size != golden.size:
        return {"id": case["id"], "identical": False, "why": f"size {actual.size} vs golden {golden.size}"}
    a, g = actual.convert("RGB").tobytes(), golden.convert("RGB").tobytes()
    result = {"id": case["id"], "identical": a == g, "size": list(actual.size)}
    if a == g:
        return {**result, "differing_pixels": 0, "passed": True}
    diffs = sorted(max(abs(a[i] - g[i]), abs(a[i + 1] - g[i + 1]), abs(a[i + 2] - g[i + 2])) for i in range(0, len(a), 3))
    measured = {"mean": round(sum(diffs) / len(diffs), 3), "p99": diffs[len(diffs) * 99 // 100], "max": diffs[-1]}
    limits = case.get("tolerance") or {}
    passed = bool(limits) and all(measured[k] <= limits[k] for k in ("mean", "p99", "max") if k in limits)
    return {**result, "differing_pixels": sum(1 for d in diffs if d), **measured, "passed": passed,
            "tolerance": limits.get("why")}


def scale_check(case: dict, snaps: Path, dpr: float) -> dict:
    """At a scale other than 1: the frame has the golden's size times `dpr` (within a pixel) and has more than one colour."""
    actual, golden = Image.open(snaps / f"{case['id']}.png"), Image.open(case["golden"])
    expected = [golden.size[0] * dpr, golden.size[1] * dpr]
    close = all(abs(a - e) <= 1 for a, e in zip(actual.size, expected))
    colours = len(actual.convert("RGB").getcolors(maxcolors=1 << 24) or [])
    return {"id": case["id"], "size": list(actual.size), "expected_size": expected, "size_ok": close, "colours": colours, "blank": colours <= 1}


def check_capabilities(ready: dict | None, checks: dict[str, bool]) -> dict[str, bool]:
    """S-275: every word in `ready`'s capabilities has checks named after it (\"stdin: ...\"), and they all pass."""
    words = (ready or {}).get("capabilities") or []
    tested = {word: [ok for name, ok in checks.items() if name.startswith(word + ": ")] for word in words}
    return {"capabilities: ready lists what the runner can do, and every word has passing checks of its own": (
        bool(words) and all(results and all(results) for results in tested.values()))}


def check_packages(packages: dict) -> dict[str, bool]:
    """S-276: the host's packages. Every name starts with "packages: " (S-275: the capability word has checks of its own)."""
    checks: dict[str, bool] = {}
    has = lambda files, part: any(part in n for n in files)
    end = lambda run: run["output"][-1] if run["output"] else ""
    offers = lambda name, rest: f"ModuleNotFoundError: This page does not offer {name}. {rest}"
    numpy, sklearn = packages["numpy"], packages["sklearn"]
    checks["packages: numpy, on import, is fetched by the run that imports it and not at ready, and works"] = (
        not has(numpy["atReady"], "/numpy-")
        and numpy["numpy"]["output"] == ["45 6.0"] and numpy["numpy"]["ended"] == "ended"
        and any("/numpy-" in n and n.endswith(".whl") for n in numpy["afterRun"])
        and set(numpy["info"]["versions"]) == {"python", "pyodide"})
    checks["packages: a second run that imports numpy again works in the same worker"] = numpy["again"]["output"] == ["45 6.0"]
    checks["packages: scikit-learn, install at start, is fetched before ready, with its dependencies, and a model fits"] = (
        has(sklearn["atReady"], "/scikit_learn-") and has(sklearn["atReady"], "/scipy-") and has(sklearn["atReady"], "/numpy-")
        and sklearn["sklearn"]["output"] == ["2.0 1.0"] and sklearn["sklearn"]["ended"] == "ended")
    checks["packages: the versions of what was loaded at start are in info.versions"] = (
        {"python", "pyodide", "scikit-learn", "scipy", "numpy"} <= set(sklearn["versions"]) and sklearn["versions"]["scikit-learn"][0].isdigit())
    outside = numpy["outside"]
    checks["packages: an import outside the list gives the plain sentence, the learner's file and line, and the file stops there"] = (
        outside["ended"] == "error" and outside["output"][0] == "before" and len(outside["output"]) == 2
        and offers("pandas", "It offers: numpy.") in outside["output"][1] and 'File "main.py", line 2' in outside["output"][1]
        and "No module named" not in outside["output"][1] and "<runner>" not in outside["output"][1]
        and "micropip" not in outside["output"][1] and "loadPackage" not in outside["output"][1])
    checks["packages: an import outside the list fetches nothing, and a dotted import names its top-level package"] = (
        not has(numpy["afterOutside"], "pandas") and not has(numpy["afterOutside"], "scikit_learn")
        and offers("sklearn", "It offers: numpy.") in end(numpy["outsideDotted"]))
    checks["packages: check() gives the same sentence in its error"] = (
        numpy["checked"]["tests"] == [] and offers("pandas", "It offers: numpy.") in numpy["checked"]["error"]
        and 'File "main.py", line 1' in numpy["checked"]["error"])
    checks["packages: Python's own library and a module in the run folder are never touched"] = numpy["folder"]["output"] == ["3", "library ok"]
    checks["packages: with packages: [] only Python's own library is offered, and says so"] = (
        packages["empty"]["outside"]["ended"] == "error" and offers("numpy", "It offers Python's own library only.") in end(packages["empty"]["outside"])
        and packages["empty"]["library"]["output"] == ["2"])
    session = packages["session"]
    checks["packages: funground and numpy together: a sketch uses both, and a frame is drawn"] = (
        session["sketch"]["started"]["ok"] is True and session["sketch"]["output"] == ["6"] and session["drawn"] >= 1
        and "pycairo" in session["versions"])
    checks["packages: in the funground runner an import outside the list gives the sentence, at the top of the file and inside draw()"] = (
        session["outside"]["ended"] == "error" and offers("pandas", "It offers: funground, numpy.") in end(session["outside"])
        and 'File "main.py", line 2' in end(session["outside"])
        and session["loop"]["ended"] == "error" and offers("pandas", "It offers: funground, numpy.") in end(session["loop"])
        and 'File "main.py", line 4' in end(session["loop"])
        and not has(session["outside"]["output"] + session["loop"]["output"], "micropip"))
    wheels = packages["wheels"]
    good_file = "fgtest_good-0.1.0-py3-none-any.whl"
    checks["packages: a host wheel is fetched when a run imports it, not at ready; its checksum is right and it installs and imports"] = (
        not any("/wheels/" in r for r in wheels["requestedAtReady"]) and any(r.endswith(good_file) for r in wheels["requestedAfter"])
        and wheels["good"]["output"] == ["hello, Ada"] and wheels["good"]["ended"] == "ended")
    bad = f"Refused fgtest_badsum-0.1.0-py3-none-any.whl: its SHA-256 is {wheels['sha']['badsum']}, the host listed {'0' * 64}. It was not installed."
    checks["packages: a wheel whose checksum differs is refused with the sentence, and the run does not start"] = (
        wheels["badsum"]["ended"] == "error" and wheels["badsum"]["output"] == [bad])
    checks["packages: a wheel that requires a package the page does not offer is refused, naming it"] = (
        wheels["pandas"]["ended"] == "error"
        and wheels["pandas"]["output"] == ["fgtest-pandas needs pandas, which this page does not offer. Add it to packages."])
    checks["packages: a wheel that requires numpy installs when numpy is listed, and numpy is loaded for it"] = (
        wheels["withNumpy"]["output"] == ["6"] and wheels["withNumpy"]["ended"] == "ended")
    checks["packages: a wheel that requires another host wheel installs both"] = wheels["two"]["output"] == ["hello, two 6"]
    tag_start = "Refused fgtest_tag-0.1.0-cp312-cp312-win_amd64.whl: its tag is cp312-cp312-win_amd64, and this page takes only py3-none-any, py2.py3-none-any, cp314-cp314-pyemscripten_"
    checks["packages: a wheel built for another platform is refused, naming its file and tag"] = (
        wheels["tag"]["ended"] == "error" and len(wheels["tag"]["output"]) == 1
        and wheels["tag"]["output"][0].startswith(tag_start) and wheels["tag"]["output"][0].endswith("It was not installed."))
    checks["packages: a run after a refused wheel works in the same worker"] = wheels["unrelated"]["output"] == ["no wheel needed"]
    checks["packages: install at start installs the wheel before ready and reports its version; a wheel refused at start fails createRunner"] = (
        wheels["start"]["versions"].get("fgtest-good") == "0.1.0" and wheels["start"]["run"]["output"] == ["0.1.0"]
        and has(wheels["start"]["fetched"], good_file) and wheels["startBad"] == bad and wheels["startTag"].startswith(tag_start))
    fetched = numpy["afterOutside"] + sklearn["afterRun"] + wheels["fetched"] + wheels["start"]["fetched"]
    checks["packages: nothing is requested from pypi.org or files.pythonhosted.org, and no micropip is loaded"] = (
        not has(fetched, "pypi.org") and not has(fetched, "pythonhosted") and not has(fetched, "micropip"))
    rejected = packages["rejected"]
    checks["packages: createRunner rejects options that cannot work, each with one plain sentence"] = (
        rejected["notList"] == 'createRunner(): packages must be a list, for example ["numpy"].'
        and rejected["notEntry"] == "createRunner(): each entry of packages must be a package name or a wheel written as {name, url, sha256}."
        and rejected["noSha"] == 'createRunner(): the wheel "x" in packages needs a name, a url and a sha256 of 64 hexadecimal characters.'
        and rejected["noName"] == "createRunner(): the wheel in packages needs a name, a url and a sha256 of 64 hexadecimal characters."
        and rejected["install"] == 'createRunner(): install must be "on import" or "at start".')
    checks["packages: a name Pyodide does not have rejects createRunner, naming it"] = (
        rejected["unknown"] == '"pandsa" is not a package Pyodide has, so this page cannot offer it.')
    return checks


def check_sources(ready: dict | None) -> dict[str, bool]:
    """S-277: a full start takes svgelements and pypdf from its own runtime folder and asks PyPI for nothing."""
    names = [r["name"] for r in (ready or {}).get("resources", [])]
    from_pypi = [n for n in names if "pypi.org" in n or "pythonhosted.org" in n]
    own = [n for n in names if "/runtime/wheels/" in n and ("svgelements-" in n or "pypdf-" in n)]
    return {"run: a full start fetches nothing from PyPI, and svgelements and pypdf from its own runtime": (
        bool(names) and not from_pypi and len(own) == 2)}


def check_scenarios(scenarios: dict) -> dict[str, bool]:
    """Pass or fail for the scenarios with an exact answer: fonts on demand (S-211) and saved files (S-212)."""
    checks: dict[str, bool] = {}
    fonts = scenarios.get("fonts")
    if fonts:
        used = lambda run, name: any(r.endswith(f"/{name}.bin") and r.startswith("GET") for r in run["requests"])
        checks["fonts: a sketch with no text fetches no font file"] = fonts["no_text"]["ok"] and not any(r.startswith("GET") for r in fonts["no_text"]["requests"])
        checks["fonts: text fetches DejaVuSans and no other font"] = (fonts["hello"]["ok"] and used(fonts["hello"], "DejaVuSans.ttf")
            and not any("Noto" in r for r in fonts["hello"]["requests"]))
        checks["fonts: emoji and Devanagari fetch their Noto fonts"] = (fonts["rich"]["ok"] and used(fonts["rich"], "NotoEmoji-Regular.ttf")
            and used(fonts["rich"], "NotoSansDevanagari-Regular.ttf"))
        every = fonts["every_font"]
        checks["fonts: every bundled font in the manifest is readable at its size"] = (len(fonts["manifest_fonts"]) >= 7
            and every["sizes"] == every["expected"])
    saves = scenarios.get("saves")
    if saves:
        checks["files: out.png and out.pdf are each reported once, with their magic bytes"] = (
            sorted(saves["names"]) == ["out.pdf", "out.png"] and bool(saves["png"]) and bool(saves["pdf"])
            and saves["png"]["magic"] and saves["png"]["type"] == "image/png"
            and saves["pdf"]["magic"] and saves["pdf"]["type"] == "application/pdf")
    if fonts:
        compressed, corrupt = fonts.get("compressed", {}), fonts.get("corrupt", {})
        checks["fonts: a host that compresses fonts still fetches only the fonts a sketch uses, and text renders"] = (
            compressed.get("ok") and not compressed.get("output") and compressed.get("inked", 0) > 50
            and used(compressed, "DejaVuSans.ttf") and not any("Noto" in r for r in compressed["requests"]))
        checks["fonts: a font whose bytes differ from the manifest gives an error naming it"] = (
            "DejaVuSans.ttf" in "".join(corrupt.get("output", [])) and "manifest" in "".join(corrupt.get("output", [])))
    script = scenarios.get("script_saves")
    if script:
        checks["files: a script's SVG and GIF are reported"] = (bool(script["svg"]) and bool(script["gif"]) and script["svg"]["type"] == "image/svg+xml"
            and script["svg"]["has_svg"] and script["gif"]["magic"] and script["gif"]["type"] == "image/gif")
    web = scenarios.get("web_fonts")
    if web:
        first, second, bad = web.get("first", {}), web.get("second", {}), web.get("unreachable", {})
        name = "fonts/DejaVuSans-Bold.ttf.bin"
        checks["web fonts: the first run downloads the address once and sends the copy and fonts/sources.json"] = bool(
            first.get("ok") and sorted(first.get("names", [])) == [name, "fonts/sources.json"]
            and first.get("sources", {}).get("DejaVuSans-Bold.ttf.bin", "").endswith("/runner/runtime/fonts/DejaVuSans-Bold.ttf.bin")
            and len(first.get("requests", [])) == 1)
        checks["web fonts: a second run given the kept files reads no network"] = bool(
            second.get("ok") and not second.get("requests") and not second.get("output"))
        checks["web fonts: an address that cannot be reached gives the plain sentence"] = (
            "could not download" in "".join(bad.get("output", [])) and "Add file" in "".join(bad.get("output", [])))
    stdin = scenarios.get("stdin")
    if stdin:
        texts = lambda run: [line["text"] for line in run["output"]]
        two = texts(stdin["two"])
        checks["stdin: two lines are read in order, each prompt is sent before its read"] = (
            two[:3] == ["Your name? ", "Age? ", "Ada is 12"] and "never" not in two)
        checks["stdin: a third input() raises the plain EOFError sentence, with no frame of the runner's"] = (
            stdin["two"]["ended"] == "error" and two[3:4] == ["third? "]
            and "EOFError: input() has no more lines to read: this run was given 2." in two[-1]
            and 'File "main.py", line 4' in two[-1] and "<runner>" not in two[-1] and "<exec>" not in two[-1])
        checks["stdin: sys.stdin.readline() reads the same lines"] = texts(stdin["readline"]) == ["'first\\n' 'second'"]
        checks["stdin: a last line without a newline is sent when the run ends, and not with the next run"] = (
            texts(stdin["partial"]) == ["a", "no newline"] and texts(stdin["next"]) == ["next run"])
        none = texts(stdin["none"])
        checks["stdin: without stdin input() shows its prompt, then one plain sentence (S-279; a reused worker forgets the lines)"] = (
            none[:2] == ["before", "Your name? "]
            and "RuntimeError: Play cannot wait for typing yet. Run this on your computer, or put the answer in the code." in none[-1]
            and "OSError" not in none[-1] and "<runner>" not in none[-1] and "<exec>" not in none[-1])
        checks["stdin: stdin that is not a list of strings gives one clear error"] = (
            stdin["bad"]["ok"] is False and any("stdin must be a list of strings" in t for t in texts(stdin["bad"])))
    check = scenarios.get("checks")
    if check:
        basic = check["basic"]
        by_name = {t["name"]: t for t in basic["tests"]}
        checks["check: every test is answered in order, one passing and one failing with its own message"] = (
            basic["error"] is None and [t["name"] for t in basic["tests"]] == ["passes", "message", "bare", "other", "sees", "changes", "unchanged"]
            and by_name["passes"] == {"name": "passes", "passed": True, "message": ""}
            and by_name["message"]["passed"] is False and by_name["message"]["message"] == "total should be 11")
        checks["check: a bare assert gives a plain sentence with its line"] = (
            by_name["bare"]["passed"] is False and by_name["bare"]["message"] == "This check failed: assert total == 11")
        checks["check: another exception gives a plain sentence"] = (
            by_name["other"]["passed"] is False and by_name["other"]["message"] == "The check raised NameError: name 'totl' is not defined")
        checks["check: a test sees the learner's function and names, output (with the input() prompt) and source"] = (
            by_name["passes"]["passed"] and by_name["sees"]["passed"] and basic["output"] == "Name? Hello, Ada\n")
        checks["check: stdin lines reach the learner's input() and nothing is streamed as output"] = (
            basic["output"].startswith("Name? Hello, Ada") and check["streamed"] == 0)
        checks["check: one test's change to a name is not seen by the next, and what a test prints is discarded"] = (
            by_name["changes"]["passed"] and by_name["unchanged"]["passed"] and "nowhere" not in basic["output"])
        raises = check["raises"]
        checks["check: learner code that raises gives error from the learner's file, with its line, and no tests"] = (
            raises["tests"] == [] and raises["output"] == "1\n" and 'File "main.py", line 3' in raises["error"]
            and "print(totl)" in raises["error"] and "NameError: name 'totl' is not defined" in raises["error"]
            and "<runner>" not in raises["error"] and "<exec>" not in raises["error"] and "run_checks" not in raises["error"])
        checks["check: a syntax error gives error with the line and no tests"] = (
            check["syntax"]["tests"] == [] and 'File "main.py", line 1' in check["syntax"]["error"]
            and "SyntaxError" in check["syntax"]["error"])
        checks["check: input() with no lines given raises in the learner's code, as a plain run does"] = (
            check["noInput"]["tests"] == [] and "RuntimeError: Play cannot wait for typing yet." in check["noInput"]["error"]
            and 'File "main.py", line 1' in check["noInput"]["error"])
        runs_out = check["runsOut"]
        checks["check: input lines running out give the plain EOFError sentence, with no frame of the runner's"] = (
            runs_out["tests"] == [] and runs_out["output"] == "A? B? "
            and "EOFError: input() has no more lines to read: this run was given 1." in runs_out["error"]
            and 'File "main.py", line 2' in runs_out["error"] and "<runner>" not in runs_out["error"])
        checks["check: tests that are not a list of {name, code} give an error and no tests"] = (
            check["badTests"]["tests"] == [] and "tests must be a list" in check["badTests"]["error"])
        after = check["after"]
        checks["check: a normal run() after a check behaves as before"] = (
            after["ok"] is True and after["ended"] == "ended" and after["output"] == ["after a check"])
    alone = scenarios.get("pyodide_alone")
    if alone:
        names = lambda resources: [r["name"] for r in resources]
        texts = lambda run: [line["text"] for line in run["output"]]
        seen = names(alone["resources"])
        wheels = ("funground-", "pycairo-", "uharfbuzz-", "skia_pathops-")
        checks["run: Pyodide alone (packages: []) fetches Python itself and no funground wheel, no C-extension wheel, no manifest.json and no font"] = (
            any(n.endswith("pyodide.asm.wasm") for n in seen)
            and not any("/runtime/" in n or "manifest.json" in n or "/wheels/" in n or "/fonts/" in n or any(w in n for w in wheels) for n in seen))
        checks["run: Pyodide alone reports its Python and Pyodide versions, and the same capabilities"] = (
            set(alone["info"]["versions"]) == {"python", "pyodide"} and alone["info"]["versions"]["python"].startswith("3.14")
            and alone["info"]["capabilities"] == ["run", "stop", "stdin", "check", "packages"])
        plain = alone["plain"]
        checks["run: Pyodide alone runs a plain script that prints, reads input lines and its files, and the run ends with the size it was given"] = (
            texts(plain) == ["Name? ", "Hello, Ada", "from a file", "no newline"] and plain["ended"] == "ended"
            and plain["started"] == {"ok": True, "width": 321, "height": 123})
        raises = texts(alone["raises"])
        checks["run: Pyodide alone trims an error to the learner's file and line"] = (
            alone["raises"]["ended"] == "error" and raises[0] == "start" and len(raises) == 2
            and raises[1].startswith('Traceback (most recent call last):\n  File "main.py", line 3')
            and "ZeroDivisionError" in raises[1] and "<runner>" not in raises[1] and "<exec>" not in raises[1])
        said = 'ModuleNotFoundError: This runner was started without funground, so "import funground" cannot work here.'
        imports, from_import = texts(alone["imports"]), texts(alone["fromImport"])
        checks["run: Pyodide alone gives a plain sentence for import funground, with the learner's file and line, and the file stops there"] = (
            alone["imports"]["ended"] == "error" and imports[0] == "before" and len(imports) == 2 and said in imports[1]
            and 'File "main.py", line 2' in imports[1] and "No module named" not in imports[1] and "<runner>" not in imports[1])
        checks["run: Pyodide alone gives the same sentence for from funground import"] = (
            alone["fromImport"]["ended"] == "error" and len(from_import) == 1 and said in from_import[0]
            and 'File "main.py", line 1' in from_import[0])
        checks["run: Pyodide alone runs the next file in the same worker after an error"] = (
            texts(alone["after"]) == ["still works"] and alone["after"]["ended"] == "ended")
        answer = {t["name"]: t for t in alone["checked"]["tests"]}
        checks["run: check() answers in Pyodide alone as in a full runner"] = (
            alone["checked"]["error"] is None and alone["checked"]["output"] == "6\n" and answer["six"] == {"name": "six", "passed": True, "message": ""}
            and answer["wrong"] == {"name": "wrong", "passed": False, "message": "no"})
        default = names(alone["default_resources"])
        checks["run: the default runner still fetches manifest.json, the funground wheel and the three C-extension wheels"] = (
            any(n.endswith("/runtime/manifest.json") for n in default)
            and all(any(f"/wheels/{w}" in n for n in default) for w in wheels))
    packages = scenarios.get("packages")
    if packages:
        checks.update(check_packages(packages))
    errors = scenarios.get("errors")
    if errors:
        said = [line["text"] for line in errors["output"]]
        checks["run: a file runs, its print() reaches the page, and its error names the learner's file and line"] = (
            errors["started"] is True and "hello 42" in said
            and any("ZeroDivisionError" in s and 'File "bad.py", line 5' in s for s in said))
    stop = scenarios.get("stop")
    if stop:
        checks["stop: stop() ends a sketch stuck in while True at once, the page stays alive, and the next run works"] = (
            stop["stop_call_ms"] < 100 and stop["frames_after_stop"] == 0 and stop["page_beats_in_1s"] >= 10
            and stop["next_run_ok"] is True)
    keeps = scenarios.get("keeps")
    if keeps:
        first, second, ended, stopped = keeps["first"], keeps["second"], keeps["ended"], keeps["stopped"]
        checks["keep: a running sketch's keep reports studio/001.png, .py and .json, each once, with the right bytes"] = (
            first.get("ok") is True and sorted(first["files"]) == ["studio/001.json", "studio/001.png", "studio/001.py"]
            and sorted(keeps["names"]) == sorted(first["files"])
            and keeps["png"]["magic"] and keeps["png"]["type"] == "image/png" and keeps["py"]["same"]
            and keeps["json"]["note"] == "I kept the gold one" and keeps["json"]["sketch"] == "keeper.py" and keeps["json"]["size"] == [120, 80])
        checks["keep: a second keep is studio/002"] = second.get("ok") is True and sorted(second["files"]) == [
            "studio/002.json", "studio/002.png", "studio/002.py"]
        checks["keep: a script that has finished drawing can still be kept"] = (
            keeps["scriptOk"] and ended.get("ok") is True and "studio/001.png" in ended["files"] and "studio/001.png" in keeps["endedNames"])
        checks["keep: a stopped sketch answers 'not running' and writes nothing"] = (
            stopped.get("ok") is False and "not running" in stopped["reason"] and not keeps["stoppedFiles"])
    fatal = scenarios.get("fatal")
    if fatal:
        checks["fatal: after Python fails fatally a reused runner says onRestart once and the next run works (S-333)"] = (
            fatal["ordinary"]["ended"] == "error" and fatal["restartsAfterOrdinary"] == 0
            and fatal["crash"]["ended"] == "error" and fatal["restarts"] == 1
            and fatal["next"]["ended"] == "ended" and "alive 42" in fatal["next"]["output"])
        checks["fatal: onRestart says why (failed) and its ready resolves when the new Python has loaded"] = (
            fatal.get("reason") == "failed" and fatal.get("readied") == "loaded")
    return checks


def check_stop_pages(isolated: dict | None, plain: dict | None) -> dict[str, bool]:
    """S-241, D-150 a: a busy sketch under the isolation headers stops at once and keeps its worker; without them it is as before
    (the worker is ended after STOP_WAIT_MS and a new Python starts). Either way the learner sees no KeyboardInterrupt, and the next
    sketch's output is its own. A page that gave no report (None: Chrome timed out) fails every check."""
    checks: dict[str, bool] = {}
    clean = lambda run: "KeyboardInterrupt" not in run["learnerSaw"] and "Traceback" not in run["learnerSaw"]
    isolated, plain = isolated or {}, plain or {}
    checks["stop (isolated): the page is cross-origin isolated"] = isolated.get("isolated") is True and not isolated.get("fatal")
    checks["stop (not isolated): the page is not cross-origin isolated"] = plain.get("isolated") is False and not plain.get("fatal")
    for name, where in (("draw", "in draw()"), ("top", "at the top")):
        run = isolated.get("runs", {}).get(name)
        checks[f"stop (isolated): a sketch busy {where} stops in under 200 ms with no restart"] = bool(
            run and run["stopMs"] < 200 and run["restarted"] == 0)
        checks[f"stop (isolated): after a busy {name} the learner sees no KeyboardInterrupt and the next sketch's output is its own"] = bool(
            run and clean(run) and run["nextOk"] and run["nextOutput"] == f"next after {name}")
        run = plain.get("runs", {}).get(name)
        checks[f"stop (not isolated): a busy {name} still waits, then ends its worker, and the next sketch runs"] = bool(
            run and run["stopMs"] >= 900 and run["restarted"] == 1 and run["reason"] == "stop" and clean(run) and run["nextOk"]
            and run["nextOutput"] == f"next after {name}")
    return checks


BATCH = 3            # cases per Chrome start: a long chain of worker boots in one page stalled on this machine (see the README)


def check_stop_often(page: dict | None) -> dict[str, bool]:
    """funground #27: on an isolated page, Stop at any moment of an ordinary sketch shows the learner nothing, keeps its worker,
    and Python still answers afterwards."""
    if page is None or page.get("fatal"):
        return {"stop_often: the page finished": False}
    stops = page["stops"]
    return {
        "stop_often: the page was isolated": page["isolated"] is True,
        f"stop_often: all {page['tries']} stops were made": len(stops) == page["tries"],
        "stop_often: no stop showed the learner an error": all("Error" not in s["saw"] and "Traceback" not in s["saw"] for s in stops),
        "stop_often: no stop ended its worker": all(s["restarted"] == 0 for s in stops),
        "stop_often: Python answers after the stops": page["after"]["ok"] and "still talking" in page["after"]["output"],
    }


def check_first_start(page: dict | None) -> dict[str, bool]:
    """S-432: on a page that is not isolated, the very first sketch starts quickly and a Stop in the middle of its start keeps Python;
    and a sketch stopped while its packages download never starts, so the next sketch is alone."""
    if page is None or page.get("fatal"):
        return {"first_start: the page finished": False}
    return {
        "first_start: the page was not isolated": page["isolated"] is False,
        "first_start: nothing was shown or printed before the first run": page["framesBefore"] == 0 and page["outputBefore"] == "",
        "first_start: the first sketch has started within 100 ms": page["first"]["ok"],
        "first_start: stopping the first sketch keeps its Python": page["firstRestarts"] == 0,
        "first_start: a sketch left while its packages download does not start": "left" not in page["nextOutput"],
        "first_start: the next sketch runs": page["nextOk"] and "next frame 5" in page["nextOutput"],
    }


CIRCUITS_FPS_TARGET = 30                                       # frames a second the Night light should reach at normal speed (S-483)

def run_circuits(args, rates: list[int]) -> tuple[dict, dict[str, bool]]:
    """S-483: circuits.html, a Chrome for each CPU slowdown of the page, with the funground-circuits checkout's examples served at
    /circuits-examples/. Returns the pages by slowdown, and the checks. The last dark frame of each is kept in tests/out/."""
    folders = {"/circuits-examples/": args.circuits.resolve() / "examples"}
    pages, checks = {}, {}
    for rate in rates:
        pages[rate] = run_chrome_page("circuits.html", args.timeout, rate, folders)
        data = (pages[rate] or {}).pop("snapshot", None)
        if data:
            (REPO / "tests" / "out").mkdir(parents=True, exist_ok=True)
            (REPO / "tests" / "out" / f"circuits_x{rate}.png").write_bytes(base64.b64decode(data.split(",", 1)[1]))
        checks.update(check_circuits(pages[rate], rate))
    checks.update(check_circuits_commit(git_commit(args.circuits)))
    return pages, checks


def check_circuits_commit(commit: str) -> dict[str, bool]:
    """The runtime's manifest names the commit funground-circuits was built from."""
    manifest = json.loads((REPO / "runner" / "runtime" / "manifest.json").read_text(encoding="utf-8"))
    return {"circuits: the manifest names the commit funground-circuits was built from": manifest.get("funground-circuits", {}).get("commit") == commit}


def check_circuits(page: dict | None, rate: int) -> dict[str, bool]:
    """S-483: circuits load only for a sketch that imports them, once; the Night light runs unchanged and its slider switches the LED.
    The frame rate is measured and reported by the caller, never a check (the target is stated and a miss is reported)."""
    if page is None or page.get("fatal"):
        return {f"circuits x{rate}: the page finished": False}
    led = page.get("led", {})
    checks = {
        "a sketch without circuits asks for nothing of circuits or Repath": page["plain"]["ok"] and page["plain"]["requests"] == [],
        "the Night light runs": page["first"]["ok"] and page["first"]["frames"] > 0,
        "the first run loads the circuits wheel, Repath's script and its binary": page["first"]["ok"] and len(page["first"]["requests"]) == 3,
        "the next run loads nothing": page["again"]["ok"] and page["again"]["requests"] == [],
        "the slider to dark lights the LED": led.get("dark", 0) > led.get("start", 0) + 50,
        "the slider back to light puts it out": led.get("bright", 1 << 30) < led.get("dark", 0) / 4,
    }
    return {f"circuits x{rate}: {name}": ok for name, ok in checks.items()}


def mesh_is_closed(data: bytes) -> bool:
    """Whether every mesh in a 3MF file is a closed solid facing outward, as a slicer needs: each edge of each triangle is
    met by exactly one other triangle, which runs along it the other way, and the volume is positive."""
    with zipfile.ZipFile(io.BytesIO(data)) as package:
        models = [ET.fromstring(package.read(name)) for name in package.namelist() if name.endswith(".model")]
    meshes = [mesh for model in models for mesh in model.findall(".//{*}mesh")]
    for mesh in meshes:
        points = [tuple(float(v.get(axis)) for axis in "xyz") for v in mesh.findall(".//{*}vertex")]
        triangles = [tuple(int(t.get(corner)) for corner in ("v1", "v2", "v3")) for t in mesh.findall(".//{*}triangle")]
        edges = Counter((t[i], t[(i + 1) % 3]) for t in triangles for i in range(3))
        if any(count != 1 or edges[(b, a)] != 1 for (a, b), count in list(edges.items())):
            return False
        volume = 0.0
        for (ax, ay, az), (bx, by, bz), (cx, cy, cz) in (tuple(points[i] for i in t) for t in triangles):
            volume += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)
        if volume <= 0:
            return False
    return bool(meshes)


def check_solid(page: dict | None) -> dict[str, bool]:
    """S-451: the solid library loads only for a sketch that imports it, once; its gallery examples run unchanged; what they save is
    a closed solid with a 3MF type."""
    if page is None or page.get("fatal"):
        return {"solid: the page finished": False}
    saved = {f["name"]: f["type"] for e in page["examples"] for f in e["files"]}
    checks = {
        "solid: a sketch without solids asks for no solid wheel and has no numpy":
            page["plain"]["ok"] and page["plain"]["requests"] == [] and "numpy False" in page["plain"]["output"],
        "solid: the first sketch with solids loads the two wheels": page["first"]["ok"] and len(page["first"]["requests"]) == 2,
        "solid: the next run loads nothing": page["again"]["ok"] and page["again"]["requests"] == [],
        "solid: there are examples": len(page["examples"]) > 0,
    }
    checks.update({f"solid: {e['id']} runs and draws": e["ok"] and e["frames"] > 0 for e in page["examples"]})
    for name in ("name_tag.3mf", "twisted_vase.3mf"):
        checks[f"solid: {name} is a closed solid"] = (name in page["kept"] and saved[name] == "model/3mf"
                                                      and mesh_is_closed(base64.b64decode(page["kept"][name])))
    return checks


def git_commit(checkout: Path) -> str:
    return subprocess.run(["git", "-C", str(checkout), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()


def check_physics(page: dict, commit: str) -> dict[str, bool]:
    """S-482: a sketch without physics downloads nothing of it and has no numpy; a 3D sketch is told that Play has 2D only; each physics
    example runs unchanged with the mouse and keys working; the first load asks for the two wheels and cffi, and for no numpy. *commit*
    is the funground-physics checkout's: the runtime's manifest must name it."""
    manifest = json.loads((REPO / "runner" / "runtime" / "manifest.json").read_text(encoding="utf-8"))
    checks = {"physics: the manifest names the commit funground-physics was built from": manifest.get("funground-physics", {}).get("commit") == commit}
    plain = page["plain"]
    if plain is None or plain.get("fatal"):
        checks["physics: the plain page finished"] = False
    else:
        ours = lambda r: any(w in r for w in ("box2d", "funground_physics", "cffi"))
        three = plain["three"]
        checks["physics: a sketch without physics downloads none of it and has no numpy"] = (
            plain["ok"] and not any(ours(r) for r in plain["requests"]) and "numpy False" in plain["output"])
        checks["physics: a 3D sketch is told, with no advice to install anything, that 3D does not run in Play yet"] = (
            not three["ok"] and "3D physics does not run in Play yet" in three["output"] and "pip" not in three["output"])
    for run in page["runs"]:
        name = f"physics: {run['name']}" + (f" with the page {run['throttle']}x slower" if run["throttle"] != 1 else "")
        checks[f"{name} runs and draws"] = bool(run.get("ok")) and not run.get("fatal") and run["fps"] > 0
        if run["throttle"] != 1 or not checks[f"{name} runs and draws"]:
            continue
        asked = run["requests"]
        checks[f"{name} loads Box2D and funground-physics and no numpy"] = (
            any("box2d_python" in r for r in asked) and any("funground_physics" in r for r in asked) and not any("numpy" in r for r in asked))
        for kind, worked in run["input"].items():
            if kind in ("click", "key"):
                checks[f"{name}: the {kind} works"] = worked
    return checks


def check_downloads(page: dict | None) -> dict[str, bool]:
    """S-482: for each library loaded on demand: every form of its import is seen; a download that fails gives the learner one plain
    sentence; a sketch stopped before its download failed leaves the next one alone; and the sketch runs once the files can be had."""
    if page is None or page.get("fatal"):
        return {"downloads: the page finished": False}
    sentence = "This sketch needs files that could not be downloaded. Check your internet connection, then run it again."
    checks = {"downloads: there are libraries": len(page["libraries"]) > 0}
    for library in page["libraries"]:
        name = f"downloads: {library['name']}"
        for failed in library["failed"]:
            checks[f"{name}: without {failed['file']}, {failed['line']!r} gives one plain sentence"] = not failed["ok"] and failed["output"] == sentence
        checks[f"{name}: a stopped sketch whose download fails leaves the next sketch running"] = (
            library["next"]["refused"] and library["next"]["ok"] and library["next"]["running"] and library["next"]["output"] == "")
        checks[f"{name}: it runs once the files can be downloaded"] = library["again"]["ok"] and library["again"]["output"] == "loaded"
    return checks


def run_chrome_page(page: str, timeout: int, cpu_throttle: int = 1, folders: dict[str, Path] | None = None) -> dict | None:
    """One Chrome start by tools/chrome_page.mjs (Playwright), for a page of tests/runner that needs what that script can do: every request
    the page and its workers make, failing downloads, a slowed page. *page* may have a query, *folders* are serve()'s. Returns the page's
    report; None if there was none within *timeout* seconds or the script ended early (its errors are on stderr)."""
    box: dict = {}
    done = threading.Event()
    server = serve([], REPO / "tests" / "out", box, done, {}, [], folders=folders)
    command = [NODE, str(REPO / "tools" / "chrome_page.mjs"), "--url", f"http://127.0.0.1:{server.server_port}/tests/runner/{page}",
               "--timeout", str(timeout), "--cpu-throttle", str(cpu_throttle)]
    node = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
    print(f"node pid {node.pid}: {page} x{cpu_throttle}", file=sys.stderr, flush=True)
    try:
        while not done.wait(1) and node.poll() is None:            # the script ends by itself after its --timeout
            pass
    finally:
        node.stdin.close()                                         # it closes Chrome and ends when its input does
        try:
            node.wait(30)
        except subprocess.TimeoutExpired:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(node.pid)], capture_output=True)
        server.shutdown()
    return box.get("report")


def run_physics(args, cpu_throttles: list[int]) -> tuple[dict, dict[str, bool]]:
    """S-482: the plain page, then each example at each CPU slowdown, a Chrome each; the mouse and keys are tried at normal speed."""
    folders = {"/physics/": args.physics.resolve()}
    page = {"plain": run_chrome_page("physics.html?mode=plain", args.timeout, folders=folders), "runs": []}
    for name in args.example or PHYSICS_EXAMPLES:
        for rate in cpu_throttles:
            query = f"mode=example&name={name}&input={int(rate == 1)}&seconds={args.seconds}&worker=1"
            page["runs"].append({"name": name, "throttle": rate, **(run_chrome_page(f"physics.html?{query}", args.timeout, rate, folders) or {})})
    return page, check_physics(page, git_commit(args.physics))


def run_batch(cases: list[dict], scenarios: bool, args, snaps: Path, sent: dict, log_path: Path,
              page: str = "test.html", extra_headers: dict | None = None) -> dict | None:
    """One Chrome start: its page runs these cases (and the scenarios if asked) and posts one report; None on timeout."""
    box: dict = {}
    done = threading.Event()
    server = serve(cases, snaps, box, done, sent, [], extra_headers)
    profile = args.profile or Path(tempfile.mkdtemp(prefix="chrome_runner_"))
    query = f"?scenarios={int(scenarios)}&prewarm={0 if args.no_prewarm else 1}"
    command = [CHROME, "--headless=new", "--enable-logging=stderr", f"--user-data-dir={profile}", *FLAGS]
    if args.dpr != 1:
        command.append(f"--force-device-scale-factor={args.dpr}")
    command.append(f"http://127.0.0.1:{server.server_port}/tests/runner/{page}{query if page == 'test.html' else ''}")
    with open(log_path, "ab") as log:                         # the page's console and crashes
        chrome = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=log)
        print(f"chrome pid {chrome.pid}: {[c['id'] for c in cases]}{' + scenarios' if scenarios else ''}", file=sys.stderr, flush=True)
        try:
            finished = done.wait(args.timeout)
        finally:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(chrome.pid)], capture_output=True)
            server.shutdown()
            time.sleep(1)
            if not args.profile:
                shutil.rmtree(profile, ignore_errors=True)
    return box["report"] if finished else None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--funground", required=True, type=Path)
    parser.add_argument("--profile", type=Path, help="keep and reuse this Chrome profile (a second run is a warm start)")
    parser.add_argument("--dpr", type=float, default=1, help="device scale factor (the byte-for-byte pixel check is for 1)")
    # 900: the scenarios now load scikit-learn (S-276, about 28 MB and 20 to 50 s cold) on top of everything else; a picture batch
    # takes far less, and the limit only matters when something hangs
    parser.add_argument("--timeout", type=int, default=900, help="seconds per Chrome start")
    parser.add_argument("--no-prewarm", action="store_true", help="the runner starts a worker only when a run needs it")
    parser.add_argument("--limit", type=int, help="run only the first N cases (for debugging)")
    parser.add_argument("--skip-scenarios", action="store_true", help="only the examples")
    parser.add_argument("--only-stop", action="store_true", help="only the stop pages (S-241): a busy sketch, with and without isolation headers")
    parser.add_argument("--only-stop-often", action="store_true",
                        help="only stop_often.html (funground #27): an ordinary sketch stopped at random moments, isolated")
    parser.add_argument("--only-first-start", action="store_true",
                        help="only first_start.html (S-432): the very first sketch stopped while it starts, not isolated")
    parser.add_argument("--only-physics", action="store_true", help="only physics.html (S-482): the funground-physics examples; needs --physics")
    parser.add_argument("--only-downloads", action="store_true", help="only downloads.html (S-482): the libraries loaded on demand, with failing downloads")
    parser.add_argument("--only-circuits", action="store_true", help="only circuits.html (S-483): the Night light in Play; needs --circuits")
    parser.add_argument("--circuits", type=Path, help="the funground-circuits checkout the runtime was built with: its Night light is run too")
    parser.add_argument("--physics", type=Path, help="the funground-physics checkout the runtime was built with: its examples are run too")
    parser.add_argument("--example", action="append", help="physics: only this example (name without .py); repeatable")
    parser.add_argument("--cpu-throttle", type=int, action="append",
                        help="with --only-...: run at this CPU slowdown of the page; repeatable (default 1 and 4)")
    parser.add_argument("--seconds", type=int, default=6, help="physics: how long frames are counted for each example")
    parser.add_argument("--only-solid", action="store_true", help="only solid.html (S-451): the solid library and its gallery examples")
    parser.add_argument("--only-interrupt-tojs", action="store_true",
                        help="only interrupt_tojs.html (funground #27): what Pyodide raises when the stop signal lands in toJs()")
    args = parser.parse_args()

    runtime = REPO / "runner" / "runtime"
    out = REPO / "tests" / "out"
    if args.only_physics:
        if not args.physics:
            parser.error("--only-physics needs --physics")
        page, checks = run_physics(args, args.cpu_throttle or [1, 4])
        print(json.dumps({"page": page, "checks": checks}, indent=1))
        return 0 if all(checks.values()) else 1
    if args.only_downloads:
        page = run_chrome_page("downloads.html", args.timeout)
        checks = check_downloads(page)
        print(json.dumps({"page": page, "checks": checks}, indent=1))
        return 0 if all(checks.values()) else 1
    if args.only_interrupt_tojs:
        out.mkdir(parents=True, exist_ok=True)
        log_path = out / "chrome.log"
        log_path.write_bytes(b"")
        page = run_batch([], False, args, out, {}, log_path, "interrupt_tojs.html", ISOLATION_HEADERS)
        print(json.dumps({"page": page}, indent=1))
        return 0 if page is not None and not page.get("fatal") else 1
    if args.only_stop_often:
        out.mkdir(parents=True, exist_ok=True)
        log_path = out / "chrome.log"
        log_path.write_bytes(b"")
        page = run_batch([], False, args, out, {}, log_path, "stop_often.html", ISOLATION_HEADERS)
        checks = check_stop_often(page)
        print(json.dumps({"page": page, "checks": checks}, indent=1))
        return 0 if page is not None and all(checks.values()) else 1
    if args.only_first_start:
        out.mkdir(parents=True, exist_ok=True)
        log_path = out / "chrome.log"
        log_path.write_bytes(b"")
        page = run_batch([], False, args, out, {}, log_path, "first_start.html")
        checks = check_first_start(page)
        print(json.dumps({"page": page, "checks": checks}, indent=1))
        return 0 if all(checks.values()) else 1
    if args.only_circuits:
        if not args.circuits:
            parser.error("--only-circuits needs --circuits")
        pages, checks = run_circuits(args, args.cpu_throttle or [1, 4])
        print(json.dumps({"pages": pages, "checks": checks, "fps_target": CIRCUITS_FPS_TARGET}, indent=1))
        return 0 if all(checks.values()) else 1
    if args.only_solid:
        out.mkdir(parents=True, exist_ok=True)
        log_path = out / "chrome.log"
        log_path.write_bytes(b"")
        page = run_batch([], False, args, out, {}, log_path, "solid.html")
        checks = check_solid(page)
        for name, data in (page or {}).pop("kept", {}).items():       # to open in a slicer
            (out / name).write_bytes(base64.b64decode(data))
        print(json.dumps({"page": page, "checks": checks}, indent=1))
        return 0 if all(checks.values()) else 1
    if args.only_stop:
        out.mkdir(parents=True, exist_ok=True)
        log_path = out / "chrome.log"
        log_path.write_bytes(b"")
        pages = {mode: run_batch([], False, args, out, {}, log_path, "stop.html", headers)
                 for mode, headers in (("isolated", ISOLATION_HEADERS), ("plain", None))}
        checks = check_stop_pages(pages["isolated"], pages["plain"])
        print(json.dumps({"pages": pages, "checks": checks}, indent=1))
        return 0 if all(page is not None for page in pages.values()) and all(checks.values()) else 1
    cases = build_cases(args.funground.resolve(), runtime)[:args.limit]
    build_test_wheels(out / "wheels")
    snaps = out / "snaps"
    shutil.rmtree(snaps, ignore_errors=True)
    snaps.mkdir(parents=True)
    log_path = out / "chrome.log"
    log_path.write_bytes(b"")
    sent: dict = {}
    started = time.perf_counter()

    batches = [(cases[i:i + BATCH], False) for i in range(0, len(cases), BATCH)]
    if not args.skip_scenarios:
        batches.append(([], True))
    report: dict = {"cases": [], "scenarios": {}, "batches": [], "timeouts": []}
    for batch, scenarios in batches:
        result = run_batch(batch, scenarios, args, snaps, sent, log_path)
        if result is None:
            report["timeouts"].append([c["id"] for c in batch] or "scenarios")
            continue
        report["cases"] += result.get("cases", [])
        report["scenarios"].update(result.get("scenarios", {}))
        report["batches"].append({k: result.get(k) for k in ("first_load_ms", "first_frame_ms", "fatal")})
        report.setdefault("ready", result.get("ready"))
    report["wall_s"] = round(time.perf_counter() - started, 1)
    report["server_bytes"] = sent
    taken = [c for c in cases if (snaps / f"{c['id']}.png").exists()]
    if args.dpr == 1:
        report["pixels"] = [pixel_check(c, snaps) for c in taken]
    else:
        report["scaled"] = [scale_check(c, snaps, args.dpr) for c in taken]
    report["checks"] = check_scenarios(report["scenarios"])
    if not args.skip_scenarios:                                    # S-241: two more Chrome starts, one with the isolation headers
        report["stop_pages"] = {mode: run_batch([], False, args, snaps, sent, log_path, "stop.html", headers)
                                for mode, headers in (("isolated", ISOLATION_HEADERS), ("plain", None))}
        report["checks"].update(check_stop_pages(report["stop_pages"]["isolated"], report["stop_pages"]["plain"]))
        report["first_start"] = run_batch([], False, args, snaps, sent, log_path, "first_start.html")      # S-432: one more start
        report["checks"].update(check_first_start(report["first_start"]))
        solid = run_batch([], False, args, snaps, sent, log_path, "solid.html")                            # S-451: and one more
        report["checks"].update(check_solid(solid))
        report["solid"] = {k: v for k, v in (solid or {}).items() if k != "kept"}
        report["downloads"] = run_chrome_page("downloads.html", args.timeout)                              # S-482: failing downloads
        report["checks"].update(check_downloads(report["downloads"]))
        if args.physics:                                                                                   # S-482: and the physics pages
            report["physics"], checks = run_physics(args, [1])
            report["checks"].update(checks)
        if args.circuits:                                                                                  # S-483: and the Night light
            report["circuits"], checks = run_circuits(args, [1])
            report["checks"].update(checks)
    report["checks"].update(check_sources(report.get("ready")))
    if not args.skip_scenarios:
        report["checks"].update(check_capabilities(report.get("ready"), report["checks"]))
    (out / "report.json").write_text(json.dumps(report, indent=1), encoding="utf-8")
    summary = {k: v for k, v in report.items() if k not in ("server_bytes", "ready", "cases")}
    summary["cases"] = [{k: c.get(k) for k in ("id", "start_ms", "frame_ms", "error")} for c in report["cases"]]
    print(json.dumps(summary, indent=1))
    failed_pixels = [p["id"] for p in report.get("pixels", []) if not p.get("passed")]
    if failed_pixels:
        print("frames outside their tolerance:", failed_pixels)
    return 1 if (report["timeouts"] or any(b["fatal"] for b in report["batches"]) or not all(report["checks"].values())
                 or failed_pixels) else 0


if __name__ == "__main__":
    sys.exit(main())
