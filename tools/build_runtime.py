r"""Fill runner/runtime/ with what the browser runner loads from its own origin (story S-153).

    C:\Projects\playground\.venv\Scripts\python.exe tools/build_runtime.py --funground C:\Projects\playground-0.2

Standard library only; nothing is installed. It writes, under runner/runtime/ (git-ignored):

    fonts/         funground's bundled font files, one per file in funground/fonts/ (S-211), named <font>.bin. They are
                   NOT in the funground wheel: worker.js makes each a lazy file in the wheel's fonts folder, so the
                   browser fetches a font only when funground opens it (RESULTS.md, section 5)
    wheels/        the three C-extension wheels (pycairo, uharfbuzz, skia-pathops) downloaded from the
                   funground-cairo-wasm release and checked against that release's SHA256SUMS.txt,
                   and the funground wheel built from the checkout given by --funground
    wheels/svgelements-*.whl, wheels/pypdf-*.whl  funground's two pure-Python dependencies, at the exact versions and
                   SHA-256 in DEPENDENCIES, role "dependency" (S-277): worker.js installs them from here, so a page never
                   asks PyPI for them. An existing file with the right hash is kept, so a rebuild needs no network for them
    completions.json  the checkout's funground/completions.json (names, signatures, colours and option words), role
                   "completions": the VS Code extension's suggestions (S-205) are made from it, so they always match the
                   funground this runtime runs
    examples/      the checkout's gallery, Session 1, course, lesson and make examples, with an index.json, for demo.html and Play
    wheels/funground_ml-*.whl  funground-ml (S-232), built from the checkout's ml/ folder: pure Python, role "funground-ml".
                   worker.js installs it, without its dependencies, only for a sketch that imports ml (ON_DEMAND)
    wheels/funground_solid-*.whl  funground-solid (S-451), built from the checkout's solid/ folder: pure Python, role
                   "funground-solid". worker.js installs it only for a sketch that imports solid, with the next one
    wheels/manifold3d-*.whl  the engine funground-solid uses, from the funground-manifold-wasm release, at the SHA-256 in
                   SOLID_ENGINE, role "manifold3d"; its licences are in licences/, role "licence"
    wheels/funground_physics-*.whl  funground-physics (S-482), built from the checkout given by --physics: pure Python, role
                   "funground-physics". worker.js installs it only for a sketch that imports funground_physics, with the next one
    wheels/box2d_python-*.whl  Box2D built for Pyodide (by funground-physics' build-engine workflow), from the folder given by
                   --box2d or from PHYSICS_RELEASE, at the SHA-256 in PHYSICS_ENGINE, role "box2d-python"; its licences are
                   in licences/. It is C and needs Pyodide's cffi, not numpy
    wheels/funground_circuits-*.whl  funground-circuits (S-483), built from a funground-circuits checkout (--circuits): pure Python, role
                   "funground-circuits". worker.js installs it only for a sketch that imports funground_circuits, with Repath
    repath/        Repath's WebAssembly (roles "repath-js" and "repath-wasm"), from the funground-circuits build-engine workflow's
                   artifact (--repath), or from REPATH_RELEASE, at the SHA-256 in REPATH_ENGINE, with its licences (role "licence")
    models.json    the model files funground-ml uses (address, size, SHA-256, and which two make each task), written from
                   ml/funground_ml/_models.py, so that the browser and the desktop check the same files; role "models"
    manifest.json  every file with its role, size and SHA-256; worker.js installs the wheels it lists. Also the branch and commit of
                   each checkout used ("funground", "funground-physics", "funground-circuits"), and whether it had uncommitted changes

Why the files are copied here and not fetched from GitHub by the page: a release download carries no
CORS header, so a browser page cannot read it.

The funground wheel is a zip written by this script, following the wheel format (PEP 427, PEP 566),
because the venv has no build backend (setuptools is not installed, and building in an isolated
environment would install it). What goes in is read from the checkout's pyproject.toml, so the two
cannot drift: the same packages, the same package-data patterns, the same metadata. One difference, on
purpose: the gallery examples and their pictures (packages funground.examples and
funground.gallery_images, 4 MB) are left out. A page does not need them to run a sketch, and the site
fetches examples one at a time (see EXAMPLES below). The bundled fonts (funground/fonts/*.ttf, 4.2 MB, 2.4 MB in a
wheel) are left out too, and served from runtime/fonts/ instead (S-211).
"""
from __future__ import annotations

