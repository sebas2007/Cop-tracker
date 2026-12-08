#!/usr/bin/env python3
"""Pull Waze police reports + traffic jams for Long Island and update data/.

data/live.json     -> what's on the road right now (overwritten every run)
data/history.json  -> every police report ever seen (kept KEEP_DAYS days),
                      used by the map's prediction / hotspot layer
"""
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
LIVE = DATA / "live.json"
HIST = DATA / "history.json"

KEEP_DAYS = 120
URL = "https://www.waze.com/live-map/api/georss"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/130.0 Safari/537.36",
    "Referer": "https://www.waze.com/live-map/",
    "Accept": "application/json",
}

# Long Island, split west -> east. Waze caps results per request, so smaller
# boxes = fewer missed reports. Tops are trimmed so Connecticut / Westchester
# across the Sound aren't included.
BOTTOM = 40.54
TILES = [  # (left, right, top)
    (-73.72, -73.40, 40.94),   # Nassau / western Suffolk
    (-73.40, -73.00, 41.00),   # Huntington -> Brookhaven west
    (-73.00, -72.50, 41.00),   # Brookhaven -> Riverhead
    (-72.50, -71.85, 41.20),   # East End + forks
]


def fetch_tile(left, right, top):
    q = urllib.parse.urlencode({
        "top": top, "bottom": BOTTOM, "left": left, "right": right,
        "env": "na", "types": "alerts,traffic",
    })
    req = urllib.request.Request(f"{URL}?{q}", headers=HEADERS)
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.load(r)


def load(path, default):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def save(path, obj):
    path.write_text(json.dumps(obj, separators=(",", ":")))


def main():
    now = int(time.time() * 1000)
    police, jams, ok = {}, {}, 0

    for left, right, top in TILES:
        try:
            data = fetch_tile(left, right, top)
            ok += 1
        except Exception as e:  # network / blocked / bad JSON
            print(f"tile {left},{right} failed: {e}", file=sys.stderr)
            continue

        for a in data.get("alerts") or []:
            if a.get("type") != "POLICE":
                continue
            loc = a.get("location") or {}
            if "x" not in loc or "y" not in loc:
                continue
            uid = a.get("uuid") or f"{loc['y']:.5f},{loc['x']:.5f}"
            police[uid] = {
                "id": uid,
                "lat": round(loc["y"], 5),
                "lon": round(loc["x"], 5),
                "sub": a.get("subtype") or "",
                "street": a.get("street") or "",
                "city": a.get("city") or "",
                "pub": a.get("pubMillis") or now,
                "thumbs": a.get("nThumbsUp") or 0,
                "rel": a.get("reliability") or 0,
            }

        for j in data.get("jams") or []:
            line = [[round(p["y"], 5), round(p["x"], 5)]
                    for p in (j.get("line") or []) if "x" in p and "y" in p]
            if len(line) < 2:
                continue
            uid = str(j.get("uuid") or j.get("id") or len(jams))
            jams[uid] = {
                "id": uid,
                "street": j.get("street") or "",
                "city": j.get("city") or "",
                "level": j.get("level") or 0,
                "mph": round((j.get("speedKMH") or 0) * 0.621371),
                "delay": j.get("delay") or 0,   # seconds, -1 = closed
                "length": j.get("length") or 0,  # meters
                "line": line,
            }

    if ok == 0:
        # Keep the last good data; the map will show the feed as stale.
        print("All tiles failed - leaving data untouched.", file=sys.stderr)
        return

    DATA.mkdir(exist_ok=True)
    save(LIVE, {
        "updated": now,
        "police": sorted(police.values(), key=lambda p: -p["pub"]),
        "jams": list(jams.values()),
    })

    hist = load(HIST, {"reports": []})
    by_id = {r["id"]: r for r in hist.get("reports", [])}
    for p in police.values():
        r = by_id.get(p["id"])
        if r:
            r["seen"] = now
            r["thumbs"] = max(r.get("thumbs", 0), p["thumbs"])
            r["rel"] = max(r.get("rel", 0), p["rel"])
        else:
            by_id[p["id"]] = {
                "id": p["id"], "lat": p["lat"], "lon": p["lon"],
                "sub": p["sub"], "street": p["street"], "city": p["city"],
                "first": p["pub"], "seen": now,
                "thumbs": p["thumbs"], "rel": p["rel"],
            }
    cutoff = now - KEEP_DAYS * 86_400_000
    reports = sorted((r for r in by_id.values() if r["seen"] >= cutoff),
                     key=lambda r: r["first"])
    save(HIST, {"updated": now, "reports": reports})

    print(f"ok tiles={ok}/{len(TILES)} police={len(police)} "
          f"jams={len(jams)} history={len(reports)}")


if __name__ == "__main__":
    main()
