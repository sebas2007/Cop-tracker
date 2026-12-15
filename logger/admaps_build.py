"""Airport ground maps for Fly mode: runways, taxiways, aprons, terminals, gates and hold lines from OpenStreetMap,
saved ahead of time for the bigger US airports, so the app doesn't wait on a slow Overpass server when you open a flight
(the demo used to taxi in a straight line across the grass when Overpass was busy).

Reads the airport list from the `aero` branch (aero_build.py), keeps airports with a runway of 6,000 ft or more,
asks Overpass for each, and writes <OUT>/ad/<ID>.json in the same shape the app builds itself: {t, id, f:[GeoJSON features]}.
Runs on GitHub (admaps.yml) once a month; OSM airport maps change slowly. Usage: python admaps_build.py OUT_DIR
"""
import json, math, os, sys, time, urllib.parse, urllib.request

OUT = sys.argv[1] if len(sys.argv) > 1 else "pub"
REPO = os.environ.get("GITHUB_REPOSITORY", "sebas2007/Cop-tracker")
AERO = f"https://raw.githubusercontent.com/{REPO}/aero/"
UA = {"User-Agent": "Scout flight tracker airport maps (GitHub Actions; monthly)"}
MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
           "https://overpass.private.coffee/api/interpreter"]
MIN_FT = 6000
BUDGET_S = float(os.environ.get("BUDGET_S", 5 * 3600))     # stop politely before the job's time limit


def get(url, data=None, timeout=120):
    req = urllib.request.Request(url, data=data, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def nm(a, b):
    r = math.pi / 180
    d = math.sin((b[0] - a[0]) * r / 2) ** 2 + math.cos(a[0] * r) * math.cos(b[0] * r) * math.sin((b[1] - a[1]) * r / 2) ** 2
    return 2 * 3440.065 * math.asin(math.sqrt(d))


def longest_ft(rw):
    """runway ends [[end, lat, lon, hdg, elev]] → the longest runway, in feet (pairs ends that face each other)"""
    best = 0
    for i, e in enumerate(rw):
        for f in rw[i + 1:]:
            if e[1] is None or f[1] is None: continue
            dh = abs(((f[3] or 0) - (e[3] or 0)) % 360 - 180)
            d = nm([e[1], e[2]], [f[1], f[2]])
            if dh < 20 and d < 3.5: best = max(best, d * 6076)
    return best


def query(A):
    ends = [[r[1], r[2]] for r in A["r"] if r[1] is not None] + [A["p"]]
    la, lo = [p[0] for p in ends], [p[1] for p in ends]
    pad = .012; c = math.cos(A["p"][0] * math.pi / 180)
    bb = ",".join(f"{v:.4f}" for v in [min(la) - pad, min(lo) - pad / c, max(la) + pad, max(lo) + pad / c])
    return (f'[out:json][timeout:90];(way["aeroway"~"^(runway|taxiway|taxilane|apron|terminal|holding_position|parking_position)$"]({bb});'
            f'node["aeroway"~"^(gate|parking_position|holding_position)$"]({bb}););out geom qt;')


def features(j):
    """the same conversion as the app's ftAptOsm"""
    F = []
    for e in j.get("elements", []):
        t = e.get("tags") or {}; k = t.get("aeroway")
        if not k: continue
        pr = {"k": k, "ref": t.get("ref", ""), "n": t.get("name", "")}
        if e["type"] == "node":
            F.append({"type": "Feature", "properties": pr, "geometry": {"type": "Point", "coordinates": [round(e["lon"], 6), round(e["lat"], 6)]}}); continue
        g = [[round(p["lon"], 6), round(p["lat"], 6)] for p in e.get("geometry") or [] if p]
        if len(g) < 2: continue
        closed = len(g) > 3 and g[0] == g[-1]
        if k in ("apron", "terminal") and closed:
            F.append({"type": "Feature", "properties": pr, "geometry": {"type": "Polygon", "coordinates": [g]}})
        elif k == "parking_position" and closed:
            F.append({"type": "Feature", "properties": pr, "geometry": {"type": "Point", "coordinates": [round(sum(p[0] for p in g) / len(g), 6), round(sum(p[1] for p in g) / len(g), 6)]}})
        elif k not in ("apron", "terminal"):
            F.append({"type": "Feature", "properties": pr, "geometry": {"type": "LineString", "coordinates": g}})
    return F


def fetch(A):
    body = urllib.parse.urlencode({"data": query(A)}).encode()
    for attempt in range(6):
        h = MIRRORS[attempt % len(MIRRORS)]
        try:
            j = json.loads(get(h, body, 150))
            if "elements" in j and not (j.get("remark") or "").lower().startswith("runtime error"): return j
            print(f"  {A['id']} {h}: {j.get('remark', 'no elements')[:120]}", flush=True)
        except Exception as e:
            print(f"  {A['id']} {h}: {e}", flush=True)
        time.sleep(8 * (attempt + 1))
    return None


if __name__ == "__main__":
    t0 = time.time()
    apts = {}
    for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_":
        try: apts.update(json.loads(get(AERO + f"apt/{c}.json", timeout=60)))
        except Exception: pass
    pick = []
    for aid, a in apts.items():
        if not a.get("p") or len(a.get("r") or []) < 2: continue
        L = longest_ft(a["r"])
        if L >= MIN_FT: pick.append((L, aid, a))
    pick.sort(key=lambda x: -x[0])                          # biggest airports first, in case the time runs out
    print(f"{len(apts)} airports, {len(pick)} with a runway of {MIN_FT}+ ft", flush=True)
    os.makedirs(os.path.join(OUT, "ad"), exist_ok=True)
    done = miss = 0; index = {}
    for L, aid, a in pick:
        if time.time() - t0 > BUDGET_S: print("time budget used up", flush=True); break
        A = {"id": aid, "p": a["p"], "r": a["r"]}
        j = fetch(A)
        if j is None: miss += 1; continue
        F = features(j)
        if not F: continue
        with open(os.path.join(OUT, "ad", aid + ".json"), "w") as f:
            json.dump({"t": int(time.time() * 1000), "id": aid, "f": F}, f, separators=(",", ":"))
        index[aid] = len(F); done += 1
        if done % 25 == 0: print(f"{done} saved ({miss} missed) in {int(time.time() - t0)} s", flush=True)
        time.sleep(2)                                        # be kind to the public Overpass servers
    with open(os.path.join(OUT, "ad", "index.json"), "w") as f: json.dump(index, f, separators=(",", ":"))
    print(f"done: {done} airport maps, {miss} missed, {int(time.time() - t0)} s", flush=True)
