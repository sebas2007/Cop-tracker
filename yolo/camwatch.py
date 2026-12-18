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
import math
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
MODEL_TAG = hashlib.md5(MODEL.read_bytes()).hexdigest()[:8] if MODEL.exists() else ""   # which model version ran (admin page)
REPO = os.environ.get("GITHUB_REPOSITORY", "sebas2007/Cop-tracker")
TILES = os.environ.get("CAMWATCH_TILES", "20_-36,20_-37,20_-38,19_-44").split(",")   # NYC + Long Island, Indianapolis
MODE = (os.environ.get("CAMWATCH_MODE") or "gemini").strip().lower()                 # "gemini" (normal) or "yolo" (YOLO only)
# YOLO threshold. Normal mode screens LOW (0.20) so it misses as few police cars as possible: more ordinary cars get flagged,
# but Gemini throws those out. The YOLO-only button (no Gemini) keeps a high bar instead.
CONF = float(os.environ.get("CAMWATCH_CONF") or ("0.4" if MODE == "yolo" else "0.20"))
FALLBACK_CONF = 0.6                                     # Gemini out of checks, before there's enough history to calibrate (see calibrate())
LABELS_PER_DAY = {"police": 40, "not": 50}              # Gemini-checked pictures kept to retrain YOLO (storage stays small)
MAX_BOX = 0.15                                          # a real cop on a traffic camera is never most of the picture
MAX_GEMINI = int(os.environ.get("CAMWATCH_MAX_GEMINI", "40"))
UA = {"User-Agent": "LI-Heat-camwatch/1.0 (+https://github.com/sebas2007/Cop-tracker)"}

PROMPT = """This is one still frame from a public highway / street traffic camera.
Is a POLICE vehicle visible? Count it if you see: a marked police car or SUV, police light bars (on or off), flashing red/blue lights,
or a traffic stop (a car pulled over with a police vehicle behind it). Also notice other emergency scenes (fire truck, ambulance, crash with responders).
Ordinary white cars/SUVs, taxis, buses, city/utility vehicles are NOT police.
If the picture is too dark, blurry, tiny, frozen, a "camera offline" card, or the road is too far to judge, say "unclear".
Also give a tight box around EACH police vehicle you count, as box_2d [ymin, xmin, ymax, xmax] scaled 0-1000 (empty list if none).
Answer ONLY with JSON: {"verdict": "police" | "emergency" | "none" | "unclear", "confidence": 0-100, "note": "one short sentence, max 18 words, saying what and where in the picture", "boxes": [{"box_2d": [ymin, xmin, ymax, xmax]}]}"""
# Gemini models to try, in order. Each has its own free daily quota, so when one is used up the next one answers.
# (The 2.5 models were retired in late 2026: kept last in case a key still has them.)
GEMINI_MODELS = ["gemini-3.6-flash", "gemini-flash-latest", "gemini-flash-lite-latest", "gemini-3.6-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite"]
TEACH = int(os.environ.get("CAMWATCH_TEACH", "5"))        # extra pictures per run that Gemini labels for training (YOLO's near-misses + 1 random)
TEACH_PER_DAY = int(os.environ.get("CAMWATCH_TEACH_DAY", "80"))
_dead = set()                                             # models that said "not found" / "used up" this run: don't ask them again


