#!/usr/bin/env python3
"""Scout transit data: builds the files Transit mode reads, from the agencies' free GTFS schedules.

  transit/lines.geojson   every LIRR, subway and bus line (one shape per line), for the map
  transit/stops.json      LIRR + subway stations: [id, name, lat, lon, kind, [lines]]
  transit/tt-lirr.json    LIRR timetable for yesterday .. the next 6 days (the phone plans trips from it, no server needed)
  transit/tt-sub.json     subway timetable, same format

Other cities (CITIES below) get the same four files in transit/<city>/ plus transit/cities.json (which city is where):
commuter / regional rail in tt-lirr.json ("l", shown like the LIRR), subway / light rail / tram (and buses where the
whole system is buses, like IndyGo) in tt-sub.json ("s"). Bus lines are drawn on the map. No live times there yet.

Runs on GitHub (transit.yml) once a night. Usage: python transit_build.py OUT_DIR
"""
import csv, io, json, math, os, re, sys, time, urllib.request, zipfile, datetime as dt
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
    "sct": "https://tracksctbus.org/gtfs",     # Suffolk moved it here; the old county file expired at the end of 2025
}
BUS = ["bx", "b", "m", "q", "si", "busco", "nice", "sct"]
NYC_CLIP = (40.75, -73.99, 75)
NYC_EXTRA = [
    ("mnr", [S3 + "gtfsmnr.zip"], {"live_tid": True}),
    ("njt", ["https://www.njtransit.com/rail_data.zip"], {}),
    ("path", ["https://www.panynj.gov/content/dam/path/gtfs/PATH_GTFS.zip"], {}),
    ("amtk", ["https://content.amtrak.com/content/gtfs/GTFS.zip"], {"near": True, "no_bus": True}),
]
from zoneinfo import ZoneInfo
NY = ZoneInfo("America/New_York")          # only used to pick "today" (an hour off at DST doesn't matter: 8 days are built)

def get(url, tries=3, timeout=180):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Scout transit build; github.com/sebas2007/Cop-tracker)"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:
            print("  retry", url, e); time.sleep(5 * (i + 1))
    return None

def _reader(f):
    r = csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"), skipinitialspace=True)   # some feeds (Metra) have ", value" with spaces
    if r.fieldnames: r.fieldnames = [x.strip() for x in r.fieldnames]
    return r

def table(z, name):
    try:
        with z.open(name) as f:
            return list(_reader(f))
    except KeyError:
        return []

def stream(z, name):
    try:
        f = z.open(name)
    except KeyError:
        return iter(())
    return _reader(f)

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

def miles_ll(a, b, c, d):
    k = math.cos(math.radians((a + c) / 2)); return math.hypot((c - a) * 69.05, (d - b) * 69.05 * k)

def mins(t):
    h, m, s = (int(x) for x in t.strip().split(":")); return h * 60 + m + (1 if s >= 30 else 0)

def hexc(c, dflt):
    c = (c or "").strip().lstrip("#")
    return "#" + c.upper() if len(c) == 6 else dflt

def shapes_for(z, routes, kind, tol, color_of, both_dirs=False, clip=None):
    """One map line per route (+direction): the shape most of its trips use. clip=(lat, lon, miles): only the part near a city."""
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
        if clip: p = [q for q in p if miles_ll(clip[0], clip[1], q[1], q[0]) <= clip[2] * 1.15]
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

