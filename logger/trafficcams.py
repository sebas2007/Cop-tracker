#!/usr/bin/env python3
"""Build the traffic camera list for the app: every public state-DOT camera we know of.

Output (published to the `data` branch by the GitHub job):
  tc/index.json        {"t": ms, "tile": 2, "tiles": {"20_-37": 512, ...}, "sources": {...}}
  tc/<x>_<y>.json      [[lat, lon, name, image_url, video_url, source], ...]   (2° squares)

Every camera here is a public DOT traffic camera. A source failing never stops the others.
Sources (ported from the OSIRIS camera modules):
  OpenTrafficCamMap  AL, CA, DE, HI, IN (incl. ~216 around Indy), KY, OH, TN, WA   no key
  Oregon TripCheck, Virginia VDOT (live video), MassDOT, Kentucky KYTC, MnDOT     no key
  Caltrans (12 districts, live video), North Carolina DOT (live video)             no key
  NYC DOT (all 5 boroughs)                                                          no key
  511NY data hub (NY State incl. Long Island)            NY511_USER / NY511_PASS secrets
"""
import base64
import collections
import concurrent.futures as cf
import hashlib
import json
import math
import os
import pathlib
import re
import time
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "data" / "tc"
TILE = 2.0
UA = {"User-Agent": "LI-Heat-cameras/1.0 (personal traffic map)", "Accept": "application/json, text/xml, */*"}