import argparse
import ast
import base64
import hashlib
import importlib.util
import json
import re
import shutil
import subprocess
import sys
import time
import tomllib
import urllib.request
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
RELEASE = "https://github.com/funground-hq/funground-cairo-wasm/releases/download/v0.1.0-wasm/"
C_WHEELS = ("pycairo", "uharfbuzz", "skia_pathops")            # name prefixes of the wheels in that release
# funground's pure-Python dependencies (S-277): each wheel at one exact version, with the SHA-256 PyPI published for it, so a
# file that differs is refused even if PyPI were to serve it. A new version is a change here, made on purpose.
DEPENDENCIES = {
    "svgelements-1.9.6-py2.py3-none-any.whl": "8a5cf2cc066d98e713d5b875b1d6e5eeb9b92e855e835ebd7caab2713ae1dcad",
    "pypdf-6.20.0-py3-none-any.whl": "f003fc2014814d264fe7dd3f9d435c158e23e1a85a2233f87a0a2d6d21c914ad",
}
# The engine of the solid library (S-451): manifold3d built for Pyodide, at one exact release (S-449), each file with its
# SHA-256. The licences go beside it: the wheel is compiled from manifold (Apache-2.0) and nanobind (BSD-3-Clause).
SOLID_RELEASE = "https://github.com/funground-hq/funground-manifold-wasm/releases/download/v0.1.0/"
SOLID_ENGINE = {
    "wheels/manifold3d-4.0.0-cp314-cp314-pyemscripten_2026_0_wasm32.whl": "f2daf44dce119e47b39b0cd847add995d496f2cf4871333757c2f3134b97ccf3",
    "licences/LICENSE-manifold3d-Apache-2.0.txt": "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    "licences/LICENSE-nanobind-BSD-3-Clause.txt": "f305091a4e57805870b217a28ea4b1f16610eece8457d2370f822a9696b75836",
}
# The 2D engine of funground-physics (S-482): Box2D built for Pyodide by that repository's build-engine workflow, each file with its
# SHA-256. The release address is where the maintainer publishes the workflow's artifact; until then --box2d DIR (the artifact,
# unpacked) is used, and checked against the same sums. The licences go beside the wheel.
PHYSICS_RELEASE = "https://github.com/funground-hq/funground-physics/releases/download/box2d-wasm-v3.2.0rc1/"
PHYSICS_ENGINE = {
    "wheels/box2d_python-3.2.0rc1-cp314-cp314-pyemscripten_2026_0_wasm32.whl": "177ed82680f6ccc19f0623589229803e7456bd719fdfd1b7e0133a3212350d90",
    "licences/box2d_python-3.2.0rc1-LICENSE": "72abbaea8f4775f6dca1aa5379a944ea99300f85e672b663141d80f38309bbb8",
    "licences/box2d_python-3.2.0rc1-LICENSE-Box2D": "68a3e676d7e94093b102d5cba0d4e04af812040d6f230c3db67a6664574e43d2",
}
# The engine of the circuits library (S-483): Repath built for the browser by funground-circuits' build-engine workflow (run 50501171834),
# each file with its SHA-256. A release's files have no folders, so each is there by a bare name (distinct within the release). The release
# address is where the maintainer publishes the workflow's artifact; until then --repath DIR (the artifact, unpacked) is used, and checked
# against the same sums. REPATH_FILES: the name in the release -> (the path in the artifact, the path in the runtime, the role).
REPATH_RELEASE = "https://github.com/funground-hq/funground-circuits/releases/download/repath-wasm-v0.1.0/"
REPATH_ENGINE = {
    "repath_wasm.js": "1c63e09a602844c23c0fc3e0a0a8e34b3b46a19277bfdc75e563baf6873cd7a9",
    "repath_wasm_bg.wasm": "2a0fafc086ba37d559310b233bcf734360c4d24eb7b7d478b1d4533bedc7ec98",
    "LICENSE-repath-MIT.txt": "e2b38a188a44256e7674b5da7ef30bcf1193fc157b57e4ed4d718fd241fa23ff",
    "THIRD_PARTY_NOTICES-repath.txt": "7922262927709505056019503221e93e6eda484b67ab8b89d74ad98888cf0beb",
}
REPATH_FILES = {
    "repath_wasm.js": ("web/repath_wasm.js", "repath/repath_wasm.js", "repath-js"),
    "repath_wasm_bg.wasm": ("web/repath_wasm_bg.wasm", "repath/repath_wasm_bg.wasm", "repath-wasm"),
    "LICENSE-repath-MIT.txt": ("licences/LICENSE-repath-MIT.txt", "licences/LICENSE-repath-MIT.txt", "licence"),
    "THIRD_PARTY_NOTICES-repath.txt": ("licences/THIRD_PARTY_NOTICES.txt", "licences/THIRD_PARTY_NOTICES-repath.txt", "licence"),
}
ZIP_TIME = (2026, 1, 1, 0, 0, 0)                               # fixed, so the same source gives the same wheel
FONT_SUFFIXES = (".ttf", ".otf", ".ttc")                       # the bundled fonts: left out of the wheel, served from fonts/
FONT_URL_SUFFIX = ".bin"                                       # a neutral file type, not .ttf
EXAMPLE_FOLDERS = ("gallery", "session1", "course", "lessons", "make")   # under <funground>/examples/ (course: S-216; lessons: S-402; make: S-409, the box sketches)


