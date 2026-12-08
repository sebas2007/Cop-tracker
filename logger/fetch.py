#!/usr/bin/env python3
"""Pull Waze police reports, hazards and traffic jams for Long Island + NYC.

Writes (next to this file, in data/):
  live.json      what's on the road right now (overwritten every run)
  history.json   every police sighting in the last KEEP_DAYS days (the raw log)
  hotspots.json  compact summary of history for the map's Predict tab:
                 ~20x smaller than history, so the app loads fast on a phone
"""
import datetime as dt
import json
import math
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
DATA = HERE / "data"
LIVE = DATA / "live.json"
HIST = DATA / "history.json"
HOT = DATA / "hotspots.json"

KEEP_DAYS = 90
SAME_COP_M = 150          # reports this close together...
SAME_COP_MIN = 45         # ...within this many minutes are the same cop (counted once)
CELL = 0.004              # hotspot grid, about 400 m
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
    # --- Indianapolis (school) ---
    ("Indianapolis",  -86.33, -85.93, 39.63, 39.93),
]
HAZARD_TYPES = {"ACCIDENT", "HAZARD", "ROAD_CLOSED"}


def in_area(lat, lon):
    """Drop New Jersey points that sneak into the NYC boxes."""
    if lon < -75:                          # far from NYC (e.g. Indianapolis): keep everything
        return True
    if lon < -74.03 and lat > 40.645:      # Bayonne / Jersey City / Hoboken
        return False
    if lon < -74.21 and lat < 40.56:       # Perth Amboy / Woodbridge
        return False
    return True


def meters(a, b):
    k = math.cos(math.radians(a[0]))
    return math.hypot((a[0] - b[0]) * 110540, (a[1] - b[1]) * 111320 * k)


def ny_time(ms):
    """New York local time without needing tz files (US DST rules)."""
    u = dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc)
    y = u.year
    mar = dt.datetime(y, 3, 8, 7, tzinfo=dt.timezone.utc)
    mar += dt.timedelta(days=(6 - mar.weekday()) % 7)          # 2nd Sunday in March, 2am EST
    nov = dt.datetime(y, 11, 1, 6, tzinfo=dt.timezone.utc)
    nov += dt.timedelta(days=(6 - nov.weekday()) % 7)          # 1st Sunday in Nov, 2am EDT
    return u + dt.timedelta(hours=-4 if mar <= u < nov else -5)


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


def merge_nearby(police):
    """Several Waze users often report the same cop. Keep one, sum the confirmations."""
    out = []
    for p in sorted(police, key=lambda p: (-p["thumbs"], -p["pub"])):
        for q in out:
            if meters((p["lat"], p["lon"]), (q["lat"], q["lon"])) < SAME_COP_M:
                q["reports"] += 1
                q["thumbs"] += p["thumbs"]
                q["pub"] = max(q["pub"], p["pub"])
                break
        else:
            out.append({**p, "reports": 1})
    return sorted(out, key=lambda p: -p["pub"])


def weight(first, seen, thumbs):
    mins = max(5, min(120, (seen - first) / 60000))
    return 0.5 + mins / 60 + thumbs * 0.3


def build_hotspots(rows, now):
    """Grid the history into ~400 m cells with counts per NY hour (weekday/weekend)."""
    cells = {}
    for r in rows:
        _id, lat, lon, first, seen, thumbs, street, city = r[:8]
        k = (round(lat / CELL), round(lon / CELL))
        c = cells.get(k)
        if not c:
            c = cells[k] = {"lat": 0.0, "lon": 0.0, "n": 0, "w": 0.0, "wk": [0] * 24, "we": [0] * 24, "names": {}}
        t = ny_time(first)
        (c["we"] if t.weekday() >= 5 else c["wk"])[t.hour] += 1
        c["n"] += 1
        c["lat"] += lat
        c["lon"] += lon
        c["w"] += weight(first, seen, thumbs)
        nm = f"{street}|{city}"
        c["names"][nm] = c["names"].get(nm, 0) + 1
    out = []
    for c in cells.values():
        street, city = max(c["names"].items(), key=lambda kv: kv[1])[0].split("|", 1)
        out.append([round(c["lat"] / c["n"], 5), round(c["lon"] / c["n"], 5), street, city,
                    c["wk"], c["we"], round(c["w"] / c["n"], 2)])
    out.sort(key=lambda c: -(sum(c[4]) + sum(c[5])))
    first = min((r[3] for r in rows), default=now)
    return {"updated": now, "total": len(rows), "since": first, "cell": CELL,
            "fields": ["lat", "lon", "street", "city", "weekday_by_hour", "weekend_by_hour", "avg_weight"],
            "cells": out}


