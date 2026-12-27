"""Offline geometry tests. No student images, model weights or network needed."""
import io
import unittest

import cv2
import numpy as np
from PIL import Image

from locate import combine, detect, locate, offset, registration, scan, select, writing_width


def form(shift=0, erased=False):
    gray = np.full((1400, 1000), 255, np.uint8)
    # Non-periodic printed context for matching. Avoid real text or labels.
    rng = np.random.default_rng(11)
    for x, y in rng.integers([60, 70], [900, 1310], (500, 2)).tolist():
        if not (240 < y < 580):
            cv2.rectangle(gray, (x+shift, y), (x+shift+6, y+9), 45, -1)
    for index, (l, y, r) in enumerate([(110, 302, 202), (603, 300, 690), (310, 525, 462)]):
        if index != 1 or not erased:
            cv2.line(gray, (l+shift, y), (r+shift, y), 30, 2)
        for pos in range(l+15, r-5, 18):
            cv2.line(gray, (pos+shift, y-30), (pos+shift+4, y-6), 30, 2)
    return gray


def area(k, total=3):
    return [0, 0, 1, 1, total, k]


class AutomaticLocation(unittest.TestCase):
    def test_rotation_and_exif_preserve_the_displayed_resolution(self):
        sheet = Image.new("L", (350, 3200), 255)
        sheet.putpixel((28, 15), 0)
        for exif, turn in [(1, 0), (1, 90), (1, 180), (1, 270), (6, 0), (6, 270)]:
            raw = sheet.rotate(turn + (90 if exif == 6 else 0), expand=True)
            meta = Image.Exif()
            meta[274] = exif
            data = io.BytesIO()
            raw.save(data, format="PNG", exif=meta)
            with scan(data.getvalue(), turn) as restored:
                self.assertEqual(restored.size, sheet.size)
                self.assertEqual(restored.getpixel((28, 15)), (0, 0, 0))

    def test_row_major_and_question_scope(self):
        gray = form()
        rows = detect(gray)
        self.assertEqual(len(rows), 3)
        self.assertLess(select(rows, area(0), gray.shape)[0], 120)
        self.assertGreater(select(rows, area(1), gray.shape)[0], 600)
        self.assertGreater(select(rows, area(2), gray.shape)[1], 500)
        self.assertEqual(select(rows, [.55, .17, .8, .25, 1, 0], gray.shape),
                         select(rows, area(1), gray.shape))

    def test_counts_and_disputed_boxes_abstain(self):
        gray = form()
        self.assertFalse(locate([gray], [area(0, 2)], [(0, 0)]))
        self.assertFalse(locate([gray], [area(0), [0, .1, .3, .3, 1, 0]], [(0, 0), (0, 1)]))
        self.assertFalse(locate([np.full((120, 100), 255, np.uint8)], [area(0, 1)], [(0, 0)]))

    def test_same_form_registration_recovers_a_covered_line(self):
        gray = form(8, erased=True)
        self.assertFalse(locate([gray], [area(1)], [(0, 0)]))
        result = locate([gray, form(), form(-3)], [area(1)], [(0, 0)])
        bounds, neighbors, _, _ = result[0, 0]
        self.assertEqual(set(neighbors), {1, 2})
        self.assertTrue(bounds[0] <= 615 < bounds[2])
        self.assertTrue(bounds[1] < 288 < bounds[3])
        blank = np.full_like(gray, 255)
        self.assertIsNone(offset(registration(blank), registration(gray)))

    def test_other_pages_cannot_multiply_votes_for_a_line(self):
        rows = combine([[(100, 100, 200), (101, 103, 199)], [], []], 1000)
        self.assertEqual(rows, [])
        result = locate([form(), form(3, erased=True)], [area(1)], [(0, 0)])
        self.assertIn((0, 0), result)

    def test_extension_follows_tall_writing_only(self):
        gray = np.full((60, 160), 255, np.uint8)
        gray[35:43, 90:150] = 0
        self.assertLess(writing_width(gray, 80, 45, 1000), 90)
        gray[17:39, 79:126:5] = 0
        self.assertGreater(writing_width(gray, 80, 45, 1000), 124)


if __name__ == '__main__':
    unittest.main()
