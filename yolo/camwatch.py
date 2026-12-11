#!/usr/bin/env python3
"""LI Heat camera watch on GitHub Actions (see .github/workflows/camwatch.yml).

Every run:
  1. grabs a snapshot from every public traffic camera around Long Island / NYC and Indianapolis
     (camera list = the `tc/` tiles on the data branch, built by data.yml)
  2. runs the police model (yolo/police.onnx, trained on real traffic-camera pictures) on each one, on CPU
  3. sends ONLY the flagged pictures to Gemini, which makes the final call (police / emergency / none / unclear)
  4. writes Gemini's answers into the Supabase `cam_ai` table, the same table the app's "camscan" function uses,
     so confirmed cops show up as AI police markers and push alerts (conf >= 55) with no app change.
YOLO never puts anything on the map by itself: it only decides which pictures are worth asking Gemini about.

Secrets: GEMINI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY (the secret / service_role key).
Optional:  GEMINI_MODEL, CAMWATCH_TILES ("20_-36,20_-37,20_-38,19_-44"), CAMWATCH_MAX_GEMINI (default 40).
YOLO-only mode (CAMWATCH_MODE=yolo, started from the app's Settings → "YOLO camera scan" through the yoloscan function):
  no Gemini at all; every picture where YOLO is at least CAMWATCH_CONF sure (default 0.6 in this mode) is saved with verdict 'yolo',
  which the app shows only to whoever started the scan, labeled as unchecked. It never becomes a 'police' marker or a push alert.
Without the Supabase secrets it still runs and just prints what it found (handy for a first test).
"""
import base64
import concurrent.futures as cf
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

HERE = Path(__file__).resolve().parent
MODEL = HERE / "police.onnx"
REPO = os.environ.get("GITHUB_REPOSITORY", "sebas2007/Cop-tracker")
TILES = os.environ.get("CAMWATCH_TILES", "20_-36,20_-37,20_-38,19_-44").split(",")   # NYC + Long Island, Indianapolis
MODE = (os.environ.get("CAMWATCH_MODE") or "gemini").strip().lower()                 # "gemini" (normal) or "yolo" (YOLO only)
CONF = float(os.environ.get("CAMWATCH_CONF") or ("0.6" if MODE == "yolo" else "0.35"))   # YOLO threshold
MAX_BOX = 0.15                                          # a real cop on a traffic camera is never most of the picture
MAX_GEMINI = int(os.environ.get("CAMWATCH_MAX_GEMINI", "40"))
UA = {"User-Agent": "LI-Heat-camwatch/1.0 (+https://github.com/sebas2007/Cop-tracker)"}

PROMPT = """This is one still frame from a public highway / street traffic camera.
Is a POLICE vehicle visible? Count it if you see: a marked police car or SUV, police light bars (on or off), flashing red/blue lights,
or a traffic stop (a car pulled over with a police vehicle behind it). Also notice other emergency scenes (fire truck, ambulance, crash with responders).
Ordinary white cars/SUVs, taxis, buses, city/utility vehicles are NOT police.
If the picture is too dark, blurry, tiny, frozen, a "camera offline" card, or the road is too far to judge, say "unclear".
Answer ONLY with JSON: {"verdict": "police" | "emergency" | "none" | "unclear", "confidence": 0-100, "note": "one short sentence, max 18 words, saying what and where in the picture"}"""


