#!/usr/bin/env python3
"""LI Heat transit data: builds the files Transit mode reads, from the agencies' free GTFS schedules.

  transit/lines.geojson   every LIRR, subway and bus line (one shape per line), for the map
  transit/stops.json      LIRR + subway stations: [id, name, lat, lon, kind, [lines]]
  transit/tt-lirr.json    LIRR timetable for yesterday .. the next 6 days (the phone plans trips from it, no server needed)
  transit/tt-sub.json     subway timetable, same format

Runs on GitHub (transit.yml) once a night. Usage: python transit_build.py OUT_DIR
"""
import csv, io, json, math, os, sys, time, urllib.request, zipfile, datetime as dt
from collections import defaultdict, Counter

OUT = sys.argv[1] if len(sys.argv) > 1 else "pub"
os.makedirs(os.path.join(OUT, "transit"), exist_ok=True)
S3 = "https://rrgtfsfeeds.s3.amazonaws.com/"
FEEDS = {
    "lirr": S3 + "gtfslirr.zip",
    "sub": S3 + "gtfs_supplemented.zip",     # includes this week's service changes
    "bx": S3 + "gtfs_bx.zip", "b": S3 + "gtfs_b.zip", "m": S3 + "gtfs_m.zip", "q": S3 + "gtfs_q.zip", "si": S3 + "gtfs_si.zip",
    "busco": S3 + "gtfs_busco.zip",
    "nice": "https://www.nicebus.com/NICE/media/nicebus-gtfs/NICE_GTFS.zip",
    "sct": "https://suffolkcountyny.gov/Portals/0/formsdocs/publicworks/Zip/google_transit.zip",
}
BUS = ["bx", "b", "m", "q", "si", "busco", "nice", "sct"]
NY = dt.timezone(dt.timedelta(hours=-5))          # only used to pick "today" (an hour off at DST doesn't matter: 8 days are built)

def get(url, tries=3):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "LI-Heat transit build (github.com/sebas2007/Cop-tracker)"})
            with urllib.request.urlopen(req, timeout=180) as r:
                return r.read()
        except Exception as e:
            print("  retry", url, e); time.sleep(5 * (i + 1))
    return None

def table(z, name):
    try:
        with z.open(name) as f:
            return list(csv.DictReader(io.TextIOWrapper(f, "utf-8-sig")))
    except KeyError:
        return []

def stream(z, name):
    try:
        f = z.open(name)
    except KeyError:
        return iter(())
    return csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))

def rdp(pts, tol_m):
    """Douglas-Peucker on [lon, lat] points, tolerance in meters."""
    if len(pts) < 3: return pts
    k = math.cos(math.radians(pts[0][1])) * 111320
    P = [(p[0] * k, p[1] * 110540) for p in pts]
    keep = [False] * len(pts); keep[0] = keep[-1] = True; st = [(0, len(pts) - 1)]
    while st:
        a, b = st.pop(); ax, ay = P[a]; bx, by = P[b]; dx, dy = bx - ax, by - ay; L = dx * dx + dy * dy or 1
        md, mi = 0, -1
        for i in range(a + 1, b):
            t = max(0, min(1, ((P[i][0] - ax) * dx + (P[i][1] - ay) * dy) / L))
            ex, ey = ax + t * dx - P[i][0], ay + t * dy - P[i][1]; d = ex * ex + ey * ey
            if d > md: md, mi = d, i
        if mi > 0 and md > tol_m * tol_m:
            keep[mi] = True; st += [(a, mi), (mi, b)]
    return [p for p, k2 in zip(pts, keep) if k2]

def mins(t):
    h, m, s = (int(x) for x in t.strip().split(":")); return h * 60 + m + (1 if s >= 30 else 0)

def hexc(c, dflt):
    c = (c or "").strip().lstrip("#")
    return "#" + c.upper() if len(c) == 6 else dflt

