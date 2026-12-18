#!/usr/bin/env python3
"""Official open crash data -> hotspots.json for the app's Predict tab.

Police respond to every crash report, so a year of crash locations by hour shows
where (and when) police are most often on the road. Each city publishes its own
data, so every source below covers one area; add more cities to SOURCES.
Your friends' own cop reports (Supabase) cover everywhere else and are merged in the app.

Sources (free, public, made to be queried):
  Indianapolis       IMPD crash reports              gis.indy.gov (ArcGIS)
  New York City      NYPD collisions                 data.cityofnewyork.us (Socrata)
  New York State     DMV police-reported crashes     data.ny.gov (Socrata), placed on the map with
                     (Long Island, upstate...)       NYSDOT's highway reference markers (state roads only)
  Chicago            CPD traffic crashes             data.cityofchicago.org (Socrata)
  Austin TX          TxDOT CRIS crashes              data.austintexas.gov (Socrata)
  San Francisco      injury collisions               data.sfgov.org (Socrata)
  Montgomery Co. MD  crash reporting incidents       data.montgomerycountymd.gov (Socrata)
  Washington DC      MPD crashes                     maps2.dcgis.dc.gov (ArcGIS)
Each city is capped (busiest spots first) so hotspots.json stays small enough for phones.
"""
import datetime as dt
import math
import json
import re
import time
from zoneinfo import ZoneInfo
import urllib.parse
import urllib.request

from fetch import DATA, HOT, save

DAYS = 365                 # a year of crashes: enough for solid hour-by-hour patterns
CELL = 0.004               # same ~400 m grid the app uses
UA = {"User-Agent": "LI-Heat-hotspots/1.0 (personal open-data project)", "Accept": "application/json"}

INDY = "https://gis.indy.gov/server/rest/services/IMPD/IMPD_Crash_Public/FeatureServer/0/query"
NYC = "https://data.cityofnewyork.us/resource/h9gi-nx95.json"


BUDGET = 8 * 60           # seconds one source may take; past that it's skipped (its last good spots are kept)
DEADLINE = [float("inf")]


BROWSER = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
           "Accept": "application/json,text/plain,*/*", "Accept-Language": "en-US,en;q=0.9"}


def get(url, params, timeout=60, tries=3, headers=None):
    """GET json; busy servers get 3 tries (waiting 5 s, then 20 s) before giving up. Stops when the source's time is up."""
    req = urllib.request.Request(url + "?" + urllib.parse.urlencode(params), headers=headers or UA)
    for i in range(tries):
        if time.monotonic() > DEADLINE[0]:
            raise RuntimeError(f"{urllib.parse.urlsplit(url).hostname}: took over {BUDGET // 60} min, skipped this run")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception as e:
            if i == tries - 1:
                raise RuntimeError(f"{urllib.parse.urlsplit(url).hostname}: {str(e)[:90] or e.__class__.__name__}") from None
            time.sleep(5 if i == 0 else 20)


def indy(since):
    """IMPD crashes. CrashDate/sTime are local time; Hour and idow (1=Sun..7=Sat) are given directly."""
    rows, last = [], 0
    while True:
        j = get(INDY, {"where": f"CrashDate >= TIMESTAMP '{since:%Y-%m-%d} 00:00:00' AND OBJECTID > {last}",
                       "outFields": "OBJECTID,Latitude,Longitude,Hour,idow,sDate,sAddress,Citations",
                       "orderByFields": "OBJECTID", "resultRecordCount": 2000, "returnGeometry": "false", "f": "json"})
        if "error" in j:
            raise RuntimeError(f"Indianapolis: {j['error'].get('message', j['error'])}")
        feats = j.get("features") or []
        for f in feats:
            a = f.get("attributes") or {}
            last = max(last, a.get("OBJECTID") or 0)
            try:
                lat, lon, hr = float(a["Latitude"]), float(a["Longitude"]), int(a["Hour"])
            except (KeyError, TypeError, ValueError):
                continue
            if not (39 < lat < 40.5 and -87 < lon < -85.5) or not 0 <= hr <= 23:
                continue                                  # bad / missing location
            rows.append((lat, lon, hr, a.get("idow") in (1, 7), a.get("Citations") or 0,
                         (a.get("sAddress") or "").title(), "Indianapolis", a.get("sDate") or ""))
        if not feats or not j.get("exceededTransferLimit") and len(feats) < 2000:
            break
        time.sleep(0.5)                                   # be polite
    return rows


