"""Write tools/twins_reference.json: what funground-ml's pure Python functions give for small, fixed inputs, for the model code that
is written twice (Python on the desktop, JavaScript in runner/models-glue.js). tools/test_twins.mjs checks that the JavaScript twins
give the same numbers (story S-443; the study is docs/research/Model_Code_Twins.md in the lekhagar repository).

    python3 tools/make_twins_reference.py <funground checkout> tools/twins_reference.json

Needs numpy and Pillow only. The funground_ml package is not imported whole (its __init__ wants pathops and more): a stand-in
package with the right folder is made, and an empty stand-in for _runtime (which wants funground itself, and which only Whisper's
model loading uses), so that _glue, _speech, _whisper and _pictures load as they are. Nothing in the funground checkout is changed.

What is not here, because it needs an ONNX model file and onnxruntime: the detectors' and landmark models' runs (A9, A11, A12),
Whisper's transcribe (B9), the sound model (C1), the picture vector (D2) and the doodle run (E3). tools/test_models.py covers those
in Chrome. The doodle's input (E2) and the Tracker, Smoother and Steadier (A13 to A16) have their own references.

The inputs are made by one rule that tools/test_twins.mjs repeats (`picture`, `samples`): keep the two the same. Big arrays are
stored as bytes, compressed with zlib and written in base64 (`pack`), so that the file stays small; the 16 kHz log-mel picture
(80 x 3000, see `log_mel_columns`) and the two 8-bit pictures the Pillow resizes make (every third row kept, `ROWS`) are subsampled.
"""
import base64
import hashlib
import importlib
import json
import sys
import types
import zlib
from pathlib import Path

import numpy as np
from PIL import Image


def load_funground(checkout):
    """The funground_ml modules, without the package's __init__."""
    folder = Path(checkout) / "ml" / "funground_ml"
    package = types.ModuleType("funground_ml")
    package.__path__ = [str(folder)]
    sys.modules["funground_ml"] = package
    sys.modules["funground_ml._runtime"] = types.ModuleType("funground_ml._runtime")     # only Whisper's model loading uses it
    return {name: importlib.import_module(f"funground_ml.{name}") for name in ("_glue", "_speech", "_whisper", "_pictures")}


def pack(array):
    """An array's bytes, compressed and in base64."""
    return base64.b64encode(zlib.compress(np.ascontiguousarray(array).tobytes(), 9)).decode("ascii")


def mix(x, y, c):
    """A hash of three small whole numbers into 32 bits (the same in test_twins.mjs: Math.imul wraps as numpy's uint32 does)."""
    h = (x * np.uint32(73856093)) ^ (y * np.uint32(19349663)) ^ (c * np.uint32(83492791))
    h = (h ^ (h >> np.uint32(15))) * np.uint32(2246822519)
    return h ^ (h >> np.uint32(13))


def picture(width, height, noisy=False):
    """RGB bytes (height, width, 3): a smooth slope (0 to 192) and 6 bits of noise, or (noisy) 8 bits of noise only, as a photograph's
    grain, so that resizing has rounding ties to settle."""
    ys, xs, cs = np.meshgrid(np.arange(height, dtype=np.uint32), np.arange(width, dtype=np.uint32), np.arange(3, dtype=np.uint32), indexing="ij")
    if noisy:
        return (mix(xs + 1, ys + 1, cs + 1) & np.uint32(255)).astype(np.uint8)
    slope = (xs * 3 + ys * 5 + cs * 60) * 192 // (3 * (width - 1) + 5 * (height - 1) + 120)
    return (slope + (mix(xs + 1, ys + 1, cs + 1) & np.uint32(63))).astype(np.uint8)


def samples(count):
    """Sound as float32, (a triangle wave of 36 samples with a little noise) / 1024: exact in both languages."""
    n = np.arange(count, dtype=np.int64)
    triangle = np.abs((n * 56) % 1008 - 504) * 2 - 504
    noise = (mix(n.astype(np.uint32) + 1, np.uint32(7), np.uint32(3)) & np.uint32(31)).astype(np.int64) - 16
    return ((triangle + noise).astype(np.float32)) / np.float32(1024)


CROP = 40                                              # the crops are this many pixels square
ROWS = slice(None, None, 3)                           # of a resized picture, every third row is kept (file size)
PICTURES = [(321, 257), (97, 61), (640, 480)]          # the study's size; a small one (enlarged); a big one (shrunk)


def rgba_of(rgb):
    return np.concatenate([rgb, np.full(rgb.shape[:2] + (1,), 255, np.uint8)], axis=2)


