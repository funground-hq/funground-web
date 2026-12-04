# Used by tools/test_models.py (story S-235): teaches two photographs under two names with ml.teach, then asks ml.guess for each
# picture, and prints what came out. The same file runs on the desktop and in the browser. The test puts three lines in
# front of it: MODEL ("mobilenet" or "dinov2"), and PHOTOS (two files beside the sketch, a name for each).
#
# It prints one line: "teach " and a JSON object with the model, the guess for each photograph, how many times ml.guess gave None
# first (a few in a browser, where the vectors take a moment; none on a computer, which waits), and the vector made for the first
# photograph (rounded to 6 places), so that the test can compare the browser's vector with the desktop's.
import json

import funground as f
from funground import ml
from funground_ml import _teach

LIMIT = 6000                       # frames to wait for the answers: in a browser the first ones take a few seconds

pictures = {name: f.load_image(file) for name, file in PHOTOS.items()}
names = list(pictures)
taught = False
nones = 0
guesses = {}


def setup():
    f.size(200, 100)


def vectors_ready():
    """Every taught example has its vector (the sketch looks at the taught set to know when the guesses can be trusted)."""
    examples = _teach._taught().names
    return all(any(e.vector is not None for e in examples.get(name, ())) for name in names)


def draw():
    global taught, nones
    if not taught:
        for name in names:
            ml.teach(name, pictures[name], model=MODEL)
        taught = True
    for name in names:
        if name not in guesses:
            found = ml.guess(pictures[name])
            if found is None:
                nones += 1
            elif vectors_ready():
                guesses[name] = found.name
    if len(guesses) == len(names):
        first = _teach._taught().names[names[0]][0].vector
        print("teach " + json.dumps({"model": MODEL, "guesses": guesses, "nones": nones,
                                     "vector": [round(float(v), 6) for v in first]}))
        f.stop()
    elif f.frame_count >= LIMIT:
        print("teach none " + json.dumps({"guesses": guesses}))
        f.stop()
