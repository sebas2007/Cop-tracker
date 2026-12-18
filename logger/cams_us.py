"""Official speed / red-light camera locations for US cities that publish them as open data (with coordinates).

Writes OUT/us.json: {t, n, src: {name: count}, regions: [[s, w, n, e, name]], c: [[lat, lon, kind, dir_deg|-1, since, 0, src, label]]}
(the same row shape as ny.json, so the app treats them the same way). Each source is optional: one that fails or changes
its format is skipped and logged, the rest still publish. Runs weekly with cams_build.py (cams.yml).

Sources (all public, no keys):
  Chicago      data.cityofchicago.org  speed 4i42-qv3h, red light thvf-6diy (location + approach directions)
  Washington   DC GIS Automated Safety Cameras (Public_Safety_WebMercator/MapServer/43)
  Philadelphia phl.carto.com red_light_camera_locations
  New Orleans  gis.nola.gov TrafficCameraLocations
Add a city by writing one small function that returns rows and listing it in SOURCES.
"""
import json, os, re, sys, time, urllib.request

OUT = sys.argv[1] if len(sys.argv) > 1 else "pub"
UA = {"User-Agent": "Scout camera map builder (GitHub Actions; weekly)", "Accept": "application/json"}
DIRS = {"N": 0, "NB": 0, "NORTH": 0, "NORTHBOUND": 0, "NE": 45, "E": 90, "EB": 90, "EAST": 90, "EASTBOUND": 90, "SE": 135,
        "S": 180, "SB": 180, "SOUTH": 180, "SOUTHBOUND": 180, "SW": 225, "W": 270, "WB": 270, "WEST": 270, "WESTBOUND": 270, "NW": 315}


def getj(url, tries=3):
    for k in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                return json.loads(r.read())
        except Exception as e:
            print(f"  try {k + 1}: {str(e)[:100]}", flush=True)
            time.sleep(10 * (k + 1))
    raise RuntimeError("no answer from " + url.split("?")[0])


def dir_of(s):
    if not s: return -1
    t = re.sub(r"[^A-Z]", "", str(s).upper())
    return DIRS.get(t, DIRS.get(t[:2], -1))


def ok(lat, lon):
    try:
        lat, lon = float(lat), float(lon)
    except Exception:
        return None
    return (lat, lon) if 18 < lat < 72 and -170 < lon < -60 else None


def date10(v):
    if v is None: return ""
    if isinstance(v, (int, float)) and v > 1e11: return time.strftime("%Y-%m-%d", time.gmtime(v / 1000))   # ArcGIS dates are ms
    return str(v)[:10]


def chicago():
    out = []
    for ds, kind in (("4i42-qv3h", "speed"), ("thvf-6diy", "red")):
        for r in getj(f"https://data.cityofchicago.org/resource/{ds}.json?$limit=5000"):
            p = ok(r.get("latitude"), r.get("longitude"))
            if not p: continue
            label = (r.get("address") or r.get("intersection") or "").title()
            dirs = [dir_of(r.get(k)) for k in ("first_approach", "second_approach", "third_approach", "fourth_approach") if r.get(k)]
            for d in (sorted(set(dirs)) or [-1]):
                out.append([p[0], p[1], kind, d, date10(r.get("go_live_date")), 0, "chicago", label])
    return out


def arcgis(url, src, kind_of, label_of, keep=lambda a: True):
    j = getj(url + "/query?where=1%3D1&outFields=*&outSR=4326&f=geojson&resultRecordCount=5000")
    out = []
    for f in j.get("features") or []:
        g, a = f.get("geometry") or {}, f.get("properties") or {}
        if g.get("type") != "Point" or not keep(a): continue
        p = ok(g["coordinates"][1], g["coordinates"][0])
        k = kind_of(a)
        if not p or not k: continue
        d = -1
        for key, v in a.items():
            if re.search(r"dir|approach|bound", key, re.I) and v:
                d = dir_of(v)
                if d >= 0: break
        out.append([p[0], p[1], k, d, "", 0, src, label_of(a)[:80]])
    return out


def text(a):
    return " ".join(str(v) for v in a.values() if isinstance(v, str))


def kind_from_text(a):
    t = text(a).lower()
    if "red" in t and "light" in t: return "red"
    if "speed" in t: return "speed"
    return None


def first(a, pat):
    for k, v in a.items():
        if re.search(pat, k, re.I) and isinstance(v, str) and v.strip(): return v.strip().title()
    return ""


def dc():
    url = "https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Public_Safety_WebMercator/MapServer/43"
    # only cameras that are working now (the layer also lists retired / planned ones)
    active = lambda a: not re.search(r"inactive|removed|decommission|retired|planned|proposed", text(a), re.I)
    return arcgis(url, "dc", kind_from_text, lambda a: first(a, r"location|address|site|street|name|desc"), active)


def philly():
    j = getj("https://phl.carto.com/api/v2/sql?q=SELECT+*+FROM+red_light_camera_locations&format=geojson")
    out, feats = [], j.get("features") or []
    print(f"  philadelphia: {len(feats)} rows" + (f", fields {sorted((feats[0].get('properties') or {}).keys())}" if feats else ""), flush=True)
    for f in feats:
        g, a = f.get("geometry") or {}, f.get("properties") or {}
        if g.get("type") == "Point":
            p = ok(g["coordinates"][1], g["coordinates"][0])
        else:                                        # some rows carry their position only as columns
            la = next((a[k] for k in a if re.fullmatch(r"lat(itude)?|y", k, re.I)), None)
            lo = next((a[k] for k in a if re.fullmatch(r"lng|lon(gitude)?|x", k, re.I)), None)
            p = ok(la, lo)
        if not p: continue
        label = first(a, r"intersection|location|street|name") or "Red light camera"
        out.append([p[0], p[1], "red", dir_of(first(a, r"dir|approach|bound")), "", 0, "philadelphia", label[:80]])
    return out


def nola():
    url = "https://gis.nola.gov/arcgis/rest/services/Transportation/TrafficCameraLocations/MapServer/0"
    return arcgis(url, "neworleans", lambda a: kind_from_text(a) or "speed", lambda a: first(a, r"location|address|street|name|site"))


SOURCES = {"chicago": chicago, "dc": dc, "philadelphia": philly, "neworleans": nola}


def main():
    os.makedirs(OUT, exist_ok=True)
    rows, counts, regions = [], {}, []
    for name, fn in SOURCES.items():
        try:
            got = fn()
        except Exception as e:
            print(f"✗ {name}: {str(e)[:160]}", flush=True)
            continue
        got = [[round(r[0], 5), round(r[1], 5), *r[2:]] for r in got]
        counts[name] = len(got)
        print(f"✓ {name}: {len(got)} cameras", flush=True)
        if got:
            la, lo = [r[0] for r in got], [r[1] for r in got]
            regions.append([round(min(la) - .05, 3), round(min(lo) - .05, 3), round(max(la) + .05, 3), round(max(lo) + .05, 3), name])
            rows += got
    seen, keep = set(), []
    for r in rows:                                  # same spot + same kind + same direction listed twice: keep one
        k = (round(r[0], 4), round(r[1], 4), r[2], r[3])
        if k in seen: continue
        seen.add(k); keep.append(r)
    doc = {"t": int(time.time()), "n": len(keep), "src": counts, "regions": regions, "c": keep}
    with open(os.path.join(OUT, "us.json"), "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    print("wrote", len(keep), "cameras from", len(counts), "cities", flush=True)


if __name__ == "__main__":
    main()