def nyc(since):
    """NYPD collisions (all 5 boroughs). crash_time is local 'H:MM'."""
    rows, off = [], 0
    while True:
        j = get(NYC, {"$select": "crash_date,crash_time,latitude,longitude,on_street_name,cross_street_name,borough",
                      "$where": f"crash_date >= '{since:%Y-%m-%d}T00:00:00' AND latitude IS NOT NULL",
                      "$order": "collision_id", "$limit": 10000, "$offset": off})
        for a in j:
            try:
                lat, lon = float(a["latitude"]), float(a["longitude"])
                hr = int(a["crash_time"].split(":")[0])
                day = dt.date.fromisoformat(a["crash_date"][:10])
            except (KeyError, TypeError, ValueError):
                continue
            if not (40.4 < lat < 41 and -74.3 < lon < -73.6) or not 0 <= hr <= 23:
                continue
            st = " / ".join(s.strip().title() for s in (a.get("on_street_name"), a.get("cross_street_name")) if s and s.strip())
            rows.append((lat, lon, hr, day.weekday() >= 5, 0, st, (a.get("borough") or "New York").title(), a["crash_date"][:10]))
        if len(j) < 10000:
            break
        off += 10000
        time.sleep(0.5)
    return rows


def socrata(url, select, where, row, box, order=":id", page=10000):
    """Page through a Socrata dataset; row(a) -> (lat, lon, hour, weekend, cites, street, city, 'YYYY-MM-DD') or None."""
    rows, off = [], 0
    while True:
        j = get(url, {"$select": select, "$where": where, "$order": order, "$limit": page, "$offset": off})
        if isinstance(j, dict) and j.get("error"):
            raise RuntimeError(j.get("message") or j)
        for a in j:
            try:
                r = row(a)
            except (KeyError, TypeError, ValueError, IndexError):
                continue
            if r and box[0] < r[0] < box[2] and box[1] < r[1] < box[3] and 0 <= r[2] <= 23:
                rows.append(r)
        if len(j) < page:
            break
        off += page
        time.sleep(0.5)
    return rows


def local_dt(s):
    """'2025-03-04T17:22:00.000' (local time as published) -> datetime"""
    return dt.datetime.fromisoformat(s[:19])


def chicago(since):
    def row(a):
        t = local_dt(a["crash_date"])
        st = " ".join(x for x in (a.get("street_direction"), (a.get("street_name") or "").title()) if x)
        return (float(a["latitude"]), float(a["longitude"]), t.hour, t.weekday() >= 5, 0, st, "Chicago", t.date().isoformat())
    return socrata("https://data.cityofchicago.org/resource/85ca-t3if.json",
                   "crash_date,latitude,longitude,street_direction,street_name",
                   f"crash_date >= '{since:%Y-%m-%d}T00:00:00' AND latitude IS NOT NULL", row, (41.6, -88.0, 42.1, -87.5),
                   order="crash_date, crash_record_id")


def austin(since):
    def row(a):
        t = local_dt(a["crash_timestamp_ct"])
        return (float(a["latitude"]), float(a["longitude"]), t.hour, t.weekday() >= 5, 0, (a.get("rpt_street_name") or "").title(), "Austin", t.date().isoformat())
    return socrata("https://data.austintexas.gov/resource/y2wy-tgr5.json",
                   "crash_timestamp_ct,latitude,longitude,rpt_street_name",
                   f"crash_timestamp_ct >= '{since:%Y-%m-%d}T00:00:00' AND latitude IS NOT NULL", row, (30.0, -98.1, 30.7, -97.4))


