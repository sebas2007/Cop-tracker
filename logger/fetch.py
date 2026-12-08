#!/usr/bin/env python3
"""Pull Waze police reports + traffic jams for Long Island and NYC.

Writes (next to this file, in data/):
  live.json     what's on the road right now (overwritten every run)
  history.json  every police report seen in the last KEEP_DAYS days,
                used by the map's Predict tab
"""
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
DATA = HERE / "data"
LIVE = DATA / "live.json"
HIST = DATA / "history.json"

KEEP_DAYS = 90
URL = "https://www.waze.com/live-map/api/georss"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    "Referer": "https://www.waze.com/live-map/",
    "Accept": "application/json",
}

# (name, left, right, bottom, top). Waze caps results per request, so busy
# areas get smaller boxes. Overlaps are fine (reports are de-duplicated).
TILES = [
    # --- NYC ---
    ("Staten Island", -74.26, -74.05, 40.49, 40.65),
    ("Brooklyn",      -74.05, -73.85, 40.56, 40.74),
    ("SE Queens/JFK", -73.85, -73.70, 40.54, 40.80),
    ("Manhattan",     -74.03, -73.90, 40.68, 40.88),
    ("Bronx/N Queens", -73.94, -73.76, 40.74, 40.92),
    # --- Long Island (tops trimmed to skip Connecticut / Westchester) ---
    ("Nassau",        -73.72, -73.40, 40.54, 40.94),
    ("W Suffolk",     -73.40, -73.00, 40.54, 41.00),
    ("Mid Suffolk",   -73.00, -72.50, 40.54, 41.00),
    ("East End",      -72.50, -71.85, 40.54, 41.20),
]


def in_area(lat, lon):
    """Drop New Jersey points that sneak into the NYC boxes."""
    if lon < -74.03 and lat > 40.645:      # Bayonne / Jersey City / Hoboken
        return False
    if lon < -74.21 and lat < 40.56:       # Perth Amboy / Woodbridge
        return False
    return True


def fetch_tile(left, right, bottom, top):
    q = urllib.parse.urlencode({"top": top, "bottom": bottom, "left": left, "right": right,
                                "env": "na", "types": "alerts,traffic"})
    req = urllib.request.Request(f"{URL}?{q}", headers=HEADERS)
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.load(r)


def load(path, default):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def save(path, obj):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, separators=(",", ":")))
    tmp.replace(path)


def run():
    """Fetch once. Returns a short status line, or raises if every tile failed."""
    now = int(time.time() * 1000)
    police, jams, ok, errors = {}, {}, 0, []

    for name, left, right, bottom, top in TILES:
        try:
            data = fetch_tile(left, right, bottom, top)
            ok += 1
        except Exception as e:
            errors.append(f"{name}: {e}")
            continue
        time.sleep(1)  # be polite

        for a in data.get("alerts") or []:
            if a.get("type") != "POLICE":
                continue
            loc = a.get("location") or {}
            if "x" not in loc or "y" not in loc or not in_area(loc["y"], loc["x"]):
                continue
            uid = (a.get("uuid") or f"{loc['y']:.4f},{loc['x']:.4f}")[:12]
            police[uid] = {
                "id": uid, "lat": round(loc["y"], 5), "lon": round(loc["x"], 5),
                "sub": a.get("subtype") or "", "street": a.get("street") or "",
                "city": a.get("city") or "", "pub": a.get("pubMillis") or now,
                "thumbs": a.get("nThumbsUp") or 0,
            }

        for j in data.get("jams") or []:
            line = [[round(p["y"], 5), round(p["x"], 5)] for p in (j.get("line") or []) if "x" in p and "y" in p]
            if len(line) < 2 or not in_area(*line[0]):
                continue
            uid = str(j.get("uuid") or j.get("id") or len(jams))
            jams[uid] = {
                "id": uid, "street": j.get("street") or "", "city": j.get("city") or "",
                "level": j.get("level") or 0, "mph": round((j.get("speedKMH") or 0) * 0.621371),
                "delay": j.get("delay") or 0, "length": j.get("length") or 0, "line": line,
            }

    if ok == 0:
        raise RuntimeError("All tiles failed:\n  " + "\n  ".join(errors))

    DATA.mkdir(exist_ok=True)
    save(LIVE, {"updated": now, "police": sorted(police.values(), key=lambda p: -p["pub"]),
                "jams": list(jams.values())})

    # history: compact rows to keep the file small
    F = ["id", "lat", "lon", "first", "seen", "thumbs", "street", "city", "sub"]
    hist = load(HIST, {"rows": []})
    by_id = {r[0]: r for r in hist.get("rows", [])}
    for p in police.values():
        r = by_id.get(p["id"])
        sub = "H" if "HIDING" in p["sub"] else "V" if "VISIBLE" in p["sub"] else ""
        if r:
            r[4] = now
            r[5] = max(r[5], p["thumbs"])
        else:
            by_id[p["id"]] = [p["id"], p["lat"], p["lon"], p["pub"], now, p["thumbs"], p["street"], p["city"], sub]
    cutoff = now - KEEP_DAYS * 86_400_000
    rows = sorted((r for r in by_id.values() if r[4] >= cutoff), key=lambda r: r[3])
    save(HIST, {"updated": now, "fields": F, "rows": rows})

    msg = f"tiles {ok}/{len(TILES)} · police {len(police)} · jams {len(jams)} · history {len(rows)}"
    if errors:
        msg += f" · {len(errors)} tile(s) failed"
    return msg


if __name__ == "__main__":
    try:
        print(run())
    except RuntimeError as e:
        print(e, file=sys.stderr)
        sys.exit(1)