# ---- downloads

def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def download_c_wheels(out: Path) -> list[Path]:
    """The release's three wheels, each checked against SHA256SUMS.txt. An existing file with the right hash is kept."""
    sums = {}
    for line in fetch(RELEASE + "SHA256SUMS.txt").decode().splitlines():
        digest, _, name = line.strip().partition(" *")
        if name:
            sums[name] = digest
    found = []
    for prefix in C_WHEELS:
        names = [n for n in sums if n.startswith(prefix + "-")]
        if len(names) != 1:
            raise SystemExit(f"SHA256SUMS.txt should list exactly one {prefix} wheel, it lists {names}")
        name = names[0]
        target = out / name
        if not (target.exists() and sha256(target.read_bytes()) == sums[name]):
            print(f"downloading {name}")
            target.write_bytes(fetch(RELEASE + name))
        if sha256(target.read_bytes()) != sums[name]:
            target.unlink()
            raise SystemExit(f"{name}: SHA-256 does not match SHA256SUMS.txt")
        found.append(target)
    return found


def keep_c_wheels(out: Path, manifest: Path) -> list[Path]:
    """Offline: the C-extension wheels already in `out`, each checked against the SHA-256 the last build recorded."""
    recorded = {Path(f["name"]).name: f["sha256"] for f in json.loads(manifest.read_text(encoding="utf-8"))["files"] if f["role"] == "c-extension"}
    if not recorded:
        raise SystemExit("--offline needs an earlier build: runner/runtime/manifest.json lists no C-extension wheels")
    found = []
    for name, digest in recorded.items():
        target = out / name
        if not target.exists() or sha256(target.read_bytes()) != digest:
            raise SystemExit(f"{name} is missing or differs from manifest.json: build once without --offline")
        found.append(target)
    return found


