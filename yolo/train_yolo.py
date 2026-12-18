#!/usr/bin/env python3
"""Train LI Heat's police-car detector (YOLOv8n) from free Roboflow Universe datasets.

Runs on GitHub's servers (.github/workflows/train-yolo.yml) or on any computer:
    pip install ultralytics roboflow
    ROBOFLOW_KEY=xxxx python yolo/train_yolo.py

What it does
  1. downloads the datasets listed in DATASETS (YOLOv8 format) with your free Roboflow key
  2. merges them into two classes:  0 police   1 car   (ambulances, fire trucks, people… are dropped)
  3. trains YOLOv8n (small and fast: ~6 MB, runs on a phone)
  4. exports  out/police.onnx  (for the app / a browser)  +  out/police.pt  +  out/report.json

Datasets are CC BY 4.0 unless noted on their page: credit them if you publish the model.
Add your own camera pictures later by putting them in  extra/images  +  extra/labels  (same two classes).

Your answers in the app ("✓ It's a cop" / "✕ Not a cop" on a YOLO tag, setup25.sql) are added automatically when
SUPABASE_URL + SUPABASE_SERVICE_KEY are set: a quarter of them are held back to test the new model against the current one
(yolo/police.onnx). report.json says whether the new one is better ("better": true/false).
"""
import json
import os
import random
import re
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WORK = ROOT / "work"
OUT = ROOT / "out"

# (workspace, project) on universe.roboflow.com: the newest version of each is used
DATASETS = [
    ("shikha-eavtx", "emergency_vehicle"),          # Ambulance, Fire-Truck, Police-car, normal-car
    ("bradys-workspce", "police-car-ids"),          # Normal-Cars, Police-Cars
    ("police-car", "police-car-scjrq"),             # police car
    ("project-sawkw", "emergency-vehicle-detection-el8ej"),
]

POLICE = re.compile(r"police|cop|patrol|sheriff|trooper", re.I)
CAR = re.compile(r"^(car|cars|normal[-_ ]?cars?|non[-_ ]?emergency.*|vehicle|vehicles|suv|sedan|truck|van|pickup)$", re.I)


def classify(name):
    if POLICE.search(name):
        return 0
    if CAR.match(name.strip()):
        return 1
    return None                                   # ambulance, fire truck, person, … → dropped


def download(key):
    from roboflow import Roboflow
    try:
        rf = Roboflow(api_key=key)
    except Exception as e:
        msg = str(e)
        bad = "does not exist" in msg or "revoked" in msg or "401" in msg
        status("failed", reason=("Roboflow says this key doesn't exist. Use the PRIVATE API key (Roboflow → Settings → API Keys), "
                                 "paste it with no spaces or quotes into the ROBOFLOW_KEY secret") if bad else "Roboflow sign-in failed: " + msg[:150])
        sys.exit("Roboflow rejected the key" if bad else msg[:200])
    got = []
    for ws, proj in DATASETS:
        try:
            p = rf.workspace(ws).project(proj)
            vers = sorted(int(str(v.version).split("/")[-1]) for v in p.versions())
            ds = p.version(vers[-1]).download("yolov8", location=str(WORK / "src" / f"{ws}__{proj}"), overwrite=True)
            got.append(Path(ds.location))
            print(f"✓ {ws}/{proj} v{vers[-1]}")
        except Exception as e:
            print(f"✗ {ws}/{proj}: {str(e)[:120]}")
    return got


def names_of(folder):
    import yaml
    y = yaml.safe_load((folder / "data.yaml").read_text())
    n = y.get("names")
    return list(n.values()) if isinstance(n, dict) else list(n)