def get(url, timeout=20, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


# ---------------------------------------------------------------- cameras
def load_cams():
    cams = []
    for t in TILES:
        try:
            cams += [c for c in json.loads(get(f"https://raw.githubusercontent.com/{REPO}/data/tc/{t.strip()}.json"))
                     if len(c) >= 6 and c[3]]
        except Exception as e:
            print(f"  tile {t}: skipped ({e})")
    return cams                       # each: [lat, lon, name, image_url, video_url, source]


def grab(cam):
    try:
        b = get(cam[3], timeout=15)
    except Exception:
        return None
    return (cam, b) if len(b) >= 3000 else None


# ---------------------------------------------------------------- YOLO (onnxruntime, no torch needed)
class Police:
    def __init__(self, path):
        so = ort.SessionOptions()
        so.intra_op_num_threads = os.cpu_count() or 2
        self.s = ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])
        self.inp = self.s.get_inputs()[0].name
        self.size = self.s.get_inputs()[0].shape[2] if isinstance(self.s.get_inputs()[0].shape[2], int) else 640

    def __call__(self, img):
        """Returns [(conf, cx, cy, w, h)] normalized to the original picture, after NMS."""
        h0, w0 = img.shape[:2]
        r = min(self.size / h0, self.size / w0)
        nw, nh = int(round(w0 * r)), int(round(h0 * r))
        pad = np.full((self.size, self.size, 3), 114, np.uint8)
        top, left = (self.size - nh) // 2, (self.size - nw) // 2
        pad[top:top + nh, left:left + nw] = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
        x = pad[:, :, ::-1].transpose(2, 0, 1)[None].astype(np.float32) / 255.0      # BGR -> RGB, NCHW
        out = self.s.run(None, {self.inp: x})[0][0]                                  # (4 + classes, 8400)
        boxes, scores = out[:4].T, out[4:].max(0)
        keep = scores >= CONF
        boxes, scores = boxes[keep], scores[keep]
        if not len(scores):
            return []
        xyxy = np.stack([boxes[:, 0] - boxes[:, 2] / 2, boxes[:, 1] - boxes[:, 3] / 2, boxes[:, 2], boxes[:, 3]], 1)
        idx = cv2.dnn.NMSBoxes(xyxy.tolist(), scores.tolist(), CONF, 0.5)
        res = []
        for i in np.array(idx).flatten():
            cx, cy, bw, bh = boxes[i]
            res.append((float(scores[i]), (cx - left) / r / w0, (cy - top) / r / h0, bw / r / w0, bh / r / h0))
        return res


# ---------------------------------------------------------------- Gemini (the final say)
def gemini(img_bytes, key):
    mime = "image/png" if img_bytes[:4] == b"\x89PNG" else "image/jpeg"
    body = json.dumps({
        "contents": [{"parts": [{"inline_data": {"mime_type": mime, "data": base64.b64encode(img_bytes).decode()}},
                                {"text": PROMPT}]}],
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 2048, "responseMimeType": "application/json",
                             "responseSchema": {"type": "OBJECT", "properties": {
                                 "verdict": {"type": "STRING", "enum": ["police", "emergency", "none", "unclear"]},
                                 "confidence": {"type": "INTEGER"}, "note": {"type": "STRING"}},
                                 "required": ["verdict", "confidence", "note"]}},
    }).encode()
    busy = False
    for m in dict.fromkeys(x for x in [os.environ.get("GEMINI_MODEL"), "gemini-3.6-flash", "gemini-2.5-flash",
                                       "gemini-2.5-flash-lite"] if x):
        try:
            raw = get(f"https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent", timeout=60,
                      data=body, headers={"Content-Type": "application/json", "x-goog-api-key": key})
        except urllib.error.HTTPError as e:
            if e.code in (400, 404):
                continue
            if e.code in (429, 500, 503):
                busy = True
                continue
            return None, f"Gemini HTTP {e.code}"
        except Exception as e:
            return None, str(e)[:80]
        try:
            j = json.loads(raw)
            text = "".join(p.get("text", "") for p in j["candidates"][0]["content"]["parts"])
            o = json.loads(re.search(r"\{[\s\S]*\}", text).group(0))
        except Exception:
            return {"verdict": "unclear", "confidence": 0, "note": "unreadable answer"}, None
        v = o.get("verdict") if o.get("verdict") in ("police", "emergency", "none", "unclear") else "unclear"
        return {"verdict": v, "confidence": max(0, min(100, int(o.get("confidence") or 0))),
                "note": str(o.get("note") or "")[:160]}, None
    return None, "Gemini busy" if busy else "no Gemini model available"