def dependency_wheels(out: Path, offline: bool) -> list[Path]:
    """funground's pure-Python dependencies (DEPENDENCIES), each checked against its pinned SHA-256. An existing file with the
    right hash is kept; otherwise PyPI says where the file is (its JSON API), and what comes back must match the pin."""
    found = []
    for name, digest in DEPENDENCIES.items():
        target = out / name
        if not (target.exists() and sha256(target.read_bytes()) == digest):
            if offline:
                raise SystemExit(f"{name} is missing or differs from DEPENDENCIES: build once without --offline")
            project, version = name.split("-")[:2]
            release = json.loads(fetch(f"https://pypi.org/pypi/{project}/{version}/json"))
            url = next((f["url"] for f in release["urls"] if f["filename"] == name), None)
            if url is None:
                raise SystemExit(f"PyPI lists no {name} for {project} {version}")
            print(f"downloading {name}")
            target.write_bytes(fetch(url))
        if sha256(target.read_bytes()) != digest:
            target.unlink()
            raise SystemExit(f"{name}: SHA-256 does not match DEPENDENCIES")
        found.append(target)
    return found


def solid_engine(out: Path, offline: bool) -> list[Path]:
    """manifold3d's wheel and its licences (SOLID_ENGINE) under *out*, each checked against its pinned SHA-256. An existing
    file with the right hash is kept."""
    found = []
    for name, digest in SOLID_ENGINE.items():
        target = out / name
        if not (target.exists() and sha256(target.read_bytes()) == digest):
            if offline:
                raise SystemExit(f"{name} is missing or differs from SOLID_ENGINE: build once without --offline")
            print(f"downloading {target.name}")
            data = fetch(SOLID_RELEASE + target.name)
            if sha256(data) != digest:
                raise SystemExit(f"{target.name}: SHA-256 does not match SOLID_ENGINE")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        found.append(target)
    return found


def physics_engine(out: Path, offline: bool, folder: Path | None) -> list[Path]:
    """Box2D's wheel and licences (PHYSICS_ENGINE) under *out*, each checked against its pinned SHA-256. An existing file with the
    right hash is kept; otherwise it is copied from *folder* (the workflow's artifact, unpacked) or downloaded from PHYSICS_RELEASE."""
    found = []
    for name, digest in PHYSICS_ENGINE.items():
        target = out / name
        if not (target.exists() and sha256(target.read_bytes()) == digest):
            if folder is not None:
                data = (folder / (Path(name).name if name.startswith("wheels/") else name)).read_bytes()
            elif offline:
                raise SystemExit(f"{name} is missing or differs from PHYSICS_ENGINE: build once without --offline")
            else:
                print(f"downloading {target.name}")
                data = fetch(PHYSICS_RELEASE + target.name)
            if sha256(data) != digest:
                raise SystemExit(f"{target.name}: SHA-256 does not match PHYSICS_ENGINE")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        found.append(target)
    return found


def repath_engine(out: Path, source: Path | None, offline: bool) -> list[tuple[Path, str]]:
    """Repath's files under *out* (REPATH_FILES), with their roles, each checked against its pinned SHA-256 in REPATH_ENGINE. An existing
    file with the right hash is kept; otherwise it is copied from *source* (the build-engine artifact, unpacked) or downloaded from
    REPATH_RELEASE, where a release's files have no folders: each is there by its bare name."""
    found = []
    for name, (in_artifact, target_name, role) in REPATH_FILES.items():
        target, digest = out / target_name, REPATH_ENGINE[name]
        if not (target.exists() and sha256(target.read_bytes()) == digest):
            if source is not None:
                data = (source / in_artifact).read_bytes()
            elif offline:
                raise SystemExit(f"{target_name} is missing or differs from REPATH_ENGINE: build once without --offline")
            else:
                print(f"downloading {name}")
                data = fetch(REPATH_RELEASE + name)
            if sha256(data) != digest:
                raise SystemExit(f"{name}: SHA-256 does not match REPATH_ENGINE")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        found.append((target, role))
    return found


