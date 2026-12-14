#!/usr/bin/env python3
"""Fly mode's flight tracker: what could change your route right now. Runs every 15 minutes on GitHub's servers (free).

  nas.json  {"t": unix time,
             "prog": [{"a": "BOS", "k": "GS"|"GDP"|"DLY"|"CLSD"|"AFP"|"OTHER", "r": reason, "d": detail}],   FAA NAS Status
             "sig":  [{"id": "23E", "poly": [[lat, lon], ...], "top": ft or null, "to": unix time, "x": raw text}],  convective SIGMETs
             "err":  {source: message}}                                                                          what couldn't be read

Sources (free, no key): nasstatus.faa.gov (ground stops, ground delay programs, delays, closures) and aviationweather.gov
(convective SIGMETs: active thunderstorm areas). Usage: python logger/nas_build.py <out dir>
"""
import json, os, re, sys, time, urllib.request, xml.etree.ElementTree as ET
from datetime import datetime, timezone

OUT = sys.argv[1] if len(sys.argv) > 1 else "pub"
UA = {"User-Agent": "Scout/1.0 (personal hobby app; github.com/sebas2007/Cop-tracker)"}


def get(url, timeout=30):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def txt(e, tag):
    x = e.find(tag)
    return (x.text or "").strip() if x is not None and x.text else ""


def nas():
    root = ET.fromstring(get("https://nasstatus.faa.gov/api/airport-status-information"))
    out = []
    for dt in root.iter("Delay_type"):
        name = txt(dt, "Name").lower()
        for e in dt.iter():
            a = txt(e, "ARPT")
            if not a or e.tag in ("Delay_type",):
                continue
            if e.tag == "Program":                       # ground stop
                out.append({"a": a, "k": "GS", "r": txt(e, "Reason"), "d": ("until " + txt(e, "End_Time")) if txt(e, "End_Time") else ""})
            elif e.tag == "Ground_Delay":
                d = " · ".join(x for x in ["average " + txt(e, "Avg") if txt(e, "Avg") else "", "up to " + txt(e, "Max") if txt(e, "Max") else ""] if x)
                out.append({"a": a, "k": "GDP", "r": txt(e, "Reason"), "d": d})
            elif e.tag == "Delay":
                parts = []
                for ad in e.findall("Arrival_Departure"):
                    kind = (ad.get("Type") or "").lower()
                    rng = "–".join(x for x in [txt(ad, "Min"), txt(ad, "Max")] if x)
                    tr = txt(ad, "Trend")
                    parts.append(f"{kind} delays {rng}".strip() + (f", {tr.lower()}" if tr else ""))
                out.append({"a": a, "k": "DLY", "r": txt(e, "Reason"), "d": " · ".join(parts)})
            elif e.tag == "Airport" and "closure" in name:
                out.append({"a": a, "k": "CLSD", "r": txt(e, "Reason")[:160], "d": ("reopens " + txt(e, "Reopen")) if txt(e, "Reopen") else ""})
            elif e.tag not in ("Program", "Ground_Delay", "Delay", "Airport") and e.find("ARPT") is not None and "airspace" in name:
                out.append({"a": a, "k": "AFP", "r": txt(e, "Reason"), "d": ""})
    seen, uniq = set(), []
    for p in out:
        k = (p["a"], p["k"], p["r"], p["d"])
        if k not in seen:
            seen.add(k); uniq.append(p)
    return uniq


def tnum(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return int(v / 1000 if v > 1e12 else v)
    try:
        return int(datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp())
    except Exception:
        return None


def sigmets():
    raw = json.loads(get("https://aviationweather.gov/api/data/airsigmet?format=json") or b"[]")
    out = []
    for s in raw if isinstance(raw, list) else []:
        hz = str(s.get("hazard") or "").upper()
        body = str(s.get("rawAirSigmet") or "")
        if "CONV" not in hz and "CONVECTIVE SIGMET" not in body.upper():
            continue
        pts = s.get("coords") or []
        poly = [[round(float(p["lat"]), 3), round(float(p["lon"]), 3)] for p in pts if isinstance(p, dict) and p.get("lat") is not None]
        if len(poly) < 3:
            continue
        sid = str(s.get("seriesId") or s.get("airSigmetId") or "")
        m = re.search(r"CONVECTIVE SIGMET\s+(\d+[EWC])", body)
        if m:
            sid = m.group(1)
        top = s.get("altitudeHi1") or s.get("altitudeHi2")
        try:
            top = int(top)
        except Exception:
            m = re.search(r"TOPS (?:TO|ABV) FL(\d{3})", body)
            top = int(m.group(1)) * 100 if m else None
        out.append({"id": sid, "poly": poly, "top": top, "to": tnum(s.get("validTimeTo")), "x": re.sub(r"\s+", " ", body)[:400]})
    return out


def main():
    res = {"t": int(time.time()), "prog": [], "sig": [], "err": {}}
    for key, fn in (("prog", nas), ("sig", sigmets)):
        try:
            res[key] = fn()
        except Exception as e:                           # one source down never blocks the other
            res["err"][key] = f"{type(e).__name__}: {e}"[:200]
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "nas.json"), "w") as f:
        json.dump(res, f, separators=(",", ":"))
    print(f"programs {len(res['prog'])}, convective SIGMETs {len(res['sig'])}, errors {res['err']}")
    for p in res["prog"][:12]:
        print("  ", p)
    for s in res["sig"][:5]:
        print("  ", s["id"], s["top"], len(s["poly"]), "points")


if __name__ == "__main__":
    main()