def sanfran(since):
    def row(a):
        t = local_dt(a["collision_datetime"])
        st = " / ".join(x.strip().title() for x in (a.get("primary_rd"), a.get("secondary_rd")) if x and x.strip())
        return (float(a["tb_latitude"]), float(a["tb_longitude"]), t.hour, t.weekday() >= 5, 0, st, "San Francisco", t.date().isoformat())
    return socrata("https://data.sf.gov/resource/ubvf-ztfx.json",
                   "collision_datetime,tb_latitude,tb_longitude,primary_rd,secondary_rd",
                   f"collision_datetime >= '{since:%Y-%m-%d}T00:00:00' AND tb_latitude IS NOT NULL", row, (37.6, -122.6, 37.9, -122.3))


def montgomery(since):
    def row(a):
        t = local_dt(a["crash_date_time"])
        st = " / ".join(x.strip().title() for x in (a.get("road_name"), a.get("cross_street_name")) if x and x.strip())
        return (float(a["latitude"]), float(a["longitude"]), t.hour, t.weekday() >= 5, 0, st, "Montgomery County", t.date().isoformat())
    return socrata("https://data.montgomerycountymd.gov/resource/bhju-22kf.json",
                   "crash_date_time,latitude,longitude,road_name,cross_street_name",
                   f"crash_date_time >= '{since:%Y-%m-%d}T00:00:00' AND latitude IS NOT NULL", row, (38.9, -77.6, 39.4, -76.85))


def mdstops(since):
    """Montgomery County MD police traffic stops (every ticket/warning, with where and when): the most direct public record of
    where officers actually sit and stop drivers. Several charges in one stop are one row here. Weighted like 3 crashes."""
    since = max(since, dt.date.today() - dt.timedelta(days=200))
    seen = set()
    def row(a):
        k = (a["date_of_stop"][:10], a.get("time_of_stop"), a["latitude"][:7], a["longitude"][:8])
        if k in seen:
            return None
        seen.add(k)
        d = dt.date.fromisoformat(a["date_of_stop"][:10]); hh = int((a.get("time_of_stop") or "x")[:2])
        return (float(a["latitude"]), float(a["longitude"]), hh, d.weekday() >= 5, 4, (a.get("location") or "").title()[:60], "Montgomery County", d.isoformat())
    return socrata("https://data.montgomerycountymd.gov/resource/4mse-ku6q.json",
                   "date_of_stop,time_of_stop,latitude,longitude,location",
                   f"date_of_stop >= '{since:%Y-%m-%d}T00:00:00' AND latitude > 38", row, (38.9, -77.6, 39.4, -76.85),
                   order="date_of_stop, seq_id")


def ny2263(x, y):
    """NY State Plane Long Island (EPSG:2263, US feet) -> (lat, lon), Lambert conformal conic on GRS80."""
    a, f = 6378137.0, 1 / 298.257222101; e = math.sqrt(2 * f - f * f)
    ft = 1200 / 3937
    p1, p2, p0, l0 = map(math.radians, (41 + 2 / 60, 40 + 40 / 60, 40 + 10 / 60, -74))
    m = lambda p: math.cos(p) / math.sqrt(1 - (e * math.sin(p)) ** 2)
    t = lambda p: math.tan(math.pi / 4 - p / 2) / ((1 - e * math.sin(p)) / (1 + e * math.sin(p))) ** (e / 2)
    n = (math.log(m(p1)) - math.log(m(p2))) / (math.log(t(p1)) - math.log(t(p2)))
    F = m(p1) / (n * t(p1) ** n); r0 = a * F * t(p0) ** n
    X, Y = x * ft - 300000.0, r0 - y * ft
    r = math.copysign(math.hypot(X, Y), n); tt = (r / (a * F)) ** (1 / n); th = math.atan2(X, Y)
    lon = th / n + l0; lat = math.pi / 2 - 2 * math.atan(tt)
    for _ in range(6):
        lat = math.pi / 2 - 2 * math.atan(tt * ((1 - e * math.sin(lat)) / (1 + e * math.sin(lat))) ** (e / 2))
    return math.degrees(lat), math.degrees(lon)