# ---- the funground wheel

def bundled_fonts(root: Path) -> list[Path]:
    """Every font file in the checkout's funground/fonts/, in a fixed order. The list is read from the folder, so a font
    added to funground is served without any change here (S-211: no list to keep complete)."""
    return sorted(p for p in (root / "funground" / "fonts").iterdir() if p.suffix.lower() in FONT_SUFFIXES)


def package_files(root: Path, project: dict) -> list[Path]:
    """The files setuptools would put in the wheel, from the checkout's own configuration, in a fixed order.
    The bundled fonts are not among them (see bundled_fonts)."""
    setuptools = project["tool"]["setuptools"]
    mapped = set(setuptools.get("package-dir", {}))                    # packages built from other folders: left out
    patterns = setuptools.get("package-data", {}).get("funground", [])
    files = set()
    for package in setuptools["packages"]:
        if package in mapped:
            continue
        folder = root / package.replace(".", "/")
        files.update(p for p in folder.glob("*.py"))
        if package == "funground":
            for pattern in patterns:
                files.update(p for p in folder.glob(pattern) if p.is_file() and p.suffix.lower() not in FONT_SUFFIXES)
    return sorted(files)


def metadata(project: dict) -> str:
    meta = project["project"]
    lines = ["Metadata-Version: 2.4", f"Name: {meta['name']}", f"Version: {meta['version']}",
             f"Summary: {meta['description']}", f"License-Expression: {meta['license']}",
             f"Requires-Python: {meta['requires-python']}"]
    lines += [f"Author: {a['name']}" for a in meta.get("authors", [])]
    lines += [f"Classifier: {c}" for c in meta.get("classifiers", [])]
    lines += [f"Requires-Dist: {d}" for d in meta.get("dependencies", [])]
    for extra, requirements in meta.get("optional-dependencies", {}).items():
        lines.append(f"Provides-Extra: {extra}")
        lines += [f'Requires-Dist: {r}; extra == "{extra}"' for r in requirements]
    return "\n".join(lines) + "\n"


