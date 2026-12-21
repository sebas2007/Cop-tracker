#!/usr/bin/env python3
"""One update run on GitHub Actions (see .github/workflows/data.yml).

Reads the currently published files from $PUB, rebuilds what's due, writes them back to $PUB:
  hotspots.json  every run (every 6 hours) from official crash data
  cams.json      when it's more than ~20 hours old (or FORCE_CAMS=1)
  live.json      status for the app: when this ran, how often it runs, what happened
A city or camera server being down never breaks the run: the last good file is kept.
"""
import json
import os
import pathlib
import shutil
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import cams      # noqa: E402
import trafficcams  # noqa: E402
import crashes   # noqa: E402
import fetch     # noqa: E402

PUB = pathlib.Path(os.environ.get("PUB", "pub")).resolve()
EVERY_MIN = 360


def age_hours(path):
    try:
        return (time.time() * 1000 - json.loads(path.read_text())["t"]) / 3.6e6
    except Exception:
        return 1e9


def validate_feed(path, field, previous):
    doc = json.loads(path.read_text())
    stamp = "updated" if field == "cells" else "t"
    if not doc.get(field) or not isinstance(doc.get(stamp), (float, int)):
        raise ValueError("Missing source data")
    if not 0 < doc[stamp] <= time.time()*1000 + 300000:
        raise ValueError("Invalid source time")
    if previous.exists():
        old = json.loads(previous.read_text())
        if doc[stamp] < old.get(stamp, 0) or len(doc[field]) < .75*len(old.get(field, [])):
            raise ValueError("Feed moved backwards or lost over 25% of coverage")
    return doc


def publish_file(src, dest, field):
    validate_feed(src, field, dest)
    import tempfile
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        candidate = pathlib.Path(tmp) / dest.name
        shutil.copy2(src, candidate)
        candidate.replace(dest)


def publish_tiles(src, dest):
    import tempfile
    index = validate_feed(src / "index.json", "tiles", dest / "index.json")
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        candidate = pathlib.Path(tmp) / "tc"
        backup = pathlib.Path(tmp) / "previous"
        shutil.copytree(src, candidate)
        for name, count in index["tiles"].items():
            rows = json.loads((candidate / (name + ".json")).read_text())
            if not isinstance(rows, list) or len(rows) != count:
                raise ValueError("Incomplete traffic camera tile")
        if dest.exists():
            dest.rename(backup)
        try:
            candidate.rename(dest)
        except Exception:
            if backup.exists():
                backup.rename(dest)
            raise


def main():
    PUB.mkdir(exist_ok=True)
    fetch.DATA.mkdir(exist_ok=True)
    notes, ok = [], True

    if (PUB / "hotspots.json").exists():               # last good spots: kept for any city whose server fails this run
        shutil.copy2(PUB / "hotspots.json", fetch.HOT)
    if (PUB / "pred_eval.json").exists():              # the accuracy history continues from the last run
        shutil.copy2(PUB / "pred_eval.json", fetch.DATA / "pred_eval.json")
    marks = PUB / "nys_markers.json"                  # NY highway marker locations: kept with the data, refreshed monthly
    if marks.exists():
        shutil.copy2(marks, fetch.DATA / "nys_markers.json")
    try:
        notes.append(crashes.run())
        publish_file(fetch.HOT, PUB / "hotspots.json", "cells")
        if (fetch.DATA / "pred_eval.json").exists():
            shutil.copy2(fetch.DATA / "pred_eval.json", PUB / "pred_eval.json")
        if (fetch.DATA / "nys_markers.json").exists():
            shutil.copy2(fetch.DATA / "nys_markers.json", marks)
    except Exception as e:
        ok = False
        notes.append("crash data refresh failed · retained prior snapshot")
        print("::warning::crash data refresh failed", type(e).__name__)

    cams_file = PUB / "cams.json"
    if os.environ.get("FORCE_CAMS") or age_hours(cams_file) > 20:
        try:
            notes.append(cams.build())
            src = fetch.DATA / "cams.json"
            publish_file(src, cams_file, "tiles")
        except Exception as e:
            ok = False
            notes.append("cameras refresh failed · retained prior snapshot")
            print("::warning::cameras refresh failed", type(e).__name__)

    tc_index = PUB / "tc" / "index.json"
    if os.environ.get("FORCE_CAMS") or age_hours(tc_index) > 20:     # traffic camera feeds: once a day
        try:
            notes.append(trafficcams.build())
            publish_tiles(trafficcams.OUT, PUB / "tc")
        except Exception as e:
            ok = False
            notes.append("traffic cameras refresh failed · retained prior snapshot")
            print("::warning::traffic cameras refresh failed", type(e).__name__)

    for old in ("history.json",):                      # leftovers from the Waze logger
        (PUB / old).unlink(missing_ok=True)

    stamps = {}
    for key, file, field in [("hotspots","hotspots.json","updated"),("cameras","cams.json","t"),("traffic","tc/index.json","t")]:
        path = PUB / file
        if path.exists():
            stamps[key] = json.loads(path.read_text()).get(field)
    status = " · ".join(notes)
    (PUB / "live.json").write_text(json.dumps({
        "updated": int(time.time() * 1000), "every": EVERY_MIN, "source": "github-actions",
        "police": [], "hazards": [], "jams": [], "sources": stamps, "ok": ok, "status": status[:300]}, separators=(",", ":")))
    print(status)


if __name__ == "__main__":
    main()