def shapes_for(z, routes, kind, tol, color_of, both_dirs=False):
    """One map line per route (+direction): the shape most of its trips use."""
    trips = table(z, "trips.txt")
    use = Counter((t["route_id"], t.get("direction_id", "0") if both_dirs else "0", t.get("shape_id", "")) for t in trips if t.get("shape_id"))
    best = {}
    for (r, d, s), n in use.items():
        if (r, d) not in best or n > best[(r, d)][1]: best[(r, d)] = (s, n)
    want = {s for s, _ in best.values()}
    pts = defaultdict(list)
    for row in stream(z, "shapes.txt"):
        if row["shape_id"] in want:
            pts[row["shape_id"]].append((int(row["shape_pt_sequence"]), float(row["shape_pt_lon"]), float(row["shape_pt_lat"])))
    feats = []
    for (r, d), (s, _) in best.items():
        p = [(lo, la) for _, lo, la in sorted(pts.get(s, []))]
        if len(p) < 2 or r not in routes: continue
        p = rdp(p, tol)
        rt = routes[r]
        feats.append({"type": "Feature", "properties": {"k": kind, "c": color_of(rt), "n": (rt.get("route_short_name") or rt.get("route_long_name") or r)[:40]},
                      "geometry": {"type": "LineString", "coordinates": [[round(a, 5), round(b, 5)] for a, b in p]}})
    return feats

def active_days(z, ndays=6):
    """service_id sets for today .. today+ndays-1 (calendar + calendar_dates)."""
    cal = table(z, "calendar.txt"); cd = table(z, "calendar_dates.txt")
    today = dt.datetime.now(NY).date(); out = {}
    wk = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
    for i in range(-1, ndays):                                   # yesterday too: trips after midnight
        d = today + dt.timedelta(days=i); ds = d.strftime("%Y%m%d"); on = set()
        for c in cal:
            if c["start_date"] <= ds <= c["end_date"] and c.get(wk[d.weekday()]) == "1": on.add(c["service_id"])
        for c in cd:
            if c["date"] == ds:
                (on.add if c["exception_type"] == "1" else on.discard)(c["service_id"])
        out[ds] = on
    return out