# ---------------------------------------------------------------- Supabase
def save(rows):
    url, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (url and key and rows):
        return "not saved (no Supabase secrets)" if rows else "nothing to save"
    req = urllib.request.Request(f"{url}/rest/v1/cam_ai?on_conflict=url", data=json.dumps(rows).encode(), method="POST",
                                 headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json",
                                          "Prefer": "resolution=merge-duplicates,return=minimal"})
    try:
        urllib.request.urlopen(req, timeout=30).read()
        return f"saved {len(rows)} to cam_ai"
    except urllib.error.HTTPError as e:
        return f"Supabase HTTP {e.code}: {e.read()[:200]!r}"


def main():
    t0 = time.time()
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    model = Police(MODEL)
    cams = load_cams()
    with cf.ThreadPoolExecutor(32) as ex:
        frames = [f for f in ex.map(grab, cams) if f]
    print(f"{len(cams)} cameras, {len(frames)} pictures in {time.time() - t0:.0f}s")

    flagged, seen = [], set()
    for cam, b in frames:
        h = hashlib.md5(b).hexdigest()
        if h in seen:                      # the same camera listed by two sources
            continue
        seen.add(h)
        img = cv2.imdecode(np.frombuffer(b, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            continue
        dets = [d for d in model(img) if d[3] * d[4] <= MAX_BOX]
        if dets:
            flagged.append((max(d[0] for d in dets), cam, b))
    flagged.sort(key=lambda x: -x[0])
    print(f"YOLO flagged {len(flagged)} pictures at >= {CONF:.2f} ({time.time() - t0:.0f}s)")

    if MODE == "yolo":                     # YOLO only: no Gemini; saved as 'yolo' (unchecked), never as 'police'
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        rows = [{"url": cam[3] + "#yolo", "lat": cam[0], "lon": cam[1], "name": str(cam[2])[:80], "verdict": "yolo", "conf": int(round(s * 100)),
                 "note": f"YOLO only, not double-checked: possible police car ({int(round(s * 100))}% sure)", "at": now} for s, cam, _ in flagged[:200]]
        for r in rows:
            print(f"  {r['conf']}%  {r['name']}")
        print(f"YOLO-only scan: {len(rows)} matches. {save(rows)}. Took {time.time() - t0:.0f}s.")
        return

    if not key:
        for s, cam, _ in flagged:
            print(f"  {s:.2f}  {cam[2]}")
        sys.exit("GEMINI_API_KEY isn't set: nothing was checked or saved.")

    rows, cops = [], 0
    for s, cam, b in flagged[:MAX_GEMINI]:
        ans, err = gemini(b, key)
        if err and "busy" in err:          # free tier: a few requests a minute. Wait for the minute to roll over, try once more
            print(f"  {s:.2f}  {cam[2]}: Gemini busy, waiting 40 s...")
            time.sleep(40)
            ans, err = gemini(b, key)
        if err:
            print(f"  {s:.2f}  {cam[2]}: {err}")
            if "busy" in err:
                break                      # still busy: today's quota is probably used up, try again next run
            continue
        cops += ans["verdict"] == "police"
        print(f"  {s:.2f}  {cam[2]}: {ans['verdict']} {ans['confidence']}%  {ans['note']}")
        rows.append({"url": cam[3], "lat": cam[0], "lon": cam[1], "name": str(cam[2])[:80], "verdict": ans["verdict"],
                     "conf": ans["confidence"], "note": ans["note"], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        time.sleep(7)                      # stay under the free tier's per-minute limit
    print(f"Gemini confirmed {cops} police of {len(rows)} checked. {save(rows)}. Took {time.time() - t0:.0f}s.")


if __name__ == "__main__":
    main()