def make_crops(glue):
    """A3, A4, A5: crops at CROP x CROP, with their scale and the way back for three points."""
    points = [[0.0, 0.0], [10.5, 20.25], [63.0, 40.0]]
    cases = []

    def keep(kind, width, height, crop, parameters):
        cases.append({"kind": kind, "picture": [width, height], "parameters": parameters, "pixels": pack(crop.pixels),
                      "scale": crop.scale, "points": points, "mapped": crop.to_picture(points).ravel().tolist()})

    for width, height in PICTURES:
        image = Image.fromarray(picture(width, height))
        # cut: in the middle, turned, over the edge, turned past a right angle, a tiny square, a square bigger than the picture
        for cx, cy, side, angle in [(width / 2, height / 2, min(width, height), 0.0), (width * 0.4, height * 0.6, min(width, height) * 0.7, 0.5),
                                    (width * 0.9, height * 0.1, min(width, height) * 0.8, -1.2), (width * 0.3, height * 0.7, 20.0, 2.9),
                                    (width / 2, height / 2, max(width, height) * 1.5, 0.3), (width * 0.55, height * 0.45, 37.3, -3.0)]:
            keep("cut", width, height, glue.cut(image, cx, cy, side, angle, CROP), [cx, cy, side, angle, CROP])
        keep("letterbox", width, height, glue.letterbox(image, CROP), [CROP])
        # region_of_interest with the pose's and the hand's settings (_glue.py body_landmarks and hand_landmarks)
        keep("regionOfInterest", width, height,
             glue.region_of_interest(image, (width * 0.5, height * 0.5, width * 0.4, width * 0.4), (width * 0.5, height * 0.5), (width * 0.6, height * 0.3), 1.25, 0.0, CROP),
             ["pose", [width * 0.5, height * 0.5, width * 0.4, width * 0.4], [width * 0.5, height * 0.5], [width * 0.6, height * 0.3], 1.25, 0.0, CROP])
        keep("regionOfInterest", width, height,
             glue.region_of_interest(image, (width * 0.4, height * 0.6, width * 0.2, height * 0.3), (width * 0.4, height * 0.7), (width * 0.3, height * 0.4), 2.6, -0.5, CROP),
             ["hand", [width * 0.4, height * 0.6, width * 0.2, height * 0.3], [width * 0.4, height * 0.7], [width * 0.3, height * 0.4], 2.6, -0.5, CROP])
    return cases


def make_sigmoid(glue):
    xs = [-1000.0, -60.0, -50.0, -49.5, -20.0, -3.7, -1.0, -1e-9, 0.0, 0.25, 1.0, 4.2, 20.0, 49.5, 50.0, 60.0, 1000.0]
    return {"inputs": xs, "outputs": [float(glue.sigmoid(x)) for x in xs]}


def make_anchors(glue):
    out = {}
    for name in ("POSE_DETECTOR", "PALM_DETECTOR"):
        spec = getattr(glue, name)
        found = glue.anchors(spec.size, spec.strides)
        out[name] = {"size": spec.size, "strides": list(spec.strides), "rows": len(found), "values": pack(found.astype(np.float64))}
    return out


def make_mask_input(glue):
    """A17: the picture stretched to 256 x 256 by Pillow's BILINEAR, as the bytes of the model's input (channels first)."""
    out = []
    for width, height, noisy in [(321, 257, False), (97, 61, False), (321, 257, True), (640, 480, True)]:
        image = Image.fromarray(picture(width, height, noisy))
        x = np.asarray(image.resize((glue.MASK_SIZE, glue.MASK_SIZE), Image.Resampling.BILINEAR), np.float32).transpose(2, 0, 1)[None] / 255
        out.append({"picture": [width, height], "noisy": noisy, "bytes": pack(np.rint(x * 255).astype(np.uint8)[:, :, ROWS])})   # exact: Pillow's pixels are whole numbers
    return out


def make_picture_input(pictures):
    """D1: _pictures.prepare's input as the bytes it was made from (value * spread + mean) * 255, which are whole numbers."""
    mean, std = np.asarray(pictures.MEAN, np.float64)[:, None, None], np.asarray(pictures.STD, np.float64)[:, None, None]
    out = []
    # (321, 257) shrinks one side to 256 and the other a little; (97, 61) is enlarged; (61, 97) is the other way up; (500, 400) has a tie to settle
    for width, height, noisy in [(321, 257, False), (97, 61, False), (61, 97, False), (500, 400, False), (321, 257, True)]:
        x = pictures.prepare(Image.fromarray(picture(width, height, noisy)))[0].astype(np.float64)
        grey = (x * std + mean) * 255
        assert np.abs(grey - np.rint(grey)).max() < 1e-3, "prepare's numbers are not whole grey levels"
        out.append({"picture": [width, height], "noisy": noisy, "bytes": pack(np.rint(grey).astype(np.uint8)[:, ROWS])})
    return out