def merge(folders, extra=None, val_frac=0.12, seed=7):
    dst = WORK / "merged"
    if dst.exists():
        shutil.rmtree(dst)
    for s in ("train", "val"):
        (dst / s / "images").mkdir(parents=True)
        (dst / s / "labels").mkdir(parents=True)
    rnd = random.Random(seed)
    stats = {"images": 0, "police_boxes": 0, "car_boxes": 0, "skipped_images": 0, "sources": {}}
    for i, f in enumerate([*folders, *([extra] if extra else [])]):
        try:
            names = names_of(f) if (f / "data.yaml").exists() else ["police", "car"]
        except Exception as e:
            print("no data.yaml in", f, e)
            continue
        cmap = {k: classify(n) for k, n in enumerate(names)}
        n_src = 0
        for img in f.rglob("*"):
            if img.suffix.lower() not in (".jpg", ".jpeg", ".png", ".webp", ".bmp") or "images" not in img.parts:
                continue
            lab = Path(str(img).replace(f"{os.sep}images{os.sep}", f"{os.sep}labels{os.sep}")).with_suffix(".txt")
            lines = []
            if lab.exists():
                for ln in lab.read_text().splitlines():
                    p = ln.split()
                    if len(p) < 5:
                        continue
                    c = cmap.get(int(float(p[0])))
                    if c is None:
                        continue
                    if len(p) > 5:                        # polygon label → box
                        xs, ys = list(map(float, p[1::2])), list(map(float, p[2::2]))
                        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
                        p = [p[0], (x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0]
                    lines.append(f"{c} {float(p[1]):.6f} {float(p[2]):.6f} {float(p[3]):.6f} {float(p[4]):.6f}")
                    stats["police_boxes" if c == 0 else "car_boxes"] += 1
            if not lines and "val" not in img.parts and rnd.random() > .15:   # keep a few empty pictures as "nothing here"
                stats["skipped_images"] += 1
                continue
            split = "val" if rnd.random() < val_frac else "train"
            stem = f"s{i}_{n_src}"
            shutil.copy(img, dst / split / "images" / (stem + img.suffix.lower()))
            (dst / split / "labels" / (stem + ".txt")).write_text("\n".join(lines))
            n_src += 1
        stats["sources"][f.name] = n_src
        stats["images"] += n_src
    (dst / "data.yaml").write_text(f"path: {dst}\ntrain: train/images\nval: val/images\nnames:\n  0: police\n  1: car\n")
    print("merged:", json.dumps(stats))
    return dst / "data.yaml", stats


# ---------------------------------------------------------------- your answers from the app (Supabase yolo_labels)
def fetch_labels():
    """→ (train_folder or None, test list). police → its YOLO boxes as class 0; not a cop → the same boxes as class 1 (car),
    so the model learns exactly the look-alikes it got wrong."""
    import hashlib, urllib.request
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (base and key):
        return None, []
    hd = {"apikey": key, "Authorization": f"Bearer {key}"}
    try:
        req = urllib.request.Request(f"{base}/rest/v1/yolo_labels?raw=not.is.null&boxes=not.is.null&select=url,label,raw,boxes&order=id&limit=5000", headers=hd)
        rows = json.loads(urllib.request.urlopen(req, timeout=30).read())
    except Exception as e:
        print("no app labels:", str(e)[:100])
        return None, []
    seen, train_rows, test = {}, [], []
    for r in rows:                                    # several people may answer the same picture: newest answer wins
        seen[r["raw"]] = r
    dst = WORK / "applabels"
    if dst.exists():
        shutil.rmtree(dst)
    (dst / "images").mkdir(parents=True)
    (dst / "labels").mkdir(parents=True)
    for r in seen.values():
        try:
            b = urllib.request.urlopen(urllib.request.Request(r["raw"], headers=hd), timeout=30).read()
        except Exception:
            continue                                  # picture already deleted
        h = hashlib.md5(r["raw"].encode()).hexdigest()
        cls = 0 if r["label"] == "police" else 1
        boxes = [x for x in (r["boxes"] or []) if len(x) == 5]
        if int(h[:2], 16) < 64:                       # ~25% held back for the before/after test
            test.append({"img": b, "police": cls == 0, "boxes": boxes})
            continue
        lines = "\n".join(f"{cls} {cx:.6f} {cy:.6f} {w:.6f} {hh:.6f}" for _, cx, cy, w, hh in boxes)
        for k in range(3):                            # your own cameras count 3× (they look like what the app really sees)
            (dst / "images" / f"{h}_{k}.jpg").write_bytes(b)
            (dst / "labels" / f"{h}_{k}.txt").write_text(lines)
        train_rows.append(r)
    print(f"app labels: {len(train_rows)} for training, {len(test)} held back for the test")
    return (dst if train_rows else None), test


def score(onnx_path, test, conf=0.4):
    """How a model does on your held-back answers: cops it still finds, and look-alikes it still flags."""
    import cv2, numpy as np
    sys.path.insert(0, str(ROOT))
    os.environ.setdefault("CAMWATCH_CONF", str(conf))
    import camwatch
    camwatch.CONF = conf
    m = camwatch.Police(Path(onnx_path))
    caught = cops = flagged = notcops = 0
    for t in test:
        img = cv2.imdecode(np.frombuffer(t["img"], np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            continue
        hit = bool([d for d in m(img) if d[3] * d[4] <= camwatch.MAX_BOX])
        if t["police"]:
            cops += 1; caught += hit
        else:
            notcops += 1; flagged += hit
    return {"cops": cops, "cops_found": caught, "not_cops": notcops, "not_cops_flagged": flagged,
            "points": caught * 2 - flagged}            # missing a cop costs more than a false alarm


def status(state, **kw):
    """Where training stands, for the admin page (Supabase app_config 'train_status')."""
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    run = f"{os.environ.get('GITHUB_SERVER_URL', 'https://github.com')}/{os.environ.get('GITHUB_REPOSITORY', '')}/actions/runs/{os.environ.get('GITHUB_RUN_ID', '')}"
    v = {"state": state, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "run": run, **kw}
    print("status:", json.dumps(v)[:400])
    if not (base and key):
        return
    import urllib.request
    try:
        urllib.request.urlopen(urllib.request.Request(f"{base}/rest/v1/app_config", method="POST", data=json.dumps([{"k": "train_status", "v": v}]).encode(),
                                                      headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json",
                                                               "Prefer": "resolution=merge-duplicates,return=minimal"}), timeout=20).read()
        hist = urllib.request.urlopen(urllib.request.Request(f"{base}/rest/v1/app_config?k=eq.train_history&select=v",
                                                             headers={"apikey": key, "Authorization": f"Bearer {key}"}), timeout=20).read()
        h = (json.loads(hist) or [{}])[0].get("v") or []
        if state in ("done", "failed", "skipped"):
            h = ([v] + [x for x in h if x.get("run") != run])[:40]
            urllib.request.urlopen(urllib.request.Request(f"{base}/rest/v1/app_config", method="POST", data=json.dumps([{"k": "train_history", "v": h}]).encode(),
                                                          headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json",
                                                                   "Prefer": "resolution=merge-duplicates,return=minimal"}), timeout=20).read()
    except Exception as e:
        print("status not saved:", str(e)[:100])


def train(data_yaml, stats, epochs, imgsz, hours, base=os.environ.get("YOLO_BASE", "yolo11s.pt")):
    from ultralytics import YOLO
    OUT.mkdir(exist_ok=True)
    m = YOLO(base)
    t0 = time.time()
    r = m.train(data=str(data_yaml), epochs=epochs, imgsz=imgsz, batch=16, workers=2, patience=15, time=hours,
                project=str(WORK / "runs"), name="police", exist_ok=True, plots=False, verbose=False,
                fliplr=.5, hsv_v=.5, scale=.6, mosaic=1.0, degrees=0, close_mosaic=3)
    best = Path(r.save_dir) / "weights" / "best.pt"
    shutil.copy(best, OUT / "police.pt")
    final = YOLO(str(best))
    v = final.val(data=str(data_yaml), imgsz=imgsz, plots=False, verbose=False)
    onnx = final.export(format="onnx", imgsz=imgsz, opset=12, simplify=False, dynamic=False)
    shutil.copy(onnx, OUT / "police.onnx")
    per = {}
    try:
        for ci, name in final.names.items():
            p, rc, ap50, ap = v.box.class_result(ci)
            per[name] = {"precision": round(float(p), 3), "recall": round(float(rc), 3), "mAP50": round(float(ap50), 3)}
    except Exception:
        pass
    rep = {"trained_minutes": round((time.time() - t0) / 60, 1), "epochs_requested": epochs, "imgsz": imgsz,
           "mAP50": round(float(v.box.map50), 3), "mAP50_95": round(float(v.box.map), 3), "per_class": per, "data": stats,
           "how_to_read": "recall = share of real police cars it finds; precision = share of its 'police' flags that are right"}
    test = stats.pop("_test", [])
    if test:                                          # before/after on your held-back answers
        old, new = score(ROOT / "police.onnx", test), score(OUT / "police.onnx", test)
        rep["your_answers_test"] = {"current_model": old, "new_model": new}
        rep["better"] = new["points"] > old["points"] or (new["points"] == old["points"] and rep["mAP50"] > 0)
    else:
        rep["better"] = None                          # nothing of yours to compare on yet
    (OUT / "report.json").write_text(json.dumps(rep, indent=2))
    print(json.dumps(rep, indent=2))
    status("done", report={k: v for k, v in rep.items() if k != "how_to_read"})


if __name__ == "__main__":
    key = os.environ.get("ROBOFLOW_KEY", "").strip()
    epochs = int(os.environ.get("EPOCHS", "40"))
    imgsz = int(os.environ.get("IMGSZ", "512"))
    hours = float(os.environ.get("HOURS", "4.5"))
    status("running", epochs=epochs, imgsz=imgsz)
    prev = ROOT / "prev_police.pt"                    # last week's trained model (from the model branch), if there is one
    applabels, test = fetch_labels()
    n_app = len(list((applabels / "labels").glob("*.txt"))) // 3 if applabels else 0
    if os.environ.get("SMOKE_DATA"):                 # test run without Roboflow (any YOLO dataset folder)
        folders = [Path(os.environ["SMOKE_DATA"])]
    elif key:
        folders = download(key)
        if not folders:
            status("failed", reason="Roboflow downloads failed")
            sys.exit("no dataset downloaded")
        if prev.exists():                             # keep what last week's model learned instead of starting over
            os.environ["YOLO_BASE"] = str(prev)
            print("Building on last week's model")
    elif prev.exists() and n_app >= 40:
        # no Roboflow key: keep improving last week's model with the real camera pictures alone (a shorter fine-tune)
        folders = []
        os.environ["YOLO_BASE"] = str(prev)
        epochs = min(epochs, 25)
        print(f"No ROBOFLOW_KEY: fine-tuning last week's model on {n_app} real camera labels")
    else:
        status("skipped", reason="Add the ROBOFLOW_KEY secret (free) for the first full training", app_labels=n_app,
               needs="Repo → Settings → Secrets → Actions → ROBOFLOW_KEY")
        print("No ROBOFLOW_KEY and no earlier model to build on: nothing to train yet (not an error).")
        sys.exit(0)
    extra = ROOT / "extra" if (ROOT / "extra" / "images").exists() else None
    if applabels:
        folders = [*folders, applabels]
    data_yaml, stats = merge(folders, extra)
    stats["_test"] = test
    if stats["police_boxes"] < (1 if os.environ.get("SMOKE_DATA") or not key else 20):
        status("failed", reason=f"only {stats['police_boxes']} police boxes", data={k: v for k, v in stats.items() if k != "_test"})
        sys.exit(f"only {stats['police_boxes']} police boxes found: check the dataset list")
    try:
        train(data_yaml, stats, epochs, imgsz, hours, base=os.environ.get("YOLO_BASE", "yolo11s.pt"))
    except Exception as e:
        status("failed", reason=str(e)[:200])
        raise