def get(url, timeout=40, headers=None, raw=False):
    req = urllib.request.Request(url, headers={**UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        b = r.read()
    return b if raw else json.loads(b.decode("utf-8", "replace"))


def https(u):
    """The app runs on https: an http-only picture would be blocked, so ask for the https version."""
    u = (u or "").strip()
    return "https://" + u[7:] if u.startswith("http://") else u


def cam(lat, lon, name, img="", hls="", src=""):
    try:
        lat, lon = float(lat), float(lon)
    except (TypeError, ValueError):
        return None
    if not (-90 < lat < 90 and -180 < lon < 180) or (abs(lat) < .01 and abs(lon) < .01):
        return None
    img, hls = https(img), https(hls)
    if not img and not hls:
        return None
    return [round(lat, 5), round(lon, 5), (name or "Traffic camera").strip()[:80], img, hls, src]


# ---------- sources ----------
def otcm():
    d = get("https://raw.githubusercontent.com/AidanWelch/OpenTrafficCamMap/master/cameras/USA.json", 60)
    out = []
    for state, regions in d.items():
        for region, cams in (regions or {}).items():
            for c in cams or []:
                u = c.get("url") or ""
                if u.endswith(".svg"):
                    continue
                hls = u if u.endswith(".m3u8") else ""
                out.append(cam(c.get("latitude"), c.get("longitude"), c.get("description"), "" if hls else u, hls, f"{state} DOT"))
    return out


def oregon():
    d = get("https://tripcheck.com/Scripts/map/data/cctvinventory.js")
    return [cam(a.get("latitude"), a.get("longitude"), a.get("title") or a.get("name"),
                f"https://tripcheck.com/RoadCams/cams/{a['filename']}" if a.get("filename") else "", "", "Oregon DOT")
            for a in (f.get("attributes") or {} for f in d.get("features", []))]


def virginia():
    d = get("https://511.vdot.virginia.gov/services/map/layers/map/cams")
    out = []
    for f in d.get("features", []):
        p, g = f.get("properties") or {}, (f.get("geometry") or {}).get("coordinates") or [None, None]
        out.append(cam(g[1], g[0], p.get("name") or p.get("description"), p.get("image_url"), p.get("https_url") or "", "VDOT 511"))
    return out


def massachusetts():
    d = get("https://gisstg.massdot.state.ma.us/rh/rest/services/Hosted/MassDOT_Traffic_Cams/FeatureServer/0/query?f=geojson&where=1%3D1&outFields=*&outSR=4326")
    out = []
    for f in d.get("features", []):
        p, g = f.get("properties") or {}, (f.get("geometry") or {}).get("coordinates") or [None, None]
        out.append(cam(g[1], g[0], p.get("name") or p.get("description"), p.get("fulljpeg") or p.get("halfjpeg"), "", "MassDOT"))
    return out


def kentucky():
    d = get("https://kygisserver.ky.gov/arcgis/rest/services/WGS84WM_Services/Ky_WebCams_WGS84WM/MapServer/0/query?f=geojson&where=1%3D1&outFields=*&outSR=4326")
    return [cam(p.get("latitude"), p.get("longitude"), p.get("name") or p.get("highway"), p.get("snapshot"), "", "KYTC")
            for p in ((f.get("properties") or {}) for f in d.get("features", []))]


def minnesota():
    d = get("https://iris.dot.state.mn.us/iris/api/camera_pub")
    return [cam(c.get("lat"), c.get("lon"), c.get("name"), c.get("pub_url"), "", "MnDOT") for c in d or []]


def caltrans():
    out = []
    for i in range(1, 13):
        try:
            d = get(f"https://cwwp2.dot.ca.gov/data/d{i}/cctv/cctvStatusD{i:02d}.json")
        except Exception:
            continue
        for item in d.get("data", []):
            c = item.get("cctv") or {}
            if str(c.get("inService", "")).lower() != "true":
                continue
            loc, im = c.get("location") or {}, c.get("imageData") or {}
            out.append(cam(loc.get("latitude"), loc.get("longitude"), loc.get("locationName"),
                           (im.get("static") or {}).get("currentImageURL"), im.get("streamingVideoURL") or "", "Caltrans"))
        time.sleep(.3)
    return out


def north_carolina():
    d = get("https://services.arcgis.com/NuWFvHYDMVmmxMeM/ArcGIS/rest/services/NCDOT_Cameras/FeatureServer/0/query?where=1%3D1&outFields=*&f=json&resultRecordCount=2000")
    out = []
    for f in d.get("features", []):
        a = f.get("attributes") or {}
        if a.get("cameraStatus") and a["cameraStatus"] not in ("Active", "Online", "Enabled"):
            continue
        img = a.get("snapshotAddress") or (f"https://cfms.services.ncdot.gov/snapshots/chan-{a['cameraId']}_l.jpg" if a.get("cameraId") else "")
        out.append(cam(a.get("latitude"), a.get("longitude"), a.get("locationName") or a.get("name"), img, a.get("videoHlsUri") or "", "NCDOT"))
    return out


def nyc():
    last = None
    for url in ("https://webcams.nyctmc.org/api/cameras", "https://nyctmc.org/api/cameras"):
        try:
            d = get(url)
            break
        except Exception as e:
            last = e
    else:
        raise last
    out = []
    for c in d if isinstance(d, list) else d.get("cameras", []):
        if c.get("isOnline") in (False, "false"):
            continue
        cid = c.get("id")
        img = c.get("imageUrl") or (f"https://nyctmc.org/api/cameras/{cid}/image" if cid else "")
        out.append(cam(c.get("latitude"), c.get("longitude"), c.get("name"), img, "", "NYC DOT"))
    return out


def ny511():
    user, pw = os.environ.get("NY511_USER"), os.environ.get("NY511_PASS")
    if not user or not pw:
        raise RuntimeError("NY511_USER / NY511_PASS not set (GitHub secrets)")
    auth = "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode()
    xml = get("https://nysdot.carsprogram.org/hub/data/cctv.xml", 60, {"Authorization": auth, "Accept": "text/xml"}, raw=True).decode("utf-8", "replace")

    def tag(b, n):
        m = re.search(rf"<{n}>([\s\S]*?)</{n}>", b)
        return re.sub(r"&amp;", "&", m.group(1)).strip() if m else ""

    def deg(v):
        try:
            f = float(v)
            return f / 1e6 if abs(f) > 1000 else f
        except ValueError:
            return None
    out = []
    for inv in re.findall(r"<cctvInventory>([\s\S]*?)</cctvInventory>", xml):
        owner = tag(inv, "organization-name") or "511NY"
        for it in re.findall(r"<inventory-item>([\s\S]*?)</inventory-item>", inv):
            out.append(cam(deg(tag(it, "latitude")), deg(tag(it, "longitude")), tag(it, "device-name") or tag(it, "route-designator"),
                           tag(it, "url"), "", f"511NY · {owner}"))
    return out


def drop_dead(cams, src_names=("Indiana DOT",)):
    """Some states answer every broken camera with the same "stream not available" picture.
    Download each picture once (daily) and drop cameras that fail or send a placeholder shared by 5+ cameras."""
    check = [c for c in cams if c and c[3] and not c[4] and c[5] in src_names]
    if not check:
        return cams, 0

    def h(c):
        try:
            b = get(c[3], 15, {"Accept": "image/*"}, raw=True)
            return hashlib.md5(b).hexdigest() if len(b) > 500 else "tiny"
        except Exception:
            return "error"
    with cf.ThreadPoolExecutor(12) as ex:
        hashes = dict(zip(map(id, check), ex.map(h, check)))
    common = {k for k, n in collections.Counter(hashes.values()).items() if n >= 5}
    bad = {i for i, k in hashes.items() if k in ("error", "tiny") or k in common}
    return [c for c in cams if id(c) not in bad], len(bad)


SOURCES = [("OpenTrafficCamMap", otcm), ("NYC DOT", nyc), ("511NY", ny511), ("Oregon", oregon), ("Virginia", virginia),
           ("Massachusetts", massachusetts), ("Kentucky", kentucky), ("Minnesota", minnesota), ("Caltrans", caltrans), ("North Carolina", north_carolina)]


def build():
    cams, counts, errors = [], {}, []
    for name, fn in SOURCES:
        try:
            got = [c for c in fn() if c]
            cams += got
            counts[name] = len(got)
        except Exception as e:
            errors.append(f"{name}: {str(e)[:90] or e.__class__.__name__}")
    if not cams:
        raise RuntimeError("no cameras: " + "; ".join(errors))
    try:
        cams, dead = drop_dead(cams)
        if dead:
            counts["removed (offline)"] = dead
    except Exception as e:
        errors.append(f"offline check: {e}")
    # the same camera listed by two sources (e.g. NYC DOT + 511NY): keep the one with live video, else the first
    seen, uniq = {}, []
    for c in sorted(cams, key=lambda c: not c[4]):
        k = (round(c[0], 4), round(c[1], 4), c[3].split("?")[0] or c[4])
        if k not in seen:
            seen[k] = 1
            uniq.append(c)
    tiles = {}
    for c in uniq:
        tiles.setdefault(f"{math.floor(c[0] / TILE)}_{math.floor(c[1] / TILE)}", []).append(c)
    if OUT.exists():
        for f in OUT.glob("*.json"):
            f.unlink()
    OUT.mkdir(parents=True, exist_ok=True)
    for k, v in tiles.items():
        (OUT / f"{k}.json").write_text(json.dumps(v, separators=(",", ":")))
    (OUT / "index.json").write_text(json.dumps({"t": int(time.time() * 1000), "tile": TILE, "tiles": {k: len(v) for k, v in tiles.items()},
                                                "sources": counts, "errors": errors}, separators=(",", ":")))
    video = sum(1 for c in uniq if c[4])
    msg = f"traffic cameras: {len(uniq):,} ({video:,} with live video) · " + ", ".join(f"{k} {v:,}" for k, v in counts.items())
    return msg + (f" · failed: {'; '.join(errors)}" if errors else "")


if __name__ == "__main__":
    print(build())