def newest(url, field):
    """the newest date a Socrata dataset has (police stop data is published months late)"""
    j = get(url, {"$select": f"max({field}) as m"})
    return dt.date.fromisoformat(j[0]["m"][:10]) if j and j[0].get("m") else dt.date.today()


def nypdstops(since):
    """NYPD vehicle stops (every police-initiated car stop in NYC, with where and when). Coordinates come as
    State Plane feet; the last ~5 months of stops are used. Weighted like 3 crashes."""
    url = "https://data.cityofnewyork.us/resource/hn9i-dwpr.json"
    since = max(since, newest(url, "occur_dt") - dt.timedelta(days=150))
    seen = set()
    def row(a):
        if a.get("evnt_key") in seen:
            return None
        seen.add(a.get("evnt_key"))
        la, lo = float(a.get("latitude") or 0), float(a.get("longitude") or 0)
        if not la:
            la, lo = ny2263(float(a["x_coord_cd"]), float(a["y_coord_cd"]))
        d = dt.date.fromisoformat(a["occur_dt"][:10])
        return (la, lo, int(a["occur_tm"][:2]), d.weekday() >= 5, 4, "", "New York", d.isoformat())
    return socrata(url, "evnt_key,occur_dt,occur_tm,latitude,longitude,x_coord_cd,y_coord_cd",
                   f"occur_dt >= '{since:%Y-%m-%d}T00:00:00' AND x_coord_cd > 900000", row, (40.49, -74.27, 40.92, -73.68),
                   order="occur_dt, evnt_key", page=20000)


def sfstops(since):
    """San Francisco police traffic stops (state RIPA data), last ~7 months available. Weighted like 3 crashes."""
    url = "https://data.sf.gov/resource/ubqf-aqzw.json"
    since = max(since, newest(url, "stop_datetime") - dt.timedelta(days=210))
    seen = set()
    def row(a):
        if a.get("unique_identifier") in seen:
            return None
        seen.add(a.get("unique_identifier"))
        t = local_dt(a["stop_datetime"])
        return (float(a["latitude"]), float(a["longitude"]), t.hour, t.weekday() >= 5, 4, (a.get("location") or "").title()[:60], "San Francisco", t.date().isoformat())
    return socrata(url, "unique_identifier,stop_datetime,latitude,longitude,location",
                   f"stop_datetime >= '{since:%Y-%m-%d}T00:00:00' AND latitude IS NOT NULL AND reason_for_stop like '%Traffic%'", row, (37.6, -122.6, 37.9, -122.3),
                   order="stop_datetime, unique_identifier")


DC = "https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Public_Safety_WebMercator/MapServer/24/query"
ET = ZoneInfo("America/New_York")


def washdc(since):
    rows, last = [], 0
    while True:
        j = get(DC, {"where": f"REPORTDATE >= TIMESTAMP '{since:%Y-%m-%d} 00:00:00' AND OBJECTID > {last}",
                     "outFields": "OBJECTID,REPORTDATE,LATITUDE,LONGITUDE,ADDRESS", "orderByFields": "OBJECTID",
                     "resultRecordCount": 1000, "returnGeometry": "false", "f": "json"})
        if "error" in j:
            raise RuntimeError(f"DC: {j['error'].get('message', j['error'])}")
        feats = j.get("features") or []
        for f in feats:
            a = f.get("attributes") or {}
            last = max(last, a.get("OBJECTID") or 0)
            try:
                lat, lon = float(a["LATITUDE"]), float(a["LONGITUDE"])
                t = dt.datetime.fromtimestamp(a["REPORTDATE"] / 1000, tz=dt.timezone.utc).astimezone(ET)
            except (KeyError, TypeError, ValueError):
                continue
            if 38.79 < lat < 39.0 and -77.12 < lon < -76.9:
                rows.append((lat, lon, t.hour, t.weekday() >= 5, 0, (a.get("ADDRESS") or "").title(), "Washington", t.date().isoformat()))
        if not feats or not j.get("exceededTransferLimit") and len(feats) < 1000:
            break
        time.sleep(0.3)
    return rows


