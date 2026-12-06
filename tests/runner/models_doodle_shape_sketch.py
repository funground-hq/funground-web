# Used by tools/test_models.py (story S-414): names three drawings with ml.doodle_shape and prints the answers.
# Spike 39, twist 3: ml.doodle_shape, the doodle's twin with a model of 9 simple shapes.
# The same file runs on the desktop and in the browser. Each drawing is a picture of its own, drawn with lines as a learner draws:
# a circle, a square and a triangle. In a browser ml.doodle_shape gives None until the answer is in; on a computer it waits for it.
import hashlib
import json
import math
import time

import funground as f
from funground import ml

LIMIT = 3000                       # frames to wait for the answers: in a browser the first one waits for the download


def picture_of(strokes):
    pad = f.create_graphics(400, 320)
    pad.background(255)
    pad.stroke(30)
    pad.stroke_width(6)
    for stroke in strokes:
        for (x0, y0), (x1, y1) in zip(stroke, stroke[1:]):
            pad.line(x0, y0, x1, y1)
    return pad


def ring(cx, cy, r):
    return [(cx + r * math.cos(i * math.pi / 24), cy + r * math.sin(i * math.pi / 24)) for i in range(49)]


DRAWINGS = {
    "circle": [ring(200, 160, 120)],
    "square": [[(80, 40), (320, 40), (320, 280), (80, 280), (80, 40)]],
    "triangle": [[(200, 30), (340, 290), (60, 290), (200, 30)]],
}
pictures = {}
answers = {}


def seen(drawing):
    """guess.drawing (spike 39) in short: its size and the first 16 hex digits of its pixels' SHA-256, the same on both sides."""
    drawing.load_pixels()
    return f"{drawing.width}x{drawing.height} " + hashlib.sha256(bytes(drawing.pixels)).hexdigest()[:16]
started = None


def setup():
    global started
    f.size(200, 100)
    for name, strokes in DRAWINGS.items():
        pictures[name] = picture_of(strokes)
    started = time.time()


def draw():
    for name, picture in pictures.items():
        if name not in answers:
            guess = ml.doodle_shape(picture, k=3)
            if guess is not None:
                answers[name] = {"drawing": name, "name": guess.name, "score": round(guess.score, 5),
                                 "next": [{"name": g.name, "score": round(g.score, 5)} for g in guess.next],
                                 "seen": seen(guess.drawing),
                                 "wait": round(time.time() - started, 3)}
                print("doodle_shape " + json.dumps(answers[name]))
    if len(answers) == len(pictures) or f.frame_count > LIMIT:
        print("doodle_shapes " + json.dumps({"named": len(answers), "frames": f.frame_count}))
        f.stop()
