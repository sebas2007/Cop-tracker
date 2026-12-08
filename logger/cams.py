#!/usr/bin/env python3
"""Build data/cams.json: every speed / red light camera and license plate reader
(Flock etc.) for Long Island + NYC, from OpenStreetMap, split into the same
0.2-degree squares the app uses. The app grabs this one file from GitHub
instead of asking the (often busy) Overpass servers itself.

Run once a day by run.py. You can also run it by hand: python cams.py
"""
import json
import math
import pathlib
import time
import urllib.parse
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "data" / "cams.json"
CT = 0.2                                    # must match CT in index.html
AREA = (40.50, -74.26, 41.17, -71.85)       # south, west, north, east (NYC + Long Island)
SERVERS = ["https://overpass-api.de/api/interpreter",
           "https://overpass.private.coffee/api/interpreter",
           "https://overpass.kumi.systems/api/interpreter",
           "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]


def query(bb):
    return (f'[out:json][timeout:120];('
            f'node["highway"="speed_camera"]({bb});'
            f'node["enforcement"~"maxspeed|traffic_signals|average_speed"]({bb});'
            f'node["surveillance:type"="camera"]["surveillance:zone"="traffic"]["camera:type"~"red|speed",i]({bb});'
            f'relation["type"="enforcement"]({bb});'
            f'node["surveillance:type"~"^(ALPR|ANPR)$",i]({bb}););out body;>;out skel qt;')


def overpass(q):
    err = None
    for url in SERVERS:
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(),
                                         headers={"User-Agent": "LI-Heat-logger/1.0"})
            with urllib.request.urlopen(req, timeout=180) as r:
                return json.load(r)
        except Exception as e:          # busy or down: try the next server
            err = e
    raise RuntimeError(f"all Overpass servers failed: {err}")


def r5(v):
    return round(v, 5)


def build():
    s, w, n, e = AREA
    els = overpass(query(f"{s},{w},{n},{e}")).get("elements", [])
    nodes = {x["id"]: x for x in els if x["type"] == "node"}
    cams, alpr = [], []
    for x in els:
        t = x.get("tags") or {}
        if x["type"] == "node" and str(t.get("surveillance:type", "")).lower() in ("alpr", "anpr"):
            who = t.get("manufacturer") or t.get("brand") or ""
            by = t.get("operator", "") if t.get("operator") not in (None, who) else ""
            alpr.append([r5(x["lat"]), r5(x["lon"]), who, by, t.get("camera:direction") or t.get("direction") or ""])
            continue
        if x["type"] == "node" and (t.get("highway") == "speed_camera" or t.get("enforcement")
                                    or any(k in t.get("camera:type", "").lower() for k in ("red", "speed"))):
            red = any(k in (t.get("enforcement", "") + t.get("camera:type", "")).lower() for k in ("traffic_signals", "red"))
            cams.append([r5(x["lat"]), r5(x["lon"]), "red" if red else "speed", t.get("maxspeed", "")])
        if x["type"] == "relation":
            en = t.get("enforcement", "")
            kind = "red" if ("traffic_signals" in en or "red" in en) else "speed" if ("maxspeed" in en or "speed" in en) else None
            if not kind:
                continue
            for m in x.get("members", []):
                if m.get("role") == "device" and m.get("type") == "node" and m["ref"] in nodes:
                    nd = nodes[m["ref"]]
                    cams.append([r5(nd["lat"]), r5(nd["lon"]), kind, t.get("maxspeed", "")])

    # every square in the area gets an entry (even empty ones), so the app knows it's covered
    tiles = {}
    for x in range(math.floor(s / CT), math.floor(n / CT) + 1):
        for y in range(math.floor(w / CT), math.floor(e / CT) + 1):
            tiles[f"{x}:{y}"] = {"c": [], "a": []}
    seen = set()
    for kind, rows in (("c", cams), ("a", alpr)):
        for row in rows:
            key = (kind, round(row[0], 4), round(row[1], 4))
            if key in seen:
                continue
            seen.add(key)
            k = f"{math.floor(row[0] / CT)}:{math.floor(row[1] / CT)}"
            if k in tiles:
                tiles[k][kind].append(row)
    OUT.parent.mkdir(exist_ok=True)
    tmp = OUT.with_suffix(".tmp")
    tmp.write_text(json.dumps({"t": int(time.time() * 1000), "ct": CT, "tiles": tiles}, separators=(",", ":")))
    tmp.replace(OUT)
    na = sum(len(v["a"]) for v in tiles.values())
    nc = sum(len(v["c"]) for v in tiles.values())
    return f"cams.json: {nc} speed/red light, {na} plate readers"


if __name__ == "__main__":
    print(build())