def timetable(z, prefix, stop_key, keep_trip_ids):
    """Patterns (route + exact stop order) with their trips: departure minutes at each stop."""
    routes = {r["route_id"]: r for r in table(z, "routes.txt")}
    trips = {t["trip_id"]: t for t in table(z, "trips.txt")}
    days = active_days(z)
    used = set().union(*days.values())
    st = defaultdict(list)
    for row in stream(z, "stop_times.txt"):
        t = trips.get(row["trip_id"])
        if not t or t["service_id"] not in used: continue
        tm = row.get("departure_time") or row.get("arrival_time")
        if not tm: continue
        st[row["trip_id"]].append((int(row["stop_sequence"]), stop_key(row["stop_id"]), mins(tm)))
    stops, sidx = [], {}
    def si(s):
        if s not in sidx: sidx[s] = len(stops); stops.append(s)
        return sidx[s]
    rlist, ridx = [], {}
    def ri(r):
        if r not in ridx:
            rt = routes.get(r, {}); ridx[r] = len(rlist)
            rlist.append([r, rt.get("route_short_name") or "", rt.get("route_long_name") or "", hexc(rt.get("route_color"), "#888888")])
        return ridx[r]
    dates = sorted(days)                                        # bit i of a trip's mask = it runs on dates[i]
    svc_mask = defaultdict(int)
    for i, d in enumerate(dates):
        for v in days[d]: svc_mask[v] |= 1 << i
    pats = {}; merged = {}
    for tid, rows in st.items():
        rows.sort(); seq = []
        for _, s, m in rows:
            if seq and seq[-1][0] == s: continue                  # same station twice in a row (platform change)
            seq.append((s, m))
        if len(seq) < 2: continue
        t = trips[tid]; key = (t["route_id"], tuple(s for s, _ in seq))
        if key not in pats: pats[key] = {"r": ri(t["route_id"]), "h": (t.get("trip_headsign") or "")[:40], "s": [si(s) for s in key[1]], "trips": []}
        times = [m for _, m in seq]
        if any(b < a for a, b in zip(times, times[1:])): continue
        mk = (key, tuple(times))                                # the same train on several days: one row, days in its mask
        if mk in merged: merged[mk][0] |= svc_mask[t["service_id"]]; continue
        row = [svc_mask[t["service_id"]]] + ([tid] if keep_trip_ids else []) + [times[0]] + [b - a for a, b in zip(times, times[1:])]
        merged[mk] = row; pats[key]["trips"].append(row)
    P = []
    for p in pats.values():
        off = 2 if keep_trip_ids else 1
        p["trips"].sort(key=lambda r: r[off]); P.append(p)
    return {"gen": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"), "routes": rlist, "stops": stops, "dates": dates, "pats": P}

def main():
    t0 = time.time(); zips = {}
    for k, u in FEEDS.items():
        b = get(u)
        if b:
            try: zips[k] = zipfile.ZipFile(io.BytesIO(b)); print(f"{k}: {len(b)/1e6:.1f} MB")
            except zipfile.BadZipFile: print(k, "not a zip")
        else: print(k, "download failed")
    if "lirr" not in zips or "sub" not in zips:
        print("LIRR or subway schedule missing: keeping yesterday's files"); return

    feats, stops = [], []
    # LIRR
    z = zips["lirr"]; lr = {r["route_id"]: r for r in table(z, "routes.txt")}
    feats += shapes_for(z, lr, "l", 8, lambda r: hexc(r.get("route_color"), "#0039A6"))
    lirr_lines = defaultdict(set); trips = {t["trip_id"]: t["route_id"] for t in table(z, "trips.txt")}
    for row in stream(z, "stop_times.txt"):
        r = trips.get(row["trip_id"]);
        if r: lirr_lines[row["stop_id"]].add((lr.get(r, {}).get("route_long_name") or r).replace(" Branch", ""))
    for s in table(z, "stops.txt"):
        if s.get("location_type", "0") in ("", "0") and s["stop_id"] in lirr_lines:
            stops.append(["L:" + s["stop_id"], s["stop_name"], round(float(s["stop_lat"]), 5), round(float(s["stop_lon"]), 5), "l", sorted(lirr_lines[s["stop_id"]])])
    # subway: stations = parent stations
    z = zips["sub"]; sr = {r["route_id"]: r for r in table(z, "routes.txt")}
    feats += shapes_for(z, sr, "s", 6, lambda r: hexc(r.get("route_color"), "#808183"))
    par = {s["stop_id"]: (s.get("parent_station") or s["stop_id"]) for s in table(z, "stops.txt")}
    sub_lines = defaultdict(set); trips = {t["trip_id"]: t["route_id"] for t in table(z, "trips.txt")}
    for row in stream(z, "stop_times.txt"):
        r = trips.get(row["trip_id"])
        if r: sub_lines[par.get(row["stop_id"], row["stop_id"])].add(sr.get(r, {}).get("route_short_name") or r)
    for s in table(z, "stops.txt"):
        if s["stop_id"] in sub_lines and par.get(s["stop_id"]) == s["stop_id"]:
            stops.append(["S:" + s["stop_id"], s["stop_name"], round(float(s["stop_lat"]), 5), round(float(s["stop_lon"]), 5), "s", sorted(sub_lines[s["stop_id"]])])
    # buses: map lines only (faint on the map)
    nb = 0
    for k in BUS:
        if k not in zips: continue
        z = zips[k]; br = {r["route_id"]: r for r in table(z, "routes.txt")}
        f = shapes_for(z, br, "b", 15, lambda r: "#94A3B8"); nb += len(f); feats += f
    print("lines:", len(feats), "(buses", nb, ") stations:", len(stops))

    with open(os.path.join(OUT, "transit", "lines.geojson"), "w") as f:
        json.dump({"type": "FeatureCollection", "features": feats}, f, separators=(",", ":"))
    with open(os.path.join(OUT, "transit", "stops.json"), "w") as f:
        json.dump(stops, f, separators=(",", ":"), ensure_ascii=False)

    tl = timetable(zips["lirr"], "L:", lambda s: "L:" + s, True)
    ts = timetable(zips["sub"], "S:", lambda s: "S:" + par.get(s, s), False)
    for name, t in (("tt-lirr.json", tl), ("tt-sub.json", ts)):
        with open(os.path.join(OUT, "transit", name), "w") as f:
            json.dump(t, f, separators=(",", ":"), ensure_ascii=False)
        print(name, len(t["pats"]), "patterns,", sum(len(p["trips"]) for p in t["pats"]), "trips,", os.path.getsize(os.path.join(OUT, "transit", name)) // 1024, "KB")
    for n in ("lines.geojson", "stops.json"):
        print(n, os.path.getsize(os.path.join(OUT, "transit", n)) // 1024, "KB")
    print(f"done in {time.time()-t0:.0f}s")

if __name__ == "__main__":
    main()