# ---- New York State (outside NYC): DMV crash records + NYSDOT reference markers ----
# The DMV publishes every police-reported crash but no coordinates; crashes on state roads carry the highway "reference
# marker" (the small mile signs, every 0.1 mi), e.g. "27 07051535" = Route 27, region 0 (=10), county 7, section 05, mile 153.5.
# NYSDOT publishes where every marker is, so each such crash lands on its exact 0.1-mile spot.
NYS_CRASH = "https://data.ny.gov/resource/e8ky-4vqe.json"
NYS_MARK = "https://gisportalny.dot.ny.gov/hostingny/rest/services/Roadways/Roadway/MapServer/0/query"
MARKS = DATA / "nys_markers.json"
NYC_COUNTIES = "'NEW YORK','KINGS','QUEENS','BRONX','RICHMOND'"          # NYC has its own (exact) data above


def rm_key(s):
    """normalize a reference marker: '27 07051535' / '27  0705 1535' -> '27|07051535'"""
    s = re.sub(r"\s+", "", str(s or "").upper())
    if len(s) < 9 or not s[-8:].isdigit() or not re.fullmatch(r"[0-9A-Z]{1,5}", s[:-8]):
        return None
    return s[:-8].lstrip("0") + "|" + s[-8:]


def nys_markers():
    """{marker key: [lat, lon]} for every NYSDOT reference marker (cached for 30 days, ~220k markers)."""
    try:
        m = json.loads(MARKS.read_text())
        if time.time() - m["t"] < 30 * 86400 and len(m["m"]) > 1000:
            return m["m"]
    except (OSError, ValueError, KeyError):
        pass
    out, last, oid, fld = {}, -1, None, None
    while True:
        j = get(NYS_MARK, {"where": "1=1" if oid is None else f"{oid} > {last}", "outFields": "*" if oid is None else f"{oid},{fld}",
                           "returnGeometry": "true", "outSR": 4326, **({"orderByFields": oid} if oid else {}),
                           "resultRecordCount": 5 if oid is None else 500, "f": "json"}, headers=BROWSER)
        if "error" in j:
            raise RuntimeError(f"NYSDOT markers: {j['error'].get('message', j['error'])}")
        feats = j.get("features") or []
        if not feats:
            break
        if oid is None:                                   # find the id field and the field holding the marker text
            a0 = feats[0].get("attributes") or {}
            oid = next((k for k in a0 if k.lower() in ("objectid", "objectid_1", "fid")), None)
            cand = [k for k in a0 if isinstance(a0[k], str) and rm_key(a0[k])]
            fld = next((k for k in cand if "PANEL" in k.upper()), None) or next((k for k in cand if "REF" in k.upper() or "MARK" in k.upper()), None) or (cand[0] if cand else None)
            if not oid or not fld:
                raise RuntimeError(f"NYSDOT markers: unexpected fields {list(a0)[:12]}")
            out, last = {}, -1                            # restart in id order now that we know the id field
            continue
        for f in feats:
            a, g = f.get("attributes") or {}, f.get("geometry") or {}
            last = max(last, a.get(oid) or 0)
            k = rm_key(a.get(fld))
            if k and "x" in g and "y" in g:
                out[k] = [round(g["y"], 5), round(g["x"], 5)]
        if len(feats) < 250 and not j.get("exceededTransferLimit"):
            break
        time.sleep(0.4)
    if len(out) < 1000:
        raise RuntimeError(f"NYSDOT markers: only {len(out)} found")
    DATA.mkdir(exist_ok=True)
    MARKS.write_text(json.dumps({"t": time.time(), "m": out}))
    return out