def record_line(path: str, data: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
    return f"{path},sha256={digest},{len(data)}"


def build_funground_wheel(root: Path, out: Path, licences: tuple[str, ...] = ("LICENSE", "THIRD_PARTY_LICENSES.md"),
                          licence_root: Path | None = None) -> Path:
    """The wheel of the project in *root* (its pyproject.toml says what goes in). funground-ml (S-232) is built the same way
    from <checkout>/ml, with the checkout's LICENSE (ml/ has none of its own)."""
    project = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
    name, version = project["project"]["name"], project["project"]["version"]
    stem = name.replace("-", "_")                                      # PEP 427: a wheel's file and folder names use underscores
    dist_info = f"{stem}-{version}.dist-info"
    entries: dict[str, bytes] = {p.relative_to(root).as_posix(): p.read_bytes() for p in package_files(root, project)}
    for licence in licences:
        entries[f"{dist_info}/licenses/{licence}"] = ((licence_root or root) / licence).read_bytes()
    entries[f"{dist_info}/METADATA"] = metadata(project).encode()
    entries[f"{dist_info}/WHEEL"] = b"Wheel-Version: 1.0\nGenerator: funground-web tools/build_runtime.py\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    record = [record_line(path, data) for path, data in entries.items()] + [f"{dist_info}/RECORD,,"]
    entries[f"{dist_info}/RECORD"] = ("\n".join(record) + "\n").encode()
    target = out / f"{stem}-{version}-py3-none-any.whl"
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as wheel:
        for path, data in entries.items():
            info = zipfile.ZipInfo(path, ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            wheel.writestr(info, data)
    return target


def write_models_table(ml: Path, out: Path) -> Path:
    """models.json: the table of funground-ml's model files, read from ml/funground_ml/_models.py, the one place they are
    written down. models-worker.js downloads these addresses and checks these sizes and SHA-256 values, so the browser and
    the desktop use byte for byte the same four files. (The file is loaded by its path: it needs nothing else of the package.)"""
    path = ml / "funground_ml" / "_models.py"
    spec = importlib.util.spec_from_file_location("_funground_ml_models", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module                                    # dataclasses look their module up here
    try:
        spec.loader.exec_module(module)
    finally:
        sys.modules.pop(spec.name, None)
    table = {
        "source": "ml/funground_ml/_models.py",
        "models": {m.name: {"url": m.url, "file": m.file, "size": m.size, "sha256": m.sha256, "licence": m.licence}
                   for m in module.MODELS.values()},
        "tasks": {task: list(names) for task, names in module.TASKS.items()},
        "says": dict(module.SAYS),                                     # the word a task goes by in a sentence ("picture" for both picture models)
    }
    target = out / "models.json"
    target.write_text(json.dumps(table, indent=1), encoding="utf-8")
    return target


def copy_fonts(root: Path, out: Path) -> list[Path]:
    """The bundled fonts, byte for byte, as fonts/<name>.bin; old copies are removed first."""
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    copies = []
    for font in bundled_fonts(root):
        copies.append(out / (font.name + FONT_URL_SUFFIX))
        shutil.copyfile(font, copies[-1])
    return copies


def git_state(root: Path) -> dict:
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=True).stdout.strip()
    return {"branch": git("branch", "--show-current"), "commit": git("rev-parse", "HEAD"), "dirty": bool(git("status", "--porcelain", "--untracked-files=no"))}


# ---- the examples

def kept_web_fonts(folder: Path, names: set[str]) -> set[str]:
    """Fonts from the web (S-230): an example that loads a font by its address keeps the copy in fonts/ with
    fonts/sources.json ({file: address}). The copy of each address the code names, and the index, go with the example,
    so Play runs it from the copy as the desktop does, without downloading."""
    index = folder / "fonts" / "sources.json"
    if not index.is_file():
        return set()
    kept = {f"fonts/{name}" for name, address in json.loads(index.read_text(encoding="utf-8")).items()
            if address in names and (folder / "fonts" / name).is_file()}
    return kept | {"fonts/sources.json"} if kept else set()


def helper_modules(path: Path) -> set[str]:
    """The files beside an example that it imports (``from puppet import Puppet`` finds ``puppet.py``), found as
    funground's gallery finds them (funground/gallery.py, helper_files(), S-321). Play opens each as a second file."""
    names = re.findall(r"^\s*(?:from|import)\s+(\w+)", path.read_text(encoding="utf-8"), re.MULTILINE)
    return {f"{name}.py" for name in names if (path.parent / f"{name}.py").is_file() and f"{name}.py" != path.name}


def example_entry(path: Path, examples_root: Path) -> dict:
    """One index row: id, title (first docstring line), source path, and the data files its code names, the files it
    imports from beside it (and the kept copy of a font it loads by address)."""
    source = path.read_text(encoding="utf-8")
    docstring = ast.get_docstring(ast.parse(source)) or path.stem
    names = re.findall(r"""["']([^"'\n]+)["']""", source)
    for helper in helper_modules(path):             # a helper beside it may name the data (the word games' meaning.py, S-427)
        names += re.findall(r"""["']([^"'\n]+)["']""", (path.parent / helper).read_text(encoding="utf-8"))
    files = {n for n in names if (path.parent / n).is_file() and (path.parent / n) != path}
    files = sorted(files | helper_modules(path) | kept_web_fonts(path.parent, set(names)))
    relative = path.relative_to(examples_root)
    return {"id": f"{relative.parts[-2]}-{path.stem}", "title": docstring.splitlines()[0],
            "source": relative.as_posix(), "files": files}


def copy_examples(root: Path, out: Path) -> int:
    """Copy the example folders (the .py files and the data they name) and write index.json."""
    examples_root = root / "examples"
    index = []
    for folder in EXAMPLE_FOLDERS:
        paths = [p for p in sorted((examples_root / folder).rglob("*.py"))
                 if "data" not in p.parts and "fonts" not in p.parts]    # helper scripts beside the data, not examples
        imported = {p.parent / name for p in paths for name in helper_modules(p)}
        for path in paths:
            if path in imported:
                continue                                         # a file the examples import (puppet.py), not an example
            entry = example_entry(path, examples_root)
            for target in [entry["source"]] + [f"{Path(entry['source']).parent.as_posix()}/{n}" for n in entry["files"]]:
                (out / target).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(examples_root / target, out / target)
            index.append(entry)
    (out / "index.json").write_text(json.dumps(index, indent=1), encoding="utf-8")
    return len(index)


# ---- main

def check_runner_files() -> None:
    """Stop before building if runner/files.json does not name every script the runner loads (check_runner_files.py)."""
    spec = importlib.util.spec_from_file_location("check_runner_files", Path(__file__).with_name("check_runner_files.py"))
    check = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(check)
    found = check.problems()
    if found:
        raise SystemExit("runner/files.json is out of date:\n  " + "\n  ".join(found))


def main() -> None:
    check_runner_files()
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--funground", required=True, type=Path, help="a funground checkout (the branch to run in the browser)")
    parser.add_argument("--ml", type=Path, help="funground-ml's folder (default: ml/ in the funground checkout)")
    parser.add_argument("--physics", type=Path, help="a funground-physics checkout: adds its 2D library and Box2D (S-482)")
    parser.add_argument("--box2d", type=Path, help="with --physics: a folder holding Box2D's wheel and licences, instead of PHYSICS_RELEASE")
    parser.add_argument("--circuits", type=Path, help="a funground-circuits checkout: its package is built into a wheel and Repath's "
                                                      "WebAssembly is added (S-483). Left out, the runtime has no circuits")
    parser.add_argument("--repath", type=Path, help="with --circuits: the build-engine artifact's folder (unpacked), instead of REPATH_RELEASE; its files are checked against REPATH_ENGINE")
    parser.add_argument("--out", type=Path, default=REPO / "runner" / "runtime", help="default: runner/runtime")
    parser.add_argument("--offline", action="store_true",
                        help="do not download: keep the C-extension wheels already in the output folder (checked against manifest.json)")
    args = parser.parse_args()
    started = time.time()
    root, out = args.funground.resolve(), args.out.resolve()
    wheels, examples = out / "wheels", out / "examples"
    wheels.mkdir(parents=True, exist_ok=True)
    if examples.exists():
        shutil.rmtree(examples)
    examples.mkdir()
    for old in [*wheels.glob("funground-*.whl"), *wheels.glob("funground_physics-*.whl"), *wheels.glob("funground_ml-*.whl"),
                *wheels.glob("funground_solid-*.whl"), *wheels.glob("funground_circuits-*.whl")]:
        old.unlink()
    ml = (args.ml or root / "ml").resolve()

    c_wheels = keep_c_wheels(wheels, out / "manifest.json") if args.offline else download_c_wheels(wheels)
    dependencies = dependency_wheels(wheels, args.offline)
    fg_wheel = build_funground_wheel(root, wheels)
    ml_wheel = build_funground_wheel(ml, wheels, licences=("LICENSE",), licence_root=root)
    solid_wheel = build_funground_wheel(root / "solid", wheels, licences=("LICENSE",), licence_root=root)
    engine = solid_engine(out, args.offline)
    physics_wheel = build_funground_wheel(args.physics.resolve(), wheels, licences=("LICENSE",)) if args.physics else None
    box2d = physics_engine(out, args.offline, args.box2d) if args.physics else []
    circuits_wheel = build_funground_wheel(args.circuits.resolve(), wheels, licences=("LICENSE",)) if args.circuits else None
    repath = repath_engine(out, args.repath.resolve() if args.repath else None, args.offline) if args.circuits else []
    if not args.circuits:
        shutil.rmtree(out / "repath", ignore_errors=True)               # an older build's engine: the manifest no longer lists it
    models_table = write_models_table(ml, out)
    count = copy_examples(root, examples)
    fonts = copy_fonts(root, out / "fonts")
    completions = out / "completions.json"
    source = root / "funground" / "completions.json"
    if not source.is_file():
        raise SystemExit(f"{source} is missing: the checkout is older than funground's completions.json (S-195)")
    shutil.copyfile(source, completions)

    files = [{"name": f"wheels/{w.name}", "role": "c-extension", "size": w.stat().st_size, "sha256": sha256(w.read_bytes())} for w in c_wheels]
    files += [{"name": f"wheels/{w.name}", "role": "dependency", "size": w.stat().st_size, "sha256": sha256(w.read_bytes())} for w in dependencies]
    files.append({"name": f"wheels/{fg_wheel.name}", "role": "funground", "size": fg_wheel.stat().st_size, "sha256": sha256(fg_wheel.read_bytes())})
    files.append({"name": f"wheels/{ml_wheel.name}", "role": "funground-ml", "size": ml_wheel.stat().st_size, "sha256": sha256(ml_wheel.read_bytes())})
    files.append({"name": f"wheels/{solid_wheel.name}", "role": "funground-solid", "size": solid_wheel.stat().st_size, "sha256": sha256(solid_wheel.read_bytes())})
    files += [{"name": f.relative_to(out).as_posix(), "role": "manifold3d" if f.suffix == ".whl" else "licence",
               "size": f.stat().st_size, "sha256": sha256(f.read_bytes())} for f in engine]
    if physics_wheel:
        files.append({"name": f"wheels/{physics_wheel.name}", "role": "funground-physics", "size": physics_wheel.stat().st_size,
                      "sha256": sha256(physics_wheel.read_bytes())})
        files += [{"name": f.relative_to(out).as_posix(), "role": "box2d-python" if f.suffix == ".whl" else "licence",
                   "size": f.stat().st_size, "sha256": sha256(f.read_bytes())} for f in box2d]
    if circuits_wheel:
        files.append({"name": f"wheels/{circuits_wheel.name}", "role": "funground-circuits", "size": circuits_wheel.stat().st_size,
                      "sha256": sha256(circuits_wheel.read_bytes())})
    files += [{"name": f.relative_to(out).as_posix(), "role": role, "size": f.stat().st_size, "sha256": sha256(f.read_bytes())} for f, role in repath]
    files.append({"name": models_table.name, "role": "models", "size": models_table.stat().st_size, "sha256": sha256(models_table.read_bytes())})
    files += [{"name": f"fonts/{f.name}", "role": "font", "font": f.name[:-len(FONT_URL_SUFFIX)], "size": f.stat().st_size,
               "sha256": sha256(f.read_bytes())} for f in fonts]
    files.append({"name": completions.name, "role": "completions", "size": completions.stat().st_size, "sha256": sha256(completions.read_bytes())})
    manifest = {"funground": git_state(root), "release": RELEASE, "solid_release": SOLID_RELEASE, "files": files, "examples": count}
    if args.physics:
        manifest["funground-physics"] = git_state(args.physics.resolve())
    if args.circuits:
        manifest["funground-circuits"] = git_state(args.circuits.resolve())
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    for f in files:
        print(f"{f['size']:>9,}  {f['name']}")
    print(f"{count} examples; {time.time() - started:.1f} s; manifest at {out / 'manifest.json'}")


if __name__ == "__main__":
    sys.exit(main())
