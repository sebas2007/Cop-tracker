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
        shutil.copy2(fetch.HOT, PUB / "hotspots.json")
        if (fetch.DATA / "pred_eval.json").exists():
            shutil.copy2(fetch.DATA / "pred_eval.json", PUB / "pred_eval.json")
        if (fetch.DATA / "nys_markers.json").exists():
            shutil.copy2(fetch.DATA / "nys_markers.json", marks)
    except Exception as e:
        ok = False
        notes.append(f"crash data skipped (kept the last hotspots): {e}")

    cams_file = PUB / "cams.json"
    if os.environ.get("FORCE_CAMS") or age_hours(cams_file) > 20:
        try:
            notes.append(cams.build())
            src = fetch.DATA / "cams.json"
            if src.exists():
                shutil.copy2(src, cams_file)
        except Exception as e:
            notes.append(f"cameras skipped (kept the last list): {e}")

    tc_index = PUB / "tc" / "index.json"
    if os.environ.get("FORCE_CAMS") or age_hours(tc_index) > 20:     # traffic camera feeds: once a day
        try:
            notes.append(trafficcams.build())
            if (PUB / "tc").exists():
                shutil.rmtree(PUB / "tc")
            shutil.copytree(trafficcams.OUT, PUB / "tc")
        except Exception as e:
            notes.append(f"traffic cameras skipped (kept the last list): {e}")

    for old in ("history.json",):                      # leftovers from the Waze logger
        (PUB / old).unlink(missing_ok=True)

    status = " · ".join(notes)
    (PUB / "live.json").write_text(json.dumps({
        "updated": int(time.time() * 1000), "every": EVERY_MIN, "source": "github-actions",
        "police": [], "hazards": [], "jams": [], "ok": ok, "status": status[:300]}, separators=(",", ":")))
    print(status)


if __name__ == "__main__":
    main()