def nystate(since):
    """The newest 12 months the DMV has published (it runs a year or so behind), police-reported crashes on state roads."""
    marks = nys_markers()
    newest = get(NYS_CRASH, {"$select": "max(date) as m"})[0]["m"][:10]
    top = dt.date.fromisoformat(newest)
    frm = top - dt.timedelta(days=DAYS)
    def row(a):
        k = rm_key(a.get("dot_reference_marker_location"))
        p = marks.get(k) if k else None
        if not p:
            return None
        d = dt.date.fromisoformat(a["date"][:10])
        route = k.split("|")[0]
        name = ("I-" + route[:-1]) if route.endswith("I") and route[:-1].isdigit() else ("Route " + route) if re.fullmatch(r"\d+[A-Z]?", route) else "State parkway"
        return (p[0], p[1], int(a["time"].split(":")[0]), d.weekday() >= 5, 0, name, (a.get("municipality") or "").title(), d.isoformat())
    return socrata(NYS_CRASH, "date,time,municipality,dot_reference_marker_location",
                   f"date >= '{frm:%Y-%m-%d}T00:00:00' AND dot_reference_marker_location IS NOT NULL AND police_report = 'Y' AND county_name NOT IN ({NYC_COUNTIES})",
                   row, (40.4, -79.9, 45.1, -71.7))


# (name, loader, most spots kept): the busiest spots of each place, so no single city crowds out the others
def sightings(since):
    """Real police seen by Scout: friends' cop reports + police the camera AI confirmed on traffic cameras (Supabase).
    Few, but they are the actual thing we try to predict, so each counts like several crashes (see build)."""
    import os
    base, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not (base and key):
        raise RuntimeError("no Supabase secrets")
    hd = {"apikey": key, "Authorization": f"Bearer {key}", "Accept": "application/json"}
    tz, out = ZoneInfo("America/New_York"), []
    for path in (f"reports?select=lat,lon,street,created_at&created_at=gte.{since.isoformat()}&limit=50000",
                 f"cam_ai?select=lat,lon,name,at&verdict=eq.police&conf=gte.55&at=gte.{since.isoformat()}&limit=50000"):
        req = urllib.request.Request(f"{base}/rest/v1/{path}", headers=hd)
        with urllib.request.urlopen(req, timeout=60) as r:
            for x in json.load(r):
                t = x.get("created_at") or x.get("at")
                if x.get("lat") is None or not t:
                    continue
                d = dt.datetime.fromisoformat(t.replace("Z", "+00:00")).astimezone(tz)
                out.append((float(x["lat"]), float(x["lon"]), d.hour, d.weekday() >= 5, 3, (x.get("street") or x.get("name") or "")[:60], "", d.date().isoformat()))
    return out


SOURCES = [("Police seen", sightings, 2000), ("Indianapolis", indy, 3000), ("NYC", nyc, 3500), ("New York State", nystate, 5000), ("Chicago", chicago, 3000),
           ("Austin", austin, 1500), ("San Francisco", sanfran, 1200), ("Montgomery Co MD", montgomery, 1500), ("Washington DC", washdc, 1500),
           ("Montgomery Co MD stops", mdstops, 1500), ("NYPD vehicle stops", nypdstops, 2500), ("San Francisco stops", sfstops, 1200)]