def get(url, timeout=20, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


# ---------------------------------------------------------------- cameras
def load_cams(tiles=None):
    cams = []
    for t in (tiles or TILES):
        try:
            cams += [c for c in json.loads(get(f"https://raw.githubusercontent.com/{REPO}/data/tc/{t.strip()}.json"))
                     if len(c) >= 6 and c[3]]
        except Exception as e:
            print(f"  tile {t}: skipped ({e})")
    return cams                       # each: [lat, lon, name, image_url, video_url, source]


def tiles_around(pts, pad=0.15):
    """the 2° camera tiles that cover these points (with a little margin)"""
    out = set()
    for la, lo in pts:
        for dla in (-pad, 0, pad):
            for dlo in (-pad, 0, pad):
                out.add(f"{math.floor((la + dla) / 2)}_{math.floor((lo + dlo) / 2)}")
    return sorted(out)


ROTATE = int(os.environ.get("CAMWATCH_ROTATE", "1500"))   # cameras from the rest of the US added to each scheduled run


def rotating_batch():
    """The rest of the country, a slice per run: the other camera tiles are cut into batches of ~ROTATE cameras and each
    scheduled run (every 15 min) takes the next one, so every US city gets checked every few hours, not only NYC/LI/Indy."""
    try:
        idx = json.loads(get(f"https://raw.githubusercontent.com/{REPO}/data/tc/index.json"))["tiles"]
    except Exception as e:
        print(f"  no camera index: {e}")
        return []
    home = {t.strip() for t in TILES}
    batches, cur, n = [], [], 0
    for t, c in sorted(idx.items()):
        if t in home or not c:
            continue
        cur.append(t)
        n += c
        if n >= ROTATE:
            batches.append(cur)
            cur, n = [], 0
    if cur:
        batches.append(cur)
    if not batches:
        return []
    k = int(time.time() // 900) % len(batches)
    print(f"  + rest of the US: batch {k + 1}/{len(batches)} ({', '.join(batches[k])})")
    return load_cams(batches[k])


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
        # police class only (class 0; 1 = ordinary car). Before, the best of BOTH classes counted, so plain cars could pass as police
        boxes, scores = out[:4].T, (out[4] if out.shape[0] > 5 else out[4:].max(0))
        self.top = float(scores.max()) if scores.size else 0.0                   # the best police score anywhere (for near-misses)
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
def _gemini_only(img_bytes, key):
    mime = "image/png" if img_bytes[:4] == b"\x89PNG" else "image/jpeg"
    body = json.dumps({
        "contents": [{"parts": [{"inline_data": {"mime_type": mime, "data": base64.b64encode(img_bytes).decode()}},
                                {"text": PROMPT}]}],
        "generationConfig": {"temperature": 0.1, "maxOutputTokens": 2048, "responseMimeType": "application/json",
                             "responseSchema": {"type": "OBJECT", "properties": {
                                 "verdict": {"type": "STRING", "enum": ["police", "emergency", "none", "unclear"]},
                                 "confidence": {"type": "INTEGER"}, "note": {"type": "STRING"},
                                 "boxes": {"type": "ARRAY", "items": {"type": "OBJECT", "properties": {"box_2d": {"type": "ARRAY", "items": {"type": "INTEGER"}}}}}},
                                 "required": ["verdict", "confidence", "note"]}},
    }).encode()
    busy = False
    for m in dict.fromkeys(x for x in [os.environ.get("GEMINI_MODEL"), *GEMINI_MODELS] if x and x not in _dead):
        try:
            raw = get(f"https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent", timeout=60,
                      data=body, headers={"Content-Type": "application/json", "x-goog-api-key": key})
        except urllib.error.HTTPError as e:
            if e.code in (400, 403, 404):
                _dead.add(m)               # this model isn't there for this key: skip it for the rest of the run
                continue
            if e.code == 429:
                try:
                    daily = b"PerDay" in e.read() or True
                except Exception:
                    daily = True
                _dead.add(m)               # its quota is used up: the next model has its own
                busy = True
                continue
            if e.code in (500, 503):
                busy = True
                continue
            return None, f"Gemini HTTP {e.code}"
        except Exception as e:             # a timeout or dropped connection: this model is slow right now, try the next one
            busy = True
            print(f"  gemini {m}: {str(e)[:60]}")
            continue
        try:
            j = json.loads(raw)
            text = "".join(p.get("text", "") for p in j["candidates"][0]["content"]["parts"])
            o = json.loads(re.search(r"\{[\s\S]*\}", text).group(0))
        except Exception:
            return {"verdict": "unclear", "confidence": 0, "note": "unreadable answer"}, None
        v = o.get("verdict") if o.get("verdict") in ("police", "emergency", "none", "unclear") else "unclear"
        gb = []                                                   # Gemini's own boxes → YOLO format (cx, cy, w, h, 0-1)
        for x in o.get("boxes") or []:
            try:
                y0, x0, y1, x1 = [max(0, min(1000, float(t))) / 1000 for t in (x.get("box_2d") or [])[:4]]
                if x1 - x0 > .005 and y1 - y0 > .005:
                    gb.append((1.0, (x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0))
            except Exception:
                pass
        return {"verdict": v, "confidence": max(0, min(100, int(o.get("confidence") or 0))),
                "note": str(o.get("note") or "")[:160], "boxes": gb, "model": m}, None
    return None, "Gemini busy" if busy else "no Gemini model available"


# ---------------------------------------------------------------- backups when Gemini's free quota runs out
# GitHub Models: free, and needs no key of its own (the workflow's GITHUB_TOKEN with "models: read").
# Groq: free too, only used if a GROQ_API_KEY secret exists. Both speak the OpenAI chat format.
ALT = [p for p in [
    ("github", "https://models.github.ai/inference/chat/completions", os.environ.get("GITHUB_TOKEN", "").strip(),
     ["openai/gpt-4.1-mini", "openai/gpt-4o-mini", "openai/gpt-4.1", "openai/gpt-4o"]),
    ("groq", "https://api.groq.com/openai/v1/chat/completions", os.environ.get("GROQ_API_KEY", "").strip(),
     ["qwen/qwen3.6-27b", "meta-llama/llama-4-scout-17b-16e-instruct", "meta-llama/llama-4-maverick-17b-128e-instruct"]),
] if p[2]]


def _openai_like(img_bytes):
    mime = "image/png" if img_bytes[:4] == b"\x89PNG" else "image/jpeg"
    msg = [{"role": "user", "content": [
        {"type": "text", "text": PROMPT + '\nAnswer with JSON only: {"verdict": "police|emergency|none|unclear", "confidence": 0-100, '
                                          '"note": "...", "boxes": [{"box_2d": [ymin, xmin, ymax, xmax]}]} with box numbers 0-1000.'},
        {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{base64.b64encode(img_bytes).decode()}"}}]}]
    for name, url, tok, models in ALT:
        for m in models:
            if f"{name}:{m}" in _dead:
                continue
            body = {"model": m, "messages": msg, "temperature": 0.1, "max_tokens": 600}
            if name == "github":
                body["response_format"] = {"type": "json_object"}
            try:
                # a real User-Agent: Groq's Cloudflare front door answers 403 to "Python-urllib"
                raw = get(url, timeout=60, data=json.dumps(body).encode(),
                          headers={"Content-Type": "application/json", "Accept": "application/json", "Authorization": f"Bearer {tok}",
                                   "User-Agent": "scout-camwatch/1.0 (+https://github.com/sebas2007/Cop-tracker)"})
                try:
                    text = json.loads(raw)["choices"][0]["message"]["content"] or ""
                except Exception:
                    print(f"  {name} {m}: unexpected answer {raw[:120]!r}")
                    _dead.add(f"{name}:{m}")
                    continue
                o = json.loads(re.search(r"\{[\s\S]*\}", text).group(0))
            except urllib.error.HTTPError as e:
                try:
                    why = e.read()[:120]
                except Exception:
                    why = b""
                print(f"  {name} {m}: HTTP {e.code} {why!r}")
                _dead.add(f"{name}:{m}")       # not available / quota used / too big: next one
                continue
            except Exception as e:
                print(f"  {name} {m}: {str(e)[:60]}")
                continue
            v = o.get("verdict") if o.get("verdict") in ("police", "emergency", "none", "unclear") else "unclear"
            gb = []
            for x in o.get("boxes") or []:
                try:
                    y0, x0, y1, x1 = [max(0, min(1000, float(t))) / 1000 for t in (x.get("box_2d") or [])[:4]]
                    if x1 - x0 > .005 and y1 - y0 > .005:
                        gb.append((1.0, (x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0))
                except Exception:
                    pass
            try:
                conf = max(0, min(100, int(o.get("confidence") or 0)))
            except Exception:
                conf = 0
            return {"verdict": v, "confidence": conf, "note": str(o.get("note") or "")[:160], "boxes": gb, "model": f"{name}:{m}"}, None
    return None, "backups busy"


def gemini(img_bytes, key):
    """Gemini first (best answers + boxes); if it's out of free checks, GitHub Models, then Groq."""
    err = "no Gemini model available"
    if key:
        ans, err = _gemini_only(img_bytes, key)
        if ans:
            return ans, None
        if err and not ("busy" in err or "no Gemini" in err):
            return None, err
    if ALT:
        ans, e2 = _openai_like(img_bytes)
        if ans:
            return ans, None
    return None, err



# ---------------------------------------------------------------- the picture the AI saw, with a box around each match
def boxed(b, dets):
    img = cv2.imdecode(np.frombuffer(b, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return None
    h, w = img.shape[:2]
    t = max(2, round(min(w, h) / 160))
    for s, cx, cy, bw, bh in dets:
        x0, y0, x1, y1 = int((cx - bw / 2) * w), int((cy - bh / 2) * h), int((cx + bw / 2) * w), int((cy + bh / 2) * h)
        pad = max(3, t * 2)
        x0, y0, x1, y1 = max(0, x0 - pad), max(0, y0 - pad), min(w - 1, x1 + pad), min(h - 1, y1 + pad)
        cv2.rectangle(img, (x0, y0), (x1, y1), (0, 0, 0), t + 2)
        cv2.rectangle(img, (x0, y0), (x1, y1), (40, 40, 255), t)
        label = f"POLICE? {int(round(s * 100))}%"
        fs = max(.45, min(w, h) / 700)
        (tw, th), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, fs, max(1, t // 2))
        ly = y0 - 6 if y0 - th - 10 > 0 else y1 + th + 8
        cv2.rectangle(img, (x0, ly - th - 6), (x0 + tw + 8, ly + 4), (40, 40, 255), -1)
        cv2.putText(img, label, (x0 + 4, ly), cv2.FONT_HERSHEY_SIMPLEX, fs, (255, 255, 255), max(1, t // 2), cv2.LINE_AA)
    ok, out = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 82])
    return out.tobytes() if ok else None


def upload_snap(b, dets, url):
    """Saves the boxed picture to the public Supabase Storage bucket `camsnaps` (setup23.sql) → its web address, or None."""
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (base and key):
        return None
    img = boxed(b, dets)
    if not img:
        return None
    name = time.strftime("%Y%m%d", time.gmtime()) + "/" + hashlib.md5((url + str(time.time())).encode()).hexdigest()[:16] + ".jpg"
    req = urllib.request.Request(f"{base}/storage/v1/object/camsnaps/{name}", data=img, method="POST",
                                 headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "image/jpeg", "x-upsert": "true"})
    try:
        urllib.request.urlopen(req, timeout=30).read()
        return f"{base}/storage/v1/object/public/camsnaps/{name}"
    except Exception as e:
        print(f"  snapshot upload failed: {str(e)[:100]}")
        return None


def pics(b, dets, url, on=True):
    """The two pictures for a match: `snap` (red boxes, for people) and `raw` (no boxes, for teaching YOLO) + the boxes.
    Always returns the same keys (Supabase needs every saved row to have the same columns)."""
    out = {"snap": None, "raw": None, "boxes": None}
    if not on:
        return out
    out["snap"] = upload_snap(b, dets, url)
    if out["snap"]:
        out["raw"] = upload_raw(b, out["snap"])
        out["boxes"] = [[round(float(v), 4) for v in d] for d in dets]
    return out


def upload_raw(b, snap_url):
    """Same name as the boxed picture + '.raw.jpg' (re-encoded so it's a clean JPEG)."""
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    img = cv2.imdecode(np.frombuffer(b, np.uint8), cv2.IMREAD_COLOR)
    if img is None or not (base and key):
        return None
    ok, out = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 90])
    name = snap_url.split("/camsnaps/", 1)[-1][:-4] + ".raw.jpg"
    req = urllib.request.Request(f"{base}/storage/v1/object/camsnaps/{name}", data=out.tobytes(), method="POST",
                                 headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "image/jpeg", "x-upsert": "true"})
    try:
        urllib.request.urlopen(req, timeout=30).read()
        return f"{base}/storage/v1/object/public/camsnaps/{name}"
    except Exception:
        return None


def keep_labeled():
    """Pictures you answered "cop / not a cop" on (setup25.sql) are copied to camsnaps/labels/, which is never cleaned up,
    so they're still there when the "Train police detector" job runs, days later."""
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (base and key):
        return
    hd = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    try:
        req = urllib.request.Request(f"{base}/rest/v1/yolo_labels?kept=eq.false&raw=not.is.null&select=id,raw&limit=200", headers=hd)
        todo = json.loads(urllib.request.urlopen(req, timeout=20).read())
    except Exception:
        return                                       # setup25.sql not run yet
    n = 0
    for row in todo:
        src = row["raw"].split("/object/public/camsnaps/", 1)[-1]
        if src.startswith("labels/"):
            continue
        dst = "labels/" + src.replace("/", "_")
        try:
            r = urllib.request.Request(f"{base}/storage/v1/object/copy", method="POST", headers=hd,
                                       data=json.dumps({"bucketId": "camsnaps", "sourceKey": src, "destinationKey": dst}).encode())
            urllib.request.urlopen(r, timeout=20).read()
        except urllib.error.HTTPError as e:
            if e.code != 409 and b"exists" not in e.read():   # already copied is fine; gone (older than 3 days) → give up on it
                pass
        except Exception:
            continue
        new = f"{base}/storage/v1/object/public/camsnaps/{dst}"
        r = urllib.request.Request(f"{base}/rest/v1/yolo_labels?id=eq.{row['id']}", method="PATCH", headers={**hd, "Prefer": "return=minimal"},
                                   data=json.dumps({"raw": new, "kept": True}).encode())
        try:
            urllib.request.urlopen(r, timeout=20).read(); n += 1
        except Exception:
            pass
    if n:
        print(f"  kept {n} labeled pictures for training")


def cleanup_snaps():
    """Deletes boxed pictures older than ~2 days (keeps the free storage small)."""
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (base and key):
        return
    hd = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    for days in (3, 4, 5):
        day = time.strftime("%Y%m%d", time.gmtime(time.time() - days * 86400))
        try:
            req = urllib.request.Request(f"{base}/storage/v1/object/list/camsnaps", method="POST", headers=hd,
                                         data=json.dumps({"prefix": day + "/", "limit": 1000}).encode())
            names = [day + "/" + o["name"] for o in json.loads(urllib.request.urlopen(req, timeout=20).read()) if o.get("name")]
            if names:
                req = urllib.request.Request(f"{base}/storage/v1/object/camsnaps", method="DELETE", headers=hd, data=json.dumps({"prefixes": names}).encode())
                urllib.request.urlopen(req, timeout=30).read()
                print(f"  removed {len(names)} old pictures from {day}")
        except Exception:
            pass


# ---------------------------------------------------------------- progress bar for the app's "Scan cameras now" (setup24.sql)
SCAN = (os.environ.get("CAMWATCH_SCAN") or "").strip()
_prog = {"t": 0.0}


def progress(stage, done=0, total=0, found=0, end=False, failed=False):
    """Writes how far the scan is into yolo_scans, at most every 2 s (always at the end)."""
    if not SCAN.isdigit() or (not end and time.time() - _prog["t"] < 2):
        return
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (base and key):
        return
    _prog["t"] = time.time()
    body = {"stage": stage, "done": int(done), "total": int(total), "found": int(found)}
    if end:
        body.update(finished_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), failed=failed)
    req = urllib.request.Request(f"{base}/rest/v1/yolo_scans?id=eq.{SCAN}", data=json.dumps(body).encode(), method="PATCH",
                                 headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json", "Prefer": "return=minimal"})
    try:
        urllib.request.urlopen(req, timeout=10).read()
    except Exception:
        pass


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
        msg = e.read()[:300]
        if (b"raw" in msg or b"boxes" in msg) and any("raw" in r for r in rows):   # setup25.sql not run yet: save without them
            return save([{k: v for k, v in r.items() if k not in ("raw", "boxes")} for r in rows]) + " (run setup25.sql to keep training data)"
        if b"snap" in msg and any("snap" in r for r in rows):   # setup23.sql not run yet: save without the pictures
            return save([{k: v for k, v in r.items() if k != "snap"} for r in rows]) + " (pictures skipped: run setup23.sql)"
        return f"Supabase HTTP {e.code}: {msg!r}"


# ---------------------------------------------------------------- Supabase helpers + teaching YOLO from Gemini's answers
def sb(method, path, body=None, prefer="return=minimal"):
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (base and key):
        return None
    req = urllib.request.Request(f"{base}/rest/v1/{path}", method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json", "Prefer": prefer})
    try:
        t = urllib.request.urlopen(req, timeout=30).read()
        return json.loads(t) if t else True
    except Exception as e:
        why = ""
        try:                                   # Supabase says what was wrong (a missing column, a bad value): show it
            why = " · " + e.read().decode()[:200]
        except Exception:
            pass
        print(f"  supabase {path.split('?')[0]}: {str(e)[:120]}{why}")
        return None


def load_cal():
    """How sure YOLO has to be when Gemini can't check: learned from every past YOLO-score-vs-Gemini answer (setup30.sql)."""
    r = sb("GET", "app_config?k=eq.yolo_cal&select=v")
    return (r[0]["v"] if r and isinstance(r, list) and r and isinstance(r[0].get("v"), dict) else {}) or {}


def prec_for(cal, s):
    """Share of past YOLO matches at about this score that Gemini said really were police."""
    best = None
    for t, p, n in cal.get("bins", []):
        if s >= t and n >= 5:
            best = p
    return best


def calibrate(pairs):
    """pairs = [(yolo score, police?)]. Picks the lowest YOLO score at which at least 80% of past matches were real police
    (with enough examples), so YOLO alone stays accurate when Gemini is out."""
    bins, total = [], len(pairs)
    for i in range(20, 95, 5):
        t = i / 100
        sel = [pol for sc, pol in pairs if sc >= t]
        if sel:
            bins.append([t, round(sum(sel) / len(sel), 3), len(sel)])
    pick = next((b for b in bins if b[2] >= 12 and b[1] >= 0.8), None)
    if pick:
        thr, p, n = pick
    elif total < 30:
        thr, p, n = FALLBACK_CONF, None, 0                  # not enough history yet: a safe middle
    else:
        good = [b for b in bins if b[2] >= 5]
        top = max(good, key=lambda b: (b[1], -b[0])) if good else None
        thr, p, n = (max(0.85, top[0]) if top else 0.85), (top[1] if top else None), (top[2] if top else 0)   # YOLO never gets to 80%: be strict
    return {"t": thr, "p": p, "n": n, "total": total, "bins": bins, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}


def save_training(b, dets, police, budget, src="gemini", gboxes=None):
    """A Gemini-checked picture → yolo_labels (police / not), stored for good under camsnaps/labels/.
    Police: Gemini's own boxes when it gave some (they're where the police car really is), else YOLO's.
    Not police: YOLO's boxes (the look-alike it was fooled by), or none (a plain 'nothing here' picture)."""
    lab = "police" if police else "not"
    if police and gboxes:
        dets = gboxes
    if police and not dets:
        return
    if budget.get(lab, 0) <= 0:
        return
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    img = cv2.imdecode(np.frombuffer(b, np.uint8), cv2.IMREAD_COLOR)
    if img is None or not (base and key):
        return
    ok, out = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 88])
    name = "labels/g" + time.strftime("%Y%m%d", time.gmtime()) + "_" + hashlib.md5(b).hexdigest()[:16] + ".jpg"
    req = urllib.request.Request(f"{base}/storage/v1/object/camsnaps/{name}", data=out.tobytes(), method="POST",
                                 headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "image/jpeg", "x-upsert": "true"})
    try:
        urllib.request.urlopen(req, timeout=30).read()
    except Exception:
        return
    raw = f"{base}/storage/v1/object/public/camsnaps/{name}"
    if sb("POST", "yolo_labels", [{"url": raw, "label": lab, "raw": raw, "boxes": [[round(float(v), 4) for v in d] for d in dets],
                                   "conf": int(round(dets[0][0] * 100)) if dets else 0, "kept": True, "src": src}]):
        budget[lab] -= 1


def labels_left():
    day = time.strftime("%Y-%m-%d", time.gmtime())
    r = sb("GET", f"yolo_labels?uid=is.null&created_at=gte.{day}T00:00:00Z&select=label&limit=500")
    used = {"police": 0, "not": 0}
    for x in r or []:
        used[x["label"]] = used.get(x["label"], 0) + 1
    return {k: max(0, v - used.get(k, 0)) for k, v in LABELS_PER_DAY.items()}


def update_cal(new_pairs):
    if new_pairs:
        sb("POST", "yolo_pairs", [{"score": round(float(sc), 3), "police": bool(pol), "src": "camwatch"} for sc, pol in new_pairs])
    since = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 30 * 86400))
    rows = sb("GET", f"yolo_pairs?at=gte.{since}&select=score,police&limit=20000")
    if not isinstance(rows, list):
        return None
    cal = calibrate([(r["score"], r["police"]) for r in rows])
    sb("POST", "app_config", [{"k": "yolo_cal", "v": cal}], prefer="resolution=merge-duplicates,return=minimal")
    print(f"YOLO calibration: {cal['total']} Gemini answers, alone it needs >= {cal['t']:.2f} ({cal['p']} were police at that score)")
    return cal


def yolo_fallback(flagged, limit=15, cal=None):
    """Strong YOLO matches as unconfirmed police alerts (used when Gemini is out of free checks). How strong is learned from
    Gemini's past answers (calibrate()), so YOLO alone stays about as accurate as it has proven to be."""
    cal = cal if cal is not None else load_cal()
    thr = float(cal.get("t") or FALLBACK_CONF)
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    out = []
    for s, cam, b, dets in [f for f in flagged if f[0] >= thr][:limit]:
        pct, p = int(round(s * 100)), prec_for(cal, s)
        why = f"about {int(round(p * 100))}% of matches like this were real police in {cal.get('total', 0)} past Gemini checks" if p is not None else f"YOLO {pct}% sure"
        out.append({"url": cam[3], "lat": cam[0], "lon": cam[1], "name": str(cam[2])[:80], "verdict": "police", "conf": int(round((p if p is not None else min(.75, s)) * 100)),
                    "note": f"Unconfirmed, YOLO only (Gemini is out of checks): {why}. May be wrong.", "at": now,
                    **pics(b, dets, cam[3])})
    return out


def main():
    t0 = time.time()
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    model = Police(MODEL)
    raw_near = (os.environ.get("CAMWATCH_NEAR") or "").strip()
    pts_any = []
    try:                                          # a scan from the app: load the camera tiles where you are, anywhere in the US
        if raw_near.startswith("R:"):
            pts_any = [tuple(map(float, p.split(","))) for p in raw_near[2:].split("|")[0].split(";") if p]
        elif len(raw_near.split(",")) == 3:
            pts_any = [tuple(map(float, raw_near.split(",")[:2]))]
    except ValueError:
        pts_any = []
    if pts_any:
        mi_ = float(raw_near.split("|")[1]) if raw_near.startswith("R:") else float(raw_near.split(",")[2])
        cams = load_cams(tiles_around(pts_any, pad=min(1.0, mi_ / 69 + 0.05)))
    else:
        cams = load_cams()
        if ROTATE > 0:
            cams += rotating_batch()
    if raw_near.startswith("R:"):                 # "R:lat,lon;lat,lon;…|miles": only cameras along your route (from the app while navigating)
        try:
            pts_s, mi = raw_near[2:].split("|")
            pts = [tuple(map(float, p.split(","))) for p in pts_s.split(";") if p]
            mi = float(mi)
            k = math.cos(math.radians(pts[0][0]))

            def seg_mi(c, a, b):                  # miles from camera c to the road piece a→b (flat-earth is fine at this scale)
                ax, ay, bx, by, cx, cy = a[1] * k, a[0], b[1] * k, b[0], c[1] * k, c[0]
                dx, dy = bx - ax, by - ay
                t = max(0.0, min(1.0, ((cx - ax) * dx + (cy - ay) * dy) / (dx * dx + dy * dy or 1e-12)))
                return math.hypot(cx - ax - t * dx, cy - ay - t * dy) * 69.05
            segs = list(zip(pts, pts[1:])) or [(pts[0], pts[0])]
            lo_la, hi_la = min(p[0] for p in pts) - .05, max(p[0] for p in pts) + .05
            lo_lo, hi_lo = min(p[1] for p in pts) - .07, max(p[1] for p in pts) + .07
            cams = [c for c in cams if lo_la <= c[0] <= hi_la and lo_lo <= c[1] <= hi_lo and min(seg_mi(c, a, b) for a, b in segs) <= mi]
            print(f"Only cameras within {mi} mi of your route ({len(pts)} points): {len(cams)}")
        except ValueError:
            pass
    near = raw_near.split(",")                    # "lat,lon,miles" from the app's manual scan: only cameras around you
    if len(near) == 3 and not raw_near.startswith("R:"):
        try:
            la, lo, mi = map(float, near)
            k = math.cos(math.radians(la))
            cams = [c for c in cams if ((c[0] - la) ** 2 + ((c[1] - lo) * k) ** 2) ** .5 * 69.05 <= mi]
            print(f"Only cameras within {mi:.0f} mi of {la:.3f},{lo:.3f}: {len(cams)}")
        except ValueError:
            pass
    progress("download", 0, len(cams), end=False)
    frames = []
    with cf.ThreadPoolExecutor(32) as ex:
        for i, f in enumerate(cf.as_completed([ex.submit(grab, c) for c in cams]), 1):
            if f.result():
                frames.append(f.result())
            progress("download", i, len(cams))
    print(f"{len(cams)} cameras, {len(frames)} pictures in {time.time() - t0:.0f}s")

    flagged, seen, scored = [], set(), []
    # A picture identical to last run's (frozen or "camera offline" feeds, cameras that didn't update in 15 min) was already
    # checked: skip it. This keeps the run well inside its 14-minute limit as the camera list grows.
    seen_file = HERE / ".seen.json"
    try:                                   # only the regular watch skips; a scan someone asked for checks everything
        before = set(json.loads(seen_file.read_text())) if MODE == "gemini" and not os.environ.get("CAMWATCH_NEAR") else set()
    except Exception:
        before = set()
    same = 0
    for n, (cam, b) in enumerate(frames, 1):
        progress("yolo", n, len(frames), len(flagged))
        h = hashlib.md5(b).hexdigest()
        if h in seen:                      # the same camera listed by two sources
            continue
        seen.add(h)
        if h in before:
            same += 1
            continue
        img = cv2.imdecode(np.frombuffer(b, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            continue
        dets = [d for d in model(img) if d[3] * d[4] <= MAX_BOX]
        if not dets and len(scored) < 4000:
            scored.append((model.top, cam, b))
        if dets:
            flagged.append((max(d[0] for d in dets), cam, b, dets))
    try:
        if MODE == "gemini" and not os.environ.get("CAMWATCH_NEAR"):
            seen_file.write_text(json.dumps(sorted(seen)))
    except Exception:
        pass
    flagged.sort(key=lambda x: -x[0])
    print(f"{same} pictures unchanged since last run (skipped)")
    print(f"YOLO flagged {len(flagged)} pictures at >= {CONF:.2f} ({time.time() - t0:.0f}s)")

    if MODE == "yolo":                     # YOLO only: no Gemini; saved as 'yolo' (unchecked), never as 'police'
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        rows, top = [], flagged[:200]
        for i, (s, cam, b, dets) in enumerate(top, 1):
            progress("save", i, len(top), len(top))
            rows.append({"url": cam[3] + "#yolo", "lat": cam[0], "lon": cam[1], "name": str(cam[2])[:80], "verdict": "yolo", "conf": int(round(s * 100)),
                         "note": f"YOLO only, not double-checked: possible police car ({int(round(s * 100))}% sure)", "at": now,
                         **pics(b, dets, cam[3])})
        for r in rows:
            print(f"  {r['conf']}%  {r['name']}")
        res = save(rows)
        # total = how many camera pictures were checked (the app shows "found : scanned", e.g. 1:2)
        progress("done", len(rows), len(frames), len(rows), end=True, failed=res.startswith("Supabase HTTP"))
        print(f"YOLO-only scan: {len(rows)} matches. {res}. Took {time.time() - t0:.0f}s.")
        return

    if MODE == "yolofb":                   # the app while Gemini is out of checks: YOLO alone, strong matches become unconfirmed alerts
        rows = yolo_fallback(flagged)
        for r in rows:
            print(f"  {r['conf']}%  {r['name']}")
        print(f"YOLO fallback: {len(rows)} unconfirmed matches. {save(rows)}. Took {time.time() - t0:.0f}s.")
        return

    if not key and not ALT:
        for s, cam, _, _ in flagged:
            print(f"  {s:.2f}  {cam[2]}")
        sys.exit("GEMINI_API_KEY isn't set: nothing was checked or saved.")

    rows, cops, answered, gem_out, pairs, budget = [], 0, 0, False, [], labels_left()
    for s, cam, b, dets in flagged[:MAX_GEMINI]:
        ans, err = gemini(b, key)
        if err and "busy" in err:          # free tier: a few requests a minute. Wait for the minute to roll over, try once more
            print(f"  {s:.2f}  {cam[2]}: Gemini busy, waiting 40 s...")
            time.sleep(40)
            ans, err = gemini(b, key)
        if err:
            print(f"  {s:.2f}  {cam[2]}: {err}")
            if "busy" in err:
                gem_out = True
                break                      # still busy: today's quota is probably used up, try again next run
            continue
        cops += ans["verdict"] == "police"
        answered += 1
        if ans["verdict"] in ("police", "none") and ans["confidence"] >= 60:     # a clear answer: teach + calibrate YOLO with it
            pairs.append((s, ans["verdict"] == "police"))
            save_training(b, dets, ans["verdict"] == "police", budget, "gemini", ans.get("boxes"))
        print(f"  {s:.2f}  {cam[2]}: {ans['verdict']} {ans['confidence']}%  {ans['note']}")
        hit = ans["verdict"] in ("police", "emergency")
        rows.append({"url": cam[3], "lat": cam[0], "lon": cam[1], "name": str(cam[2])[:80], "verdict": ans["verdict"],
                     "conf": ans["confidence"], "note": ans["note"], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                     **pics(b, dets, cam[3], hit)})
        time.sleep(7)                      # stay under the free tier's per-minute limit
    # ---- teaching: YOLO's near-misses (best police score just under the bar) and one random picture, labeled by Gemini.
    # This is how real-world training data piles up even when YOLO flags nothing (before, almost no labels were ever saved).
    taught = teach_pol = 0
    teach_left = teach_budget()
    if (key or ALT) and not gem_out and TEACH > 0 and teach_left > 0:
        done = {f[1][3] for f in flagged}
        tf = HERE / ".taught.json"                 # a camera taught in the last 6 h is skipped (the same dark highway again teaches nothing new)
        try:
            taught_at = {k: v for k, v in json.loads(tf.read_text()).items() if time.time() - v < 6 * 3600}
        except Exception:
            taught_at = {}
        done |= set(taught_at)
        near = sorted((x for x in scored if x[1][3] not in done and x[0] >= 0.03), key=lambda x: -x[0])[:max(0, TEACH - 1)]
        rest = [x for x in scored if x[1][3] not in done and x not in near]
        pick = near + ([rest[int(time.time()) % len(rest)]] if rest else [])
        errs = 0
        for sc, cam, b in pick[:min(TEACH, teach_left)]:
            ans, err = gemini(b, key)
            if err:
                print(f"  teach {cam[2]}: {err}")
                errs += 1
                if errs >= 2 or "no Gemini model" in err:
                    break
                continue
            taught += 1
            taught_at[cam[3]] = time.time()
            if ans["verdict"] in ("police", "none") and ans["confidence"] >= 60:
                pol = ans["verdict"] == "police"
                save_training(b, [], pol, budget, "teach", ans.get("boxes"))
                pairs.append((sc, pol))
                if pol:                    # a real cop YOLO missed: it goes on the map like any other confirmed one
                    teach_pol += 1
                    rows.append({"url": cam[3], "lat": cam[0], "lon": cam[1], "name": str(cam[2])[:80], "verdict": "police",
                                 "conf": ans["confidence"], "note": ans["note"], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                 **pics(b, ans.get("boxes") or [], cam[3], True)})
            print(f"  teach {sc:.2f}  {cam[2]}: {ans['verdict']} {ans['confidence']}%  {ans['note']}")
            time.sleep(5)
        try:
            tf.write_text(json.dumps(taught_at))
        except Exception:
            pass
    if gem_out or (not answered and flagged):   # Gemini ran out of free checks: don't go blind. The strong YOLO matches it didn't get to
        done_urls = {r["url"] for r in rows}     # still alert, clearly marked as unconfirmed (the app shows an "may be wrong" warning)
        fb = yolo_fallback([f for f in flagged if f[1][3] not in done_urls], cal=update_cal(pairs) or load_cal())
        pairs = []
        rows += fb
        print(f"Gemini out of checks: {len(fb)} strong YOLO matches saved as unconfirmed police.")
    if pairs:
        update_cal(pairs)
    keep_labeled()
    cleanup_snaps()
    res = save(rows)
    sb("POST", "camwatch_runs", [{"mode": MODE, "cams": len(cams), "frames": len(frames), "flagged": len(flagged), "checked": answered,
                                  "police": cops, "taught": taught, "teach_police": teach_pol,
                                  "labels": sum(LABELS_PER_DAY.values()) - sum(budget.values()), "gemini_out": bool(gem_out),
                                  "secs": int(time.time() - t0), "model": MODEL_TAG, "note": res[:120]}])
    print(f"Gemini confirmed {cops} police of {answered} checked, taught {taught} ({teach_pol} police). {res}. Took {time.time() - t0:.0f}s.")


def teach_budget():
    day = time.strftime("%Y-%m-%d", time.gmtime())
    r = sb("GET", f"yolo_labels?src=eq.teach&created_at=gte.{day}T00:00:00Z&select=id&limit=500")
    return max(0, TEACH_PER_DAY - len(r or []))


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        progress("failed", end=True, failed=True)     # the app's progress bar shows the failure instead of hanging
        raise
