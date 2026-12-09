#!/usr/bin/env python3
"""Official open crash data -> hotspots.json for the app's Predict tab.

Police respond to every crash report, so a year of crash locations by hour shows
where (and when) police are most often on the road. Each city publishes its own
data, so every source below covers one area; add more cities to SOURCES.
Your friends' own cop reports (Supabase) cover everywhere else and are merged in the app.

Sources (free, public, made to be queried):
  Indianapolis  IMPD crash reports  gis.indy.gov (ArcGIS)
  New York City NYPD collisions     data.cityofnewyork.us (Socrata)
"""
import datetime as dt
import json
import time
import urllib.parse
import urllib.request

from fetch import DATA, HOT, save

DAYS = 365                 # a year of crashes: enough for solid hour-by-hour patterns
CELL = 0.004               # same ~400 m grid the app uses
UA = {"User-Agent": "LI-Heat-hotspots/1.0 (personal open-data project)", "Accept": "application/json"}

INDY = "https://gis.indy.gov/server/rest/services/IMPD/IMPD_Crash_Public/FeatureServer/0/query"
NYC = "https://data.cityofnewyork.us/resource/h9gi-nx95.json"


def get(url, params, timeout=90):
    req = urllib.request.Request(url + "?" + urllib.parse.urlencode(params), headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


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
                      "$order": "collision_id", "$limit": 50000, "$offset": off})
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
        if len(j) < 50000:
            break
        off += 50000
        time.sleep(0.5)
    return rows


SOURCES = [("Indianapolis", indy), ("NYC", nyc)]


def build(rows):
    """rows: (lat, lon, hour, weekend, citations, street, city, day, days_ago, span_months).
    days_ago / span_months are relative to that city's newest record (city data is published with a delay)."""
    cells = {}
    for lat, lon, hr, weekend, cites, street, city, day, ago, span in rows:
        k = (round(lat / CELL), round(lon / CELL))
        c = cells.get(k)
        if not c:
            c = cells[k] = {"lat": 0.0, "lon": 0.0, "n": 0, "w": 0.0, "wk": [0] * 24, "we": [0] * 24, "names": {}, "n30": 0, "n7": 0, "span": span}
        (c["we"] if weekend else c["wk"])[hr] += 1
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
        if c["n"] < 2:                                   # one-off crash: not a pattern
            continue
        street, city = (max(c["names"].items(), key=lambda kv: kv[1])[0].split("|", 1) if c["names"] else ("", ""))
        pm = c["n"] / max(1.0, c["span"])                      # average reports per month at this spot
        out.append([round(c["lat"] / c["n"], 5), round(c["lon"] / c["n"], 5), street, city, c["wk"], c["we"], round(c["w"] / c["n"], 2),
                    [round(pm, 2), c["n30"], c["n7"]]])
    out.sort(key=lambda c: -(sum(c[4]) + sum(c[5])))
    return out


def run():
    """Download every source, rebuild hotspots.json. Returns a status line; one city failing doesn't stop the others."""
    since = dt.date.today() - dt.timedelta(days=DAYS)
    rows, parts, errors = [], [], []
    for name, fn in SOURCES:
        try:
            r = fn(since)
            days = [dt.date.fromisoformat(x[7]) for x in r if x[7]]
            new, old = (max(days), min(days)) if days else (dt.date.today(), dt.date.today() - dt.timedelta(days=DAYS))
            span = max(1.0, (new - old).days / 30.44)            # months of data this city actually has
            rows += [(*x, (new - dt.date.fromisoformat(x[7])).days if x[7] else 999, span) for x in r]
            parts.append(f"{name} {len(r):,}")
        except Exception as e:                           # keep going with the other cities
            errors.append(f"{name}: {str(e)[:120] or e.__class__.__name__}")
    if not rows:
        raise RuntimeError("no crash data: " + "; ".join(errors))
    now = int(time.time() * 1000)
    first = min(r[7] for r in rows if r[7]) if any(r[7] for r in rows) else ""
    since_ms = int(dt.datetime.fromisoformat(first).timestamp() * 1000) if first else now
    DATA.mkdir(exist_ok=True)
    cells = build(rows)
    save(HOT, {"updated": now, "total": len(rows), "since": since_ms, "cell": CELL, "source": "crashes",
               "fields": ["lat", "lon", "street", "city", "weekday_by_hour", "weekend_by_hour", "avg_weight", "per_month,last_30_days,last_7_days"],
               "cells": cells})
    msg = f"crash data: {', '.join(parts)} · {len(cells):,} hotspots"
    return msg + (f" · failed: {'; '.join(errors)}" if errors else "")


if __name__ == "__main__":
    print(run())