def build(rows):
    """rows: (lat, lon, hour, weekend, citations, street, city, day, days_ago, span_months).
    days_ago / span_months are relative to that city's newest record (city data is published with a delay)."""
    cells = {}
    for lat, lon, hr, weekend, cites, street, city, day, ago, span in rows:
        k = (round(lat / CELL), round(lon / CELL))
        c = cells.get(k)
        if not c:
            c = cells[k] = {"lat": 0.0, "lon": 0.0, "n": 0, "w": 0.0, "wk": [0] * 24, "we": [0] * 24, "names": {}, "n30": 0, "n7": 0, "span": span}
        # recent crashes count more (police patterns shift: new speed traps, construction, a new shift plan). Half-life ~4 months.
        # Real police sightings (cites == 3 from sightings()) count like 6 crashes.
        # Police traffic stops (cites == 4) are direct evidence too: like 3 crashes.
        wgt = (0.4 + 1.2 * 0.5 ** (max(0, ago) / 120)) * (6 if city == "" and cites == 3 else 3 if cites == 4 else 1)
        (c["we"] if weekend else c["wk"])[hr] += wgt
        c["n"] += 1
        c["n30"] += ago < 30
        c["n7"] += ago < 7
        c["lat"] += lat
        c["lon"] += lon
        c["w"] += 0.35 + min(cites, 3) * 0.15          # a crash where tickets were written counts a bit more
        if street:
            nm = f"{street}|{city}"
            c["names"][nm] = c["names"].get(nm, 0) + 1
    out = []
    for c in cells.values():
        if c["n"] < 2 and not (c["span"] and sum(c["wk"]) + sum(c["we"]) >= 3):   # one-off crash: not a pattern (one real sighting is kept)
            continue
        street, city = (max(c["names"].items(), key=lambda kv: kv[1])[0].split("|", 1) if c["names"] else ("", ""))
        pm = c["n"] / max(1.0, c["span"])                      # average reports per month at this spot
        out.append([round(c["lat"] / c["n"], 5), round(c["lon"] / c["n"], 5), street, city, [round(v, 1) for v in c["wk"]], [round(v, 1) for v in c["we"]], round(c["w"] / c["n"], 2),
                    [round(pm, 2), c["n30"], c["n7"]]])
    out.sort(key=lambda c: -(sum(c[4]) + sum(c[5])))
    return out


def evaluate(rows, sight, top=0.05, hold=28):
    """How good the predictions are, measured honestly: build the model WITHOUT the last 4 weeks, then check what share of
    those 4 weeks' crashes (and real police sightings) fall in the model's top 5% of spots for that hour of that kind of day.
    Picking spots at random would score 5%: the 'lift' is how many times better than random the predictions are."""
    train = [r for r in rows if r[8] >= hold]
    test = [r for r in rows if r[8] < hold]
    if len(train) < 1000:
        return None
    cells = {}
    for lat, lon, hr, weekend, cites, street, city, day, ago, span in train:
        k = (round(lat / CELL), round(lon / CELL))
        a = cells.get(k)
        if a is None:
            a = cells[k] = [0.0] * 48
        a[hr + (24 if weekend else 0)] += 0.4 + 1.2 * 0.5 ** ((ago - hold) / 120)
    keys = list(cells)
    thr = {}                                              # score a spot needs, per hour slot, to be in the top 5%
    for slot in range(48):
        h, we = slot % 24, slot >= 24
        sc = sorted((sum(cells[k][(h + d) % 24 + (24 if we else 0)] for d in (-1, 0, 1)) for k in keys), reverse=True)
        thr[slot] = sc[max(0, int(len(sc) * top) - 1)] if sc else 0

    def hit(lat, lon, hr, weekend):
        a = cells.get((round(lat / CELL), round(lon / CELL)))
        if not a:
            return False
        v = sum(a[(hr + d) % 24 + (24 if weekend else 0)] for d in (-1, 0, 1))
        return v > 0 and v >= thr[hr + (24 if weekend else 0)]
    out = {"top_share": top, "held_out_days": hold, "spots": len(keys)}
    if test:
        h = sum(hit(r[0], r[1], r[2], r[3]) for r in test)
        out["crash"] = {"n": len(test), "hit": round(h / len(test), 3), "lift": round(h / len(test) / top, 2)}
    if sight:
        h = sum(hit(r[0], r[1], r[2], r[3]) for r in sight)
        out["police"] = {"n": len(sight), "hit": round(h / len(sight), 3), "lift": round(h / len(sight) / top, 2)}
    return out