def run(write_hotspots=True):
    """Fetch once. Returns a short status line, or raises if every tile failed."""
    now = int(time.time() * 1000)
    police, hazards, jams, ok, errors = {}, {}, {}, 0, []

    for name, left, right, bottom, top in TILES:
        data = None
        for attempt in range(2):                       # one quick retry per tile
            try:
                data = fetch_tile(left, right, bottom, top)
                break
            except urllib.error.HTTPError as e:
                err = f"{name}: HTTP {e.code}"
                if e.code in (403, 429):
                    break                              # blocked / rate limited: don't hammer
            except Exception as e:
                err = f"{name}: {e.__class__.__name__}"
            time.sleep(2)
        if data is None:
            errors.append(err)
            continue
        ok += 1
        time.sleep(1)  # be polite

        for a in data.get("alerts") or []:
            typ = a.get("type")
            if typ != "POLICE" and typ not in HAZARD_TYPES:
                continue
            loc = a.get("location") or {}
            if "x" not in loc or "y" not in loc or not in_area(loc["y"], loc["x"]):
                continue
            uid = (a.get("uuid") or f"{loc['y']:.4f},{loc['x']:.4f}")[:12]
            item = {
                "id": uid, "lat": round(loc["y"], 5), "lon": round(loc["x"], 5),
                "sub": a.get("subtype") or "", "street": a.get("street") or "",
                "city": a.get("city") or "", "pub": a.get("pubMillis") or now,
                "thumbs": a.get("nThumbsUp") or 0, "rel": a.get("reliability") or 0,
            }
            if typ == "POLICE":
                police[uid] = item
            else:
                hazards[uid] = {**item, "type": typ}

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
        raise RuntimeError("All tiles failed: " + "; ".join(errors))

    DATA.mkdir(exist_ok=True)
    merged = merge_nearby(list(police.values()))
    save(LIVE, {"updated": now, "police": merged,
                "hazards": sorted(hazards.values(), key=lambda h: -h["pub"]),
                "jams": list(jams.values()),
                "tiles": f"{ok}/{len(TILES)}"})

    # history: one row per real-world sighting (nearby duplicates fold into one)
    F = ["id", "lat", "lon", "first", "seen", "thumbs", "street", "city", "sub"]
    hist = load(HIST, {"rows": []})
    rows = hist.get("rows", [])
    by_id = {r[0]: r for r in rows}
    recent = [r for r in rows if now - r[4] < SAME_COP_MIN * 60000]
    added = 0
    for p in police.values():
        r = by_id.get(p["id"])
        if not r:   # same cop reported again by someone else?
            r = next((x for x in recent if meters((x[1], x[2]), (p["lat"], p["lon"])) < SAME_COP_M), None)
            if r:
                by_id[p["id"]] = r
        sub = "H" if "HIDING" in p["sub"] else "V" if "VISIBLE" in p["sub"] else ""
        if r:
            r[4] = now
            r[5] = max(r[5], p["thumbs"])
        else:
            r = [p["id"], p["lat"], p["lon"], p["pub"], now, p["thumbs"], p["street"], p["city"], sub]
            by_id[p["id"]] = r
            rows.append(r)
            recent.append(r)
            added += 1
    cutoff = now - KEEP_DAYS * 86_400_000
    rows = sorted((r for r in rows if r[4] >= cutoff), key=lambda r: r[3])
    save(HIST, {"updated": now, "fields": F, "rows": rows})
    if write_hotspots:
        save(HOT, build_hotspots(rows, now))

    msg = (f"tiles {ok}/{len(TILES)} · police {len(merged)} · hazards {len(hazards)} · jams {len(jams)}"
           f" · history {len(rows)} (+{added})")
    if errors:
        msg += f" · failed: {', '.join(errors)}"
    return msg


if __name__ == "__main__":
    try:
        print(run())
    except RuntimeError as e:
        print(e, file=sys.stderr)
        sys.exit(1)