def timetable(z, prefix, stop_key, keep_trip_ids, short_ids=False):
    """Patterns (route + exact stop order) with their trips: departure minutes at each stop."""
    routes = {r["route_id"]: r for r in table(z, "routes.txt")}
    trips = {t["trip_id"]: t for t in table(z, "trips.txt")}
    days = active_days(z)
    used = set().union(*days.values())
    st = defaultdict(list)
    bus = prefix.startswith("S:bus")
    for row in stream(z, "stop_times.txt"):
        t = trips.get(row["trip_id"])
        if not t or t["service_id"] not in used: continue
        tm = row.get("departure_time") or row.get("arrival_time")
        if not tm: continue
        st[row["trip_id"]].append((int(row["stop_sequence"]), stop_key(row["stop_id"]), mins(tm),
            bus and (row.get("pickup_type") or "0") != "0",
            bus and (row.get("drop_off_type") or "0") != "0"))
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
    pats = {}; merged = {}; short = {}; ids_of = {}
    for tid, rows in st.items():
        rows.sort(); seq = []
        for _, s, m, no_in, no_out in rows:
            if seq and seq[-1][0] == s: continue                  # same station twice in a row (platform change)
            seq.append((s, m, no_in, no_out))
        if len(seq) < 2: continue
        t = trips[tid]; key = (t["route_id"], tuple(x[0] for x in seq), t.get("trip_headsign"), t.get("shape_id") if keep_trip_ids else None)
        board = tuple(i for i,x in enumerate(seq) if x[2])
        exit_only = tuple(i for i,x in enumerate(seq) if x[3])
        key += (board, exit_only)
        if key not in pats: pats[key] = {"r": ri(t["route_id"]), "h": (t.get("trip_headsign") or "")[:40], "s": [si(s) for s in key[1]], "trips": []}
        if bus:
            pats[key]["noBoard"] = board
            pats[key]["noExit"] = exit_only
        times = [x[1] for x in seq]
        if any(b < a for a, b in zip(times, times[1:])): continue
        mk = (key, tuple(times), tid if keep_trip_ids else None)                                # the same train on several days: one row, days in its mask
        if mk in merged: merged[mk][0] |= svc_mask[t["service_id"]]; continue
        if short_ids: short[mk] = tid.split("_", 1)[-1]                 # the part the live subway feed also uses
        row = [svc_mask[t["service_id"]]] + ([tid] if keep_trip_ids else []) + [times[0]] + [b - a for a, b in zip(times, times[1:])]
        merged[mk] = row; pats[key]["trips"].append(row)
        if short_ids: ids_of[id(row)] = short[mk]
    P = []
    for p in pats.values():
        off = 2 if keep_trip_ids else 1
        if keep_trip_ids and p["trips"]: p["shape"] = trips[p["trips"][0][1]].get("shape_id")
        p["trips"].sort(key=lambda r: r[off]); P.append(p)
        if short_ids: p["ids"] = [ids_of[id(r)] for r in p["trips"]]      # same order as trips; older apps ignore it
    return {"gen": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"), "routes": rlist, "stops": stops, "dates": dates, "pats": P}

def transfers(z, stop_key, wanted):
    """The agency's own minimum change times: [from stop, to stop, minutes]."""
    out = {}
    for r in table(z, "transfers.txt"):
        if (r.get("transfer_type") or "") == "3": continue
        a, b = stop_key(r.get("from_stop_id") or ""), stop_key(r.get("to_stop_id") or "")
        sec = r.get("min_transfer_time") or ""
        if a in wanted and b in wanted and sec.isdigit(): out[(a, b)] = max(1, math.ceil(int(sec) / 60))
    return [[a, b, m] for (a, b), m in sorted(out.items())]

def publish_part(name, obj):
    path = os.path.join(OUT, "transit", name)
    body = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode()
    if len(body) > 75000000: raise ValueError("oversized " + name)
    with open(path, "wb") as f: f.write(body)
    return len(body)

def build_extras(zips, tl):
    lines = defaultdict(list)
    used = {p.get("shape") for p in tl["pats"]}
    for r in stream(zips["lirr"], "shapes.txt"):
        if r["shape_id"] in used:
            lines[r["shape_id"]].append((int(r["shape_pt_sequence"]),round(float(r["shape_pt_lon"]),6),round(float(r["shape_pt_lat"]),6)))
    shapes = {key: rdp([[x,y] for _,x,y in sorted(v)],3) for key,v in lines.items() if len(v)>1}
    publish_part("tracks.json", {"gen":tl["gen"],"shapes":shapes})
    areas = []
    for k in BUS:
        if k not in zips: continue
        try:
            z = zips[k]
            prefix = "S:bus" + k + ":"
            tt = timetable(z, prefix, lambda i:prefix+i, False)
            wanted = set(tt["stops"])
            points = [[prefix+r["stop_id"],r["stop_name"],round(float(r["stop_lat"]),5),round(float(r["stop_lon"]),5),"b",[]]
                      for r in table(z,"stops.txt") if prefix+r["stop_id"] in wanted]
            if not points or len(points)!=len(wanted) or not any(p["trips"] for p in tt["pats"]): continue
            services = defaultdict(set)
            for pattern in tt["pats"]:
                route = tt["routes"][pattern["r"]]
                for pos,stop in enumerate(pattern["s"]):
                    if pos not in pattern["noBoard"] or pos not in pattern["noExit"]:
                        services[tt["stops"][stop]].add(route[1] or route[0])
            for point in points:
                point[5] = sorted(services[point[0]])
            tt["points"]=points
            size=publish_part("bus-"+k+".json",tt)
            # Approximate stop density per 0.01 degree cell, independent of trip file size.
            cells = Counter(f"{math.floor(x[2]*100)},{math.floor(x[3]*100)}" for x in points)
            areas.append(dict(key=k,size=size,cells=dict(cells),bounds=[fn(x[i] for x in points) for fn in (min,max) for i in (2,3)]))
            print("bus schedule", k, len(points), size)
        except Exception as exc: print("::warning::bus schedule skipped",k,str(exc)[:120])
    publish_part("network.json",dict(gen=tl["gen"],dates=tl["dates"],areas=areas,shapes=len(shapes)))

HUBS = {"Grand Central": 500, "Penn Station": 330, "Atlantic Terminal": 250, "Jamaica": 250}

def entrances(stops):
    """Street doors per station, so walks end at the door you use and not at the middle of the platforms.
    Subway: MTA entrance list. Rail: OpenStreetMap. A source that fails keeps what was published before."""
    path = os.path.join(OUT, "transit", "entrances.json")
    try:
        with open(path) as f: old = json.load(f)
    except (OSError, ValueError): old = {}
    out = defaultdict(set); ids = {s[0] for s in stops}
    try:
        rows = get("https://data.ny.gov/resource/i9wp-a4ja.csv?$limit=5000")
        for r in csv.DictReader(io.StringIO(rows.decode("utf-8-sig"))):
            r = {k.lower().replace(" ", "_"): v for k, v in r.items()}
            if r.get("entry_allowed", "YES").upper() == "NO": continue
            for g in r["gtfs_stop_id"].split(";"):
                if "S:" + g.strip() in ids:
                    out["S:" + g.strip()].add((round(float(r["entrance_latitude"]), 5), round(float(r["entrance_longitude"]), 5)))
    except Exception as e: print("::warning::subway entrances", repr(e)[:160])
    try:
        q = '[out:json][timeout:90];node[railway~"^(subway_entrance|train_station_entrance)$"](40.49,-74.30,41.20,-71.85);out;'
        req = urllib.request.Request("https://overpass-api.de/api/interpreter", urllib.parse.urlencode({"data": q}).encode(), {"User-Agent": "scout-transit-build"})
        nodes = json.load(urllib.request.urlopen(req, timeout=120))["elements"]
        for s in stops:
            if s[4] != "l": continue
            hub = next((r for n, r in HUBS.items() if s[1].startswith(n)), 0)
            for n in nodes:
                if not hub and n["tags"]["railway"] != "train_station_entrance": continue
                if n["tags"].get("access") in ("no", "private") or n["tags"].get("entrance") == "exit": continue
                d = math.hypot((n["lat"] - s[2]) * 111000, (n["lon"] - s[3]) * 111000 * math.cos(math.radians(s[2])))
                # a subway door that belongs to some other station isn't a way into this one
                if d > 160 and n["tags"]["railway"] == "subway_entrance" and any(
                        q[4] == "s" and not q[1].startswith(s[1]) and abs(q[2] - n["lat"]) < .0014 and abs(q[3] - n["lon"]) < .0018 for q in stops): continue
                if d <= (hub or 160): out[s[0]].add((round(n["lat"], 5), round(n["lon"], 5)))
    except Exception as e: print("::warning::rail entrances", repr(e)[:160])
    res = {k: v for k, v in old.items() if k in ids}
    res.update({k: sorted(v) for k, v in out.items()})
    with open(path, "w") as f: json.dump(res, f, separators=(",", ":"))
    for s in stops:
        if s[1].startswith("Grand Central"): print("entrances", s[0], s[1], len(res.get(s[0], [])), res.get(s[0], []) if s[4] == "l" else "")
    print("stations with entrances:", len(res))

def main():
    t0 = time.time(); zips = {}
    for k, u in FEEDS.items():
        b = get(u)
        if b:
            try: zips[k] = zipfile.ZipFile(io.BytesIO(b)); print(f"{k}: {len(b)/1e6:.1f} MB")
            except zipfile.BadZipFile: print(k, "not a zip")
        else: print(k, "download failed")
    if "lirr" not in zips or "sub" not in zips:
        raise RuntimeError("Core feed missing. Keep published data.")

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
    # Keep the overview light. Regional timetables are separate downloads.
    nb = 0
    for k in BUS:
        if k not in zips: continue
        z = zips[k]; br = {r["route_id"]: r for r in table(z, "routes.txt")}
        f = shapes_for(z, br, "b", 15, lambda r: "#94A3B8"); nb += len(f); feats += f
    # Metro-North, NJ Transit rail + light rail, PATH, Amtrak (stations within ~75 mi of Manhattan): same files as the LIRR / subway
    xl, xs = [], []
    for key, urls, opt in NYC_EXTRA:
        try:
            for i, zz in enumerate(fetch_zip(urls)):
                f2, s2, p2 = feed_bits(key + (str(i) if i else ""), zz, opt, NYC_CLIP)
                feats += f2; stops += s2; xl += p2["l"]; xs += p2["s"]; print(f"  + {key}: {len(s2)} stations")
        except Exception as e: print("  ", key, "failed:", repr(e))
    print("lines:", len(feats), "(buses", nb, ") stations:", len(stops))

    with open(os.path.join(OUT, "transit", "lines.geojson"), "w") as f:
        json.dump({"type": "FeatureCollection", "features": feats}, f, separators=(",", ":"))
    with open(os.path.join(OUT, "transit", "stops.json"), "w") as f:
        json.dump(stops, f, separators=(",", ":"), ensure_ascii=False)
    try: entrances(stops)
    except Exception as e: print("::warning::entrances", repr(e)[:160])

    tl = timetable(zips["lirr"], "L:", lambda s: "L:" + s, True)
    ts = timetable(zips["sub"], "S:", lambda s: "S:" + par.get(s, s), False, True)
    for name, core in (("rail",tl),("subway",ts)):
        if len(core["stops"])<80 or sum(len(p["trips"]) for p in core["pats"])<100:
            raise RuntimeError("Incomplete "+name+" schedule")
        if not any(t[0]&2 for p in core["pats"] for t in p["trips"]):
            raise RuntimeError("No service today for "+name)
    build_extras(zips,tl)
    tl = merge_tt(tl, timetable_parts(xl, True)); ts = merge_tt(ts, timetable_parts(xs, False))
    ts["xfer"] = transfers(zips["sub"], lambda s: "S:" + par.get(s, s), set(ts["stops"]))
    print("subway transfer times:", len(ts["xfer"]))
    for name, t in (("tt-lirr.json", tl), ("tt-sub.json", ts)):
        with open(os.path.join(OUT, "transit", name), "w") as f:
            json.dump(t, f, separators=(",", ":"), ensure_ascii=False)
        print(name, len(t["pats"]), "patterns,", sum(len(p["trips"]) for p in t["pats"]), "trips,", os.path.getsize(os.path.join(OUT, "transit", name)) // 1024, "KB")
    for n in ("lines.geojson", "stops.json"):
        print(n, os.path.getsize(os.path.join(OUT, "transit", n)) // 1024, "KB")
    print(f"done in {time.time()-t0:.0f}s")

# ---------------------------------------------------------------- other cities ----------------------------------------------------------------
# kind per GTFS route_type: "l" commuter / regional rail, "s" subway / light rail / tram / BRT, "b" bus (map only, unless the city's buses are timetabled)
RAIL, METRO, BUSY = {2} | set(range(100, 118)), {0, 1, 5, 7, 11, 12} | set(range(400, 406)) | set(range(900, 907)), {3} | set(range(700, 717))
AMTK = ("amtk", ["https://content.amtrak.com/content/gtfs/GTFS.zip"], {"near": True, "no_bus": True})   # Amtrak: only the stations in each city's area
CITIES = [
    # id, name, lat, lon, radius (mi), time zone, labels, feeds: (key, [urls], {"kinds": which kinds to take from this feed, "bus_tt": time buses too})
    {"id": "indy", "name": "Indianapolis", "lat": 39.768, "lon": -86.158, "r": 25, "tz": "America/Indiana/Indianapolis", "l": "Amtrak", "s": "IndyGo", "si": "🚌", "rt": "indygo",
     "feeds": [("indygo", ["https://realtime.indygo.net/InfoPoint/gtfs-zip.ashx", "page:https://www.indygo.net/about-indygo/indygo-developer-content-area/"], {"bus_tt": True}), AMTK]},
    {"id": "chicago", "name": "Chicago", "lat": 41.882, "lon": -87.630, "r": 40, "tz": "America/Chicago", "l": "Metra", "s": "CTA L", "si": "🚇",
     "feeds": [("cta", ["https://www.transitchicago.com/downloads/sch_data/google_transit.zip"], {}),
               ("metra", ["https://schedules.metrarail.com/gtfs/schedule.zip"], {}), AMTK]},
    {"id": "boston", "name": "Boston", "lat": 42.356, "lon": -71.060, "r": 40, "tz": "America/New_York", "l": "Commuter Rail", "s": "MBTA", "si": "🚇",
     "feeds": [("mbta", ["https://cdn.mbta.com/MBTA_GTFS.zip"], {}), AMTK]},
    {"id": "philly", "name": "Philadelphia", "lat": 39.952, "lon": -75.164, "r": 35, "tz": "America/New_York", "l": "SEPTA Regional Rail", "s": "SEPTA", "si": "🚇",
     "feeds": [("septa", ["https://github.com/septadev/GTFS/releases/latest/download/gtfs_public.zip"], {}), AMTK]},
    {"id": "sf", "name": "San Francisco Bay Area", "lat": 37.775, "lon": -122.418, "r": 45, "tz": "America/Los_Angeles", "l": "Caltrain", "s": "BART", "si": "🚇",
     "feeds": [("bart", ["https://www.bart.gov/dev/schedules/google_transit.zip"], {}),
               ("caltrain", ["https://data.trilliumtransit.com/gtfs/caltrain-ca-us/caltrain-ca-us.zip"], {}), AMTK]},   # Muni needs a 511.org key
    {"id": "la", "name": "Los Angeles", "lat": 34.052, "lon": -118.244, "r": 45, "tz": "America/Los_Angeles", "l": "Metrolink", "s": "Metro Rail", "si": "🚇",
     "feeds": [("lametro", ["https://gitlab.com/LACMTA/gtfs_rail/raw/master/gtfs_rail.zip"], {}),
               ("metrolink", ["https://metrolinktrains.com/globalassets/about/gtfs/gtfs.zip"], {}), AMTK]},
    {"id": "denver", "name": "Denver", "lat": 39.740, "lon": -104.990, "r": 30, "tz": "America/Denver", "l": "RTD Rail", "s": "Light Rail", "si": "🚊",
     "feeds": [("rtd", ["https://www.rtd-denver.com/files/gtfs/google_transit.zip"], {}), AMTK]},
    {"id": "atlanta", "name": "Atlanta", "lat": 33.749, "lon": -84.388, "r": 25, "tz": "America/New_York", "l": "Amtrak", "s": "MARTA", "si": "🚇",
     "feeds": [("marta", ["https://itsmarta.com/google_transit_feed/google_transit.zip"], {}), AMTK]},
    {"id": "portland", "name": "Portland", "lat": 45.515, "lon": -122.679, "r": 25, "tz": "America/Los_Angeles", "l": "WES", "s": "MAX / Streetcar", "si": "🚊",
     "feeds": [("trimet", ["https://developer.trimet.org/schedule/gtfs.zip"], {}), AMTK]},
    {"id": "minneapolis", "name": "Minneapolis–St. Paul", "lat": 44.978, "lon": -93.265, "r": 30, "tz": "America/Chicago", "l": "Northstar", "s": "METRO", "si": "🚊",
     "feeds": [("metrotransit", ["https://svc.metrotransit.org/mtgtfs/gtfs.zip"], {}), AMTK]},
]

_ZC = {}
def fetch_zip(urls):
    """First URL that gives a real GTFS zip (downloaded once per run). 'page:URL' = find the GTFS .zip link on that web page."""
    if tuple(urls) in _ZC: return _ZC[tuple(urls)]
    _ZC[tuple(urls)] = r = _fetch_zip(urls); return r

def _fetch_zip(urls):
    for u in urls:
        if u.startswith("page:"):
            html = get(u[5:], tries=1, timeout=40)
            if not html: continue
            links = re.findall(r'href=["\']([^"\']+?\.zip[^"\']*)["\']', html.decode("utf-8", "replace"), re.I)
            links = sorted(links, key=lambda x: (not re.search(r"gtfs|transit", x, re.I), len(x)))
            if not links: print("  no .zip link on", u[5:]); continue
            u = urllib.request.urljoin(u[5:], links[0]); print("  found", u)
        b = get(u, tries=2, timeout=90)
        if not b: continue
        try: z = zipfile.ZipFile(io.BytesIO(b))
        except zipfile.BadZipFile: print("  not a zip:", u); continue
        names = z.namelist()
        inner = [n for n in names if n.lower().endswith(".zip")]
        if "stop_times.txt" not in names and inner:            # a zip of zips (SEPTA: google_bus.zip + google_rail.zip)
            return [zipfile.ZipFile(io.BytesIO(z.read(n))) for n in inner]
        if "stop_times.txt" in names: return [z]
        print("  no stop_times.txt in", u)
    return []

def city_kind(rt, bus_tt):
    try: t = int(rt.get("route_type") or 3)
    except ValueError: t = 3
    if t in RAIL: return "l"
    if t in METRO: return "s"
    if t in BUSY: return "s" if bus_tt else "b"
    return "b"                                                  # ferries, cable cars…: on the map

def timetable_parts(parts, keep_trip_ids):
    """Like timetable(), for several feeds / route filters joined into one file. parts: (zip, key, route_ok(route), stop_key(stop_id))."""
    stops, sidx, rlist, ridx, pats, merged = [], {}, [], {}, {}, {}
    def si(x):
        if x not in sidx: sidx[x] = len(stops); stops.append(x)
        return sidx[x]
    dates = None
    for z, key, ok, skey, live_tid in parts:
        routes = {r["route_id"]: r for r in table(z, "routes.txt") if ok(r)}
        if not routes: continue
        trips = {t["trip_id"]: t for t in table(z, "trips.txt") if t["route_id"] in routes}
        days = active_days(z)
        if dates is None: dates = sorted(days)
        svc = defaultdict(int)
        for i, d in enumerate(dates):
            for v in days.get(d, ()): svc[v] |= 1 << i
        st = defaultdict(list)
        for row in stream(z, "stop_times.txt"):
            t = trips.get(row["trip_id"])
            if not t or not svc.get(t["service_id"]): continue
            tm = row.get("departure_time") or row.get("arrival_time")
            if not tm or not tm.strip(): continue
            sk = skey(row["stop_id"])
            if sk is None: continue                              # outside this city (Amtrak)
            try: st[row["trip_id"]].append((int(row["stop_sequence"]), sk, mins(tm)))
            except ValueError: continue
        for tid, rows in st.items():
            rows.sort(); seq = []
            for _, sx, m in rows:
                if seq and seq[-1][0] == sx: continue
                seq.append((sx, m))
            if len(seq) < 2: continue
            t = trips[tid]; rid = key + ":" + t["route_id"]
            if rid not in ridx:
                rt = routes[t["route_id"]]; ridx[rid] = len(rlist)
                rlist.append([rid, rt.get("route_short_name") or "", rt.get("route_long_name") or "", hexc(rt.get("route_color"), "#888888")])
            pk = (rid, tuple(x for x, _ in seq))
            if pk not in pats: pats[pk] = {"r": ridx[rid], "h": (t.get("trip_headsign") or "")[:40], "s": [si(x) for x in pk[1]], "trips": []}
            times = [m for _, m in seq]
            if any(b2 < a for a, b2 in zip(times, times[1:])): continue
            mk = (pk, tuple(times))
            if mk in merged: merged[mk][0] |= svc[t["service_id"]]; continue
            row = [svc[t["service_id"]]] + ([tid if live_tid else ""] if keep_trip_ids else []) + [times[0]] + [b2 - a for a, b2 in zip(times, times[1:])]
            merged[mk] = row; pats[pk]["trips"].append(row)
    P = []
    for p in pats.values():
        p["trips"].sort(key=lambda r: r[2 if keep_trip_ids else 1]); P.append(p)
    return {"gen": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"), "routes": rlist, "stops": stops, "dates": dates or [], "pats": P}

def feed_bits(key, z, opt, clip):
    """Map lines, stations and timetable parts of one feed. opt: bus_tt (buses are the system), near (only stations within the
    city's radius: Amtrak), no_bus (no bus lines on the map), live_tid (keep real trip ids so live times can be matched)."""
    feats, stops, parts = [], [], {"l": [], "s": []}
    bus_tt, near = opt.get("bus_tt", False), opt.get("near", False)
    routes = {r["route_id"]: r for r in table(z, "routes.txt")}
    kind = {rid: city_kind(r, bus_tt) for rid, r in routes.items()}
    for k, tol, dflt in (("l", 8, "#0039A6"), ("s", 6, "#808183"), ("b", 15, None)):
        sel = {rid: r for rid, r in routes.items() if kind[rid] == k}
        if not sel or (k == "b" and opt.get("no_bus")): continue
        cl = clip if near else None
        if k == "s" and bus_tt:
            feats += shapes_for(z, sel, "s", 12, lambda r: hexc(r.get("route_color"), "#3B82F6"), clip=cl)
        else:
            feats += shapes_for(z, sel, k, tol, (lambda r: "#94A3B8") if k == "b" else (lambda r, d=dflt: hexc(r.get("route_color"), d)), clip=cl)
    allst = {x["stop_id"]: x for x in table(z, "stops.txt")}
    par = {sid: (x.get("parent_station") or sid) for sid, x in allst.items()}
    keep = None
    if near:
        keep = set()
        for sid, x in allst.items():
            try:
                if miles_ll(clip[0], clip[1], float(x["stop_lat"]), float(x["stop_lon"])) <= clip[2]: keep.add(sid); keep.add(par[sid])
            except (ValueError, KeyError): pass
    trips = {t["trip_id"]: t["route_id"] for t in table(z, "trips.txt")}
    lines = {"l": defaultdict(set), "s": defaultdict(set)}
    for row in stream(z, "stop_times.txt"):
        r = trips.get(row["trip_id"]); k = kind.get(r)
        if k in lines:
            sid = par.get(row["stop_id"], row["stop_id"])
            if keep is not None and sid not in keep: continue
            rt = routes[r]; nm = (rt.get("route_long_name") or rt.get("route_short_name") or r) if k == "l" else (rt.get("route_short_name") or rt.get("route_long_name") or r)
            lines[k][sid].add(nm[:24])
    for k, pre in (("l", "L:"), ("s", "S:")):
        for sid, ln in lines[k].items():
            x = allst.get(sid)
            if not x or not x.get("stop_lat"): continue
            stops.append([pre + key + ":" + sid, x["stop_name"], round(float(x["stop_lat"]), 5), round(float(x["stop_lon"]), 5), k, sorted(ln)[:12]])
        if lines[k]:
            def skey(sid, p=pre, kk=key, pp=par, kp=keep):
                q = pp.get(sid, sid)
                return None if kp is not None and q not in kp else p + kk + ":" + q
            parts[k].append((z, key, (lambda r, kk=k, kd=kind: kd.get(r["route_id"]) == kk), skey, opt.get("live_tid", False)))
    return feats, stops, parts

def merge_tt(a, b):
    """Add timetable b to a (same days)."""
    if not b["pats"]: return a
    if a["dates"] != b["dates"]: print("  (different days, not merged)"); return a
    ro = len(a["routes"]); a["routes"] += b["routes"]
    si = {x: i for i, x in enumerate(a["stops"])}
    def m(i):
        x = b["stops"][i]
        if x not in si: si[x] = len(a["stops"]); a["stops"].append(x)
        return si[x]
    for p in b["pats"]: a["pats"].append({"r": p["r"] + ro, "h": p["h"], "s": [m(i) for i in p["s"]], "trips": p["trips"]})
    return a

def build_city(c):
    t0 = time.time(); print(f"== {c['name']}")
    feeds = []
    for key, urls, opt in c["feeds"]:
        zs = fetch_zip(urls)
        for i, z in enumerate(zs): feeds.append((key + (str(i) if i else ""), z, opt))
    if not feeds: print("  no schedules downloaded: keeping the old files"); return None
    feats, stops, parts = [], [], {"l": [], "s": []}
    for key, z, opt in feeds:
        f2, s2, p2 = feed_bits(key, z, opt, (c["lat"], c["lon"], c["r"]))
        feats += f2; stops += s2; parts["l"] += p2["l"]; parts["s"] += p2["s"]
    d = os.path.join(OUT, "transit", c["id"]); os.makedirs(d, exist_ok=True)
    tl = timetable_parts(parts["l"], True); ts = timetable_parts(parts["s"], False)
    if not tl["pats"] and not ts["pats"]: print("  no trips running this week (old schedule?): keeping the old files"); return None
    for name, obj in (("lines.geojson", {"type": "FeatureCollection", "features": feats}), ("stops.json", stops), ("tt-lirr.json", tl), ("tt-sub.json", ts)):
        with open(os.path.join(d, name), "w") as f: json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
    print(f"  {len(stops)} stations, {len(tl['pats'])}+{len(ts['pats'])} patterns, "
          f"{sum(os.path.getsize(os.path.join(d, n)) for n in os.listdir(d)) // 1024} KB, {time.time() - t0:.0f}s")
    return {k: c[k] for k in ("id", "name", "lat", "lon", "r", "tz", "l", "s", "si", "rt") if k in c}

def build_cities():
    idx = [{"id": "nyc", "name": "New York, Long Island + New Jersey", "lat": 40.73, "lon": -73.6, "r": 120, "tz": "America/New_York", "l": "LIRR, Metro-North, NJ Transit, Amtrak", "s": "Subway, PATH", "si": "🚇", "live": True}]
    old = {}
    try:
        with open(os.path.join(OUT, "transit", "cities.json")) as f: old = {x["id"]: x for x in json.load(f)}
    except Exception: pass
    for c in CITIES:
        try: r = build_city(c)
        except Exception as e:
            import traceback; print("  failed:", repr(e)); traceback.print_exc(limit=3); r = None
        if r: idx.append(r)
        elif c["id"] in old and os.path.exists(os.path.join(OUT, "transit", c["id"], "tt-sub.json")): idx.append(old[c["id"]])   # yesterday's files
    with open(os.path.join(OUT, "transit", "cities.json"), "w") as f: json.dump(idx, f, separators=(",", ":"), ensure_ascii=False)
    print("cities:", ", ".join(x["id"] for x in idx))

if __name__ == "__main__":
    if os.environ.get("ONLY_CITIES") != "1":
        main()
    build_cities()