def run():
    """Download every source, rebuild hotspots.json. Returns a status line; one city failing doesn't stop the others."""
    since = dt.date.today() - dt.timedelta(days=DAYS)
    rows, parts, errors, cells, sight_rows, stop_rows = [], [], [], [], [], []
    try:                                                  # the last published file: fallback for a source that fails today
        prev = json.loads(HOT.read_text()).get("cells") or []
    except (OSError, ValueError):
        prev = []
    for name, fn, cap in SOURCES:
        DEADLINE[0] = time.monotonic() + (2 * BUDGET if fn is nystate and not MARKS.exists() else BUDGET)   # first marker download gets extra time
        try:
            r = fn(since)
            days = [dt.date.fromisoformat(x[7]) for x in r if x[7]]
            new, old = (max(days), min(days)) if days else (dt.date.today(), dt.date.today() - dt.timedelta(days=DAYS))
            span = max(1.0, (new - old).days / 30.44)            # months of data this city actually has
            rr = [(*x, (new - dt.date.fromisoformat(x[7])).days if x[7] else 999, span) for x in r]
            cc = [c + [name] for c in build(rr)[:cap]]           # busiest spots first; last field = which source
            if fn in (mdstops, nypdstops, sfstops):
                stop_rows += [x for x in rr if x[8] < 28]      # the last 4 weeks of stops also test the police predictions
            if fn is not sightings:
                rows += rr
            else:
                sight_rows = rr
            cells += cc
            parts.append(f"{name} {len(r):,} {'stops' if fn in (mdstops, nypdstops, sfstops) else 'reports' if fn is sightings else 'crashes'} → {len(cc):,} spots")
        except Exception as e:                           # keep going with the other cities, and keep this one's last good spots
            kept = [c for c in prev if len(c) > 8 and c[8] == name]
            cells += kept
            errors.append(f"{name}: {str(e)[:140] or e.__class__.__name__}" + (f" (kept {len(kept):,} spots from last time)" if kept else ""))
    if not cells:
        raise RuntimeError("no crash data: " + "; ".join(errors))
    now = int(time.time() * 1000)
    first = min((r[7] for r in rows if r[7]), default="")
    since_ms = int(dt.datetime.fromisoformat(first).timestamp() * 1000) if first else now
    DATA.mkdir(exist_ok=True)
    save(HOT, {"updated": now, "total": len(rows), "since": since_ms, "cell": CELL, "source": "crashes",
               "fields": ["lat", "lon", "street", "city", "weekday_by_hour", "weekend_by_hour", "avg_weight", "per_month,last_30_days,last_7_days", "source"],
               "cells": cells})
    try:                                                  # the accuracy check, kept with its history for the admin page
        ev = evaluate(rows, sight_rows + stop_rows)
        if ev:
            ev["at"] = now
            ef = DATA / "pred_eval.json"
            try:
                hist = json.loads(ef.read_text()).get("history", [])
            except (OSError, ValueError):
                hist = []
            hist = (hist + [{k: ev[k] for k in ("at", "crash", "police") if k in ev}])[-120:]
            save(ef, {**ev, "history": hist})
            parts.append(f"accuracy: crashes {ev.get('crash', {}).get('lift')}x random, police {ev.get('police', {}).get('lift')}x")
    except Exception as e:
        errors.append(f"accuracy check: {str(e)[:100]}")
    msg = f"crash data: {', '.join(parts)} · {len(cells):,} hotspots"
    return msg + (f" · failed: {'; '.join(errors)}" if errors else "")


if __name__ == "__main__":
    print(run())
