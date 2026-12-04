# Used by tools/test_models.py (story S-330): finds both hands in a picture and prints their points.
# The same file runs on the desktop and in the browser. The test puts one line in front of it: PHOTO (a file beside the
# sketch: the middle of standing_woman_640.jpg and its mirror image side by side, so there is a hand on each side).
import json

import funground as f
from funground import ml

picture = f.load_image(PHOTO)
LIMIT = 1200                       # frames to wait for both hands: in a browser the first answer takes a few seconds


def setup():
    f.size(picture.width, picture.height)


def draw():
    f.image(picture, 0, 0)
    hands = ml.hands(picture)
    if len(hands) == 2 or f.frame_count >= LIMIT:
        found = [{"score": round(hand.score, 4), "points": {name: [round(p.x, 3), round(p.y, 3)] for name, p in hand.points.items()}}
                 for hand in hands]
        print("hands " + json.dumps({"hands": found}))
        f.stop()
