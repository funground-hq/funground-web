"""Write tools/doodle_reference.json: the 28 x 28 drawings funground-ml's _doodle.py makes for four test pictures, at the doodle's
fit (24) and the shape model's (27). tools/test_doodle.mjs checks that runner/models-glue.js's doodleTensor gives the same numbers.

    PYTHONPATH=<funground>;<funground>/ml  <python with numpy>  tools/make_doodle_reference.py tools/doodle_reference.json

The pictures are made by `picture` here and by `picture` in test_doodle.mjs: keep the two the same.
"""
import json
import sys

import numpy as np

from funground_ml import _doodle

PICTURES = [("ring", 400, 320), ("cross", 301, 257), ("inverted", 97, 61), ("empty", 50, 50)]


def picture(kind, w, h):
    gray = np.full((h, w), 255.0)
    yy, xx = np.mgrid[0:h, 0:w]
    if kind == "ring":
        r = np.hypot(xx - w / 2, yy - h / 2)
        gray[(r > 0.35 * min(w, h)) & (r < 0.35 * min(w, h) + 6)] = 20
    elif kind == "cross":
        gray[int(h * 0.2):int(h * 0.8), int(w * 0.45):int(w * 0.45) + 7] = 40
        gray[int(h * 0.5):int(h * 0.5) + 7, int(w * 0.1):int(w * 0.9)] = 90
    elif kind == "inverted":                       # white on black, an odd size
        gray[:] = 0
        gray[abs(xx - yy) < 4] = 250
    rgba = np.zeros((h, w, 4), np.uint8)
    rgba[:, :, :3] = gray[:, :, None].astype(np.uint8)
    rgba[:, :, 3] = 255
    return rgba


out = []
for kind, w, h in PICTURES:
    rgba = picture(kind, w, h)
    row = {"kind": kind, "width": w, "height": h}
    for fit in (24, 27):
        drawing = _doodle.ink_picture(rgba.tobytes(), w, h, fit=fit)
        row[f"fit{fit}"] = None if drawing is None else drawing.ravel().tolist()
    out.append(row)
with open(sys.argv[1], "w") as file:
    json.dump(out, file)
