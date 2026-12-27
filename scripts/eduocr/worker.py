"""Offline EduOCR-zh worker. No paths, rules, grades or expected answers in the protocol."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import random
import sys
import warnings

ROOT = Path(__file__).resolve().parent
REPO = ROOT / "BNU-Exam-HTR"
SEED = 20261227
os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                  TORCH_FORCE_WEIGHTS_ONLY_LOAD="1", OMP_NUM_THREADS="1")
# Libraries may print during initialization. Reserve stdout for one JSON line per reply.
output = sys.stdout
sys.stdout = sys.stderr

import cv2
import numpy as np
from PIL import Image
import torch
import yaml
from openrec.modeling import build_model
from openrec.postprocess import build_post_process
from openrec.preprocess.resize import RecTVResize
from locate import locate, scan, writing_width


def seed():
    torch.manual_seed(SEED)
    np.random.seed(SEED)
    random.seed(SEED)
    cv2.setRNGSeed(SEED)


def checked(path, sha256):
    with path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != sha256:
            raise ValueError("incompatible model")
    return path


def load_model():
    cv2.setNumThreads(1)
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    seed()
    config = checked(REPO / "configs_bnu_zh/rec/eduocr/eduocr.yml",
                     "ee2e326a40ce5b673a8bb7ecc430e935c408acb7027c3cbe0ef219b2c7004fde")
    dictionary = checked(REPO / "tools/utils/dict/chinese_cht_dict.txt",
                         "754a9e1313642e13d3f7f6619daba7c17a20ba925f018f1be058c984bc4eb2ab")
    weights = checked(ROOT / "best.pth",
                      "403e2038e055c9abead0c83b6672420da4cd6c6ff7b23df3beb5c70f54ff9dca")
    cfg = yaml.safe_load(config.read_text(encoding="utf-8"))
    for section in ("Global", "PostProcess"):
        cfg[section]["character_dict_path"] = str(dictionary)
    cfg["PostProcess"]["only_gtc"] = False
    post = build_post_process(cfg["PostProcess"], cfg["Global"])
    cfg["Architecture"]["Decoder"].update(infer_gtc=True, out_channels=post.get_character_num())
    model = build_model(cfg["Architecture"])
    # Never fall back to a random initialization or accept a partial checkpoint.
    raw = torch.load(weights, map_location="cpu", weights_only=True)
    state = raw.get("state_dict", raw)
    if all(k.startswith("module.") for k in state):
        state = {k[7:]: v for k, v in state.items()}
    model.load_state_dict(state, strict=True)
    if any(not t.isfinite().all().item() for t in model.state_dict().values() if t.is_floating_point()):
        raise ValueError("invalid weights")
    return model.eval(), post, RecTVResize(image_shape=[32, 512], padding=False)


def align(gray, box, reference, reference_box):
    # Register the surrounding printed text while masking the student's answer.
    ring, radius = 76, 18
    x, y, w, h = box
    a, b = reference_box[:2]
    border = ring + radius
    target = reference[b-ring:b+h+ring, a-ring:a+w+ring]
    window = gray[y-border:y+h+border, x-border:x+w+border]
    if (target.shape != (h+2*ring, w+2*ring)
            or window.shape != (h+2*border, w+2*border)):
        return None
    support = np.ones_like(target, np.uint8)
    support[ring-4:-(ring-4), ring-4:-(ring-4)] = 0
    sim = cv2.matchTemplate(cv2.subtract(200, window), cv2.subtract(200, target),
                            cv2.TM_CCORR_NORMED, mask=support)
    _, peak, _, (u, v) = cv2.minMaxLoc(np.nan_to_num(sim, nan=0., posinf=0., neginf=0.))
    return (u-radius, v-radius) if peak >= .27 else None


def shrink(gray, others):
    """Use a temporary ink mask only to find bounds. Never erase original pixels."""
    h, w = gray.shape
    full = (0, 0, w, h)
    dark = (gray < 158).astype(np.uint8)
    residual = dark.copy()
    if len(others) >= 2:
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        votes = sum(cv2.dilate((g < 158).astype(np.uint8), kernel) for g in others)
        repeated = votes >= min(3, len(others))
        center = np.s_[int(.20*h):int(.81*h), int(.19*w):int(.80*w)]
        repeated[center] = votes[center] >= len(others)
        residual[repeated] = 0
    horizontal = cv2.morphologyEx(dark, cv2.MORPH_OPEN, np.ones((1, max(34, w//5)), np.uint8))
    residual[cv2.dilate(horizontal, np.ones((3, 1), np.uint8)) != 0] = 0
    count, components, stats, _ = cv2.connectedComponentsWithStats(residual, connectivity=8)
    pick = np.zeros(count, bool)
    for i, (x, y, cw, ch, area) in enumerate(stats[1:], 1):
        if area < max(11, w*h*.00065) or max(cw, ch) < 7:
            continue
        if (y+ch < .115*h or y > .90*h) and ch < .085*h:
            continue
        if (x+cw < .065*w or x > .935*w or y+ch < .065*h or y > .935*h) and area < w*h*.007:
            continue
        pick[i] = True
    yy, xx = np.where(pick[components])
    if len(xx) < max(60, w*h*.004):
        return full
    left, right = np.quantile(xx, [.005, .995])
    top, bottom = np.quantile(yy, [.005, .995])
    if right-left < w*.13 or bottom-top < h*.18:
        return full
    margin = max(11, round(.14*(bottom-top+1)))
    return (max(0, int(left)-margin), max(0, int(top)-margin),
            min(w, int(right)+margin+1), min(h, int(bottom)+margin+1))


def crops(images, boxes, targets):
    grays = [np.asarray(im.convert("L")) for im in images]
    for q, (left, top, right, bottom) in enumerate(boxes):
        bounds = [(round(left*im.width), round(top*im.height),
                   round(right*im.width), round(bottom*im.height)) for im in images]
        w = max(r-l for l, t, r, b in bounds)
        h = max(b-t for l, t, r, b in bounds)
        if w*h > 1_500_000 or any(r-l < 8 or b-t < 8 for l, t, r, b in bounds):
            raise ValueError("invalid crop")
        regions = [(l, t, w, h) for l, t, r, b in bounds]
        shifts = [(0, 0)] + [align(grays[i], regions[i], grays[0], regions[0])
                             for i in range(1, len(images))]
        for p, im in enumerate(images):
            if (p, q) not in targets:
                continue
            x, y, end_x, end_y = bounds[p]
            gray = grays[p][y:end_y, x:end_x]
            neighbors = []
            for j, offset in enumerate(shifts):
                if j == p or offset is None or shifts[p] is None:
                    continue
                a = bounds[j][0] + offset[0] - shifts[p][0]
                b = bounds[j][1] + offset[1] - shifts[p][1]
                patch = grays[j][b:b+gray.shape[0], a:a+gray.shape[1]]
                if patch.shape == gray.shape:
                    neighbors.append(patch)
            l, t, r, b = shrink(gray, neighbors)
            clip = (x+l, y+t, x+r, y+b)
            yield (p, q), im.crop(clip), [(x+l)/im.width, (y+t)/im.height,
                                          (x+r)/im.width, (y+b)/im.height]


def automatic_crops(images, areas, targets):
    grays = [np.asarray(im.convert("L")) for im in images]
    for key, (bounds, offsets, end, baseline) in locate(grays, areas, targets).items():
        p, q = key
        im = images[p]
        x, y, right, bottom = bounds
        gray = grays[p][y:bottom, x:right]
        gray = gray[:, :writing_width(gray, end, baseline, min(im.size))]
        h, w = gray.shape
        # Require ink above the line itself. Neither the preceding printed
        # row nor the optional overflow strip may make an empty gap eligible.
        unit = min(im.size)
        writing = gray[max(0, baseline-round(.030*unit)):max(0, baseline-round(.003*unit)),
                       round(.08*end):round(.92*end)]
        if (writing < 158).sum() < max(12, .01*writing.size):
            continue
        neighbors = []
        for j, (dx, dy) in offsets.items():
            other = grays[j]
            a = round(x*images[j].width/im.width) + dx
            b = round(y*images[j].height/im.height) + dy
            shift = align(other, (a, b, w, h), grays[p], (x, y, w, h))
            if shift is not None:
                a += shift[0]
                b += shift[1]
                neighbors.append(other[b:b+h, a:a+w])
        l, t, r, b = shrink(gray, neighbors)
        clip = (x+l, y+t, x+r, y+b)
        region = areas[q]
        if not (region[0] <= (x+(l+r)/2)/im.width <= region[2]
                and region[1] <= (y+(t+b)/2)/im.height <= region[3]):
            continue
        yield key, im.crop(clip), [(x+l)/im.width, (y+t)/im.height,
                                   (x+r)/im.width, (y+b)/im.height]


@torch.inference_mode()
def recognize(engine, images, boxes, targets, areas=None):
    model, post, resize = engine
    seed()
    keys = [tuple(pair) for pair in targets]
    clips = (automatic_crops(images, areas, keys) if areas is not None
             else crops(images, boxes, set(keys)))
    prepared = {key: (resize({"image": clip})["image"], rect) for key, clip, rect in clips}
    found = [key for key in keys if key in prepared]
    rows = {}
    for start in range(0, len(found), 6):
        group = found[start:start+6]
        raw = model(torch.stack([prepared[k][0] for k in group]))
        if not all(t.shape[0] == len(group) and t.isfinite().all().item() for t in raw.values()):
            raise ValueError("invalid output")
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            ssm, pph = post(raw)
        for key, a, b in zip(group, ssm, pph, strict=True):
            rows[key] = {"ssm": a[0], "pph": b[0], "rect": prepared[key][1]}
    return [rows.get(key) for key in keys]


def respond(value):
    print(json.dumps(value, allow_nan=False), file=output, flush=True)


def main():
    engine = load_model()
    if sys.argv[1:] == ["--check"]:
        respond(recognize(engine, [Image.new("RGB", (160, 80), "white")], [[0, 0, 1, 1]], [[0, 0]]))
        return
    stream = sys.stdin.buffer
    while header := stream.readline(64 * 1024):
        message = json.loads(header)
        with contextlib.ExitStack() as stack:
            rotations = message.get("rotations", [0] * len(message["sizes"]))
            images = [stack.enter_context(scan(stream.read(n), rotation))
                      for n, rotation in zip(message["sizes"], rotations, strict=True)]
            respond({"rows": recognize(engine, images, message.get("boxes"), message["targets"],
                                       message.get("areas"))})


if __name__ == "__main__":
    main()