def make_rate(whisper):
    """B2: 0.25 s of sound at four rates (16,000 is returned as it is)."""
    out = []
    for rate in (44100, 48000, 11025, 16000, 22050):
        x = samples(rate // 4)
        out.append({"rate": rate, "count": len(x), "values": pack(whisper.to_model_rate(x, rate).astype(np.float32))})
    return out


# The log-mel picture is 80 x 3000. The reference keeps these columns, with all 80 bands: every 13th, the first three, the last,
# and the ones round the end of the sound (where the JavaScript stops doing the sums and repeats one column).
def log_mel_columns(length):
    end = -(-(min(length, 480000) + 200) // 160)
    return sorted(set(range(0, 3000, 13)) | {0, 1, 2, 2999} | set(range(max(end - 3, 0), min(end + 5, 3000))))


def make_log_mel(whisper):
    out = []
    for seconds in (2.0, 0.2, 31.0):                  # speech-sized; very short; longer than 30 s (cut)
        count = int(seconds * 16000)
        mel = whisper.log_mel(samples(count))[0]
        columns = log_mel_columns(count)
        out.append({"seconds": seconds, "count": count, "columns": columns, "values": pack(mel[:, columns].astype(np.float32))})
    return out


def make_limits(speech):
    seconds = [0.0, 0.3, 1.5, 1.59, 1.6, 7.0, 22.3, 22.4, 22.45, 30.0, 100.0, 0.1 + 0.2, 1.6000000000000001]
    rows = [[1, 1, 1, 1], [1, 1, 1], [2, 2, 2, 2], [1, 2, 1, 2, 1, 2, 1, 2], [3, 1, 2, 1, 2, 1, 2, 1, 2], [5, 5, 5, 5, 5, 5],
            [1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3], [], [7], [4, 4, 4, 5, 4, 4, 4], [9, 8, 9, 8, 9, 8, 9, 8, 9, 8],
            [1, 2, 1, 2, 1, 2, 1, 1], [3, 3, 3, 3, 4, 4, 4, 4]]
    return {"token_limit": [[s, speech.token_limit(s)] for s in seconds], "loop_tail": [[r, speech.loop_tail(r)] for r in rows]}


def make_decode(speech):
    """B6: a vocabulary of one piece for each byte (0 to 255), then two whole words; numbers chosen to give the study's edge cases."""
    table = speech._bytes_to_characters()
    vocabulary = [table[b] for b in range(256)] + ["Ġhello", "Ġworld", "Ġcafé"]

    def of_bytes(data):
        return [int(b) for b in data]

    cases = [
        ("plain words", [256, 257]),
        ("a space first is dropped", of_bytes(b" hi there")),
        ("spaces and a new line round", of_bytes(b"\n\t  hi  \r\n")),
        ("empty", []),
        ("control numbers are skipped", [256, 50256, 50257, 257, 50362]),
        ("one byte at a time, a two byte letter split in two pieces", of_bytes("naïve".encode())),
        ("a letter with a word", [258] + of_bytes("é!".encode())),
        ("four byte character", of_bytes("a😀b".encode())),
        ("bytes that are not UTF-8", of_bytes(b"ab\xffcd\xc3")),
        ("a cut character at the end", of_bytes(b"ab\xe2\x82")),
        ("study: next line and two separator controls", of_bytes("\x85\x1c a\x1f".encode())),
        ("study: byte order mark first", of_bytes(b"\xef\xbb\xbfA")),
        ("study: U+FEFF at the end", of_bytes("A﻿".encode())),
        ("U+FEFF at both ends", of_bytes("﻿A﻿".encode())),
        ("U+FEFF after a space", of_bytes(" ﻿A".encode())),
        ("no-break space and ideographic space", of_bytes(" 　A　 ".encode())),
        ("zero width space is kept", of_bytes("​A​".encode())),
        ("U+180E is kept", of_bytes("᠎A".encode())),
        ("only spaces", of_bytes(b" \x1c\x1d\x1e\x1f\t\n\x0b\x0c\r ")),
        ("a NUL is not a space", of_bytes(b"\x00A\x00")),
    ]
    return {"vocabulary": vocabulary,
            "cases": [{"name": name, "numbers": numbers, "text": speech.decode(numbers, vocabulary)} for name, numbers in cases],
            # every character that Python's str.strip takes off, in the whole of Unicode
            "space": [c for c in range(0x110000) if chr(c).isspace()]}


def main(checkout, target):
    modules = load_funground(checkout)
    glue, speech, whisper, pictures = (modules[name] for name in ("_glue", "_speech", "_whisper", "_pictures"))
    reference = {
        "made_from": "funground-ml _glue, _speech, _whisper, _pictures; numpy %s, Pillow %s" % (np.__version__, Image.__version__),
        "crops": make_crops(glue),
        "sigmoid": make_sigmoid(glue),
        "anchors": make_anchors(glue),
        "maskInput": make_mask_input(glue),
        "pictureInput": make_picture_input(pictures),
        "rate": make_rate(whisper),
        "logMel": make_log_mel(whisper),
        "limits": make_limits(speech),
        "decode": make_decode(speech),
    }
    Path(target).write_text(json.dumps(reference, separators=(",", ":")) + "\n")
    print(f"wrote {target}: {Path(target).stat().st_size:,} bytes")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(*sys.argv[1:])
