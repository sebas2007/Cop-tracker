"""Scout: keep the car list (makes, models, versions, MPG) on our own Supabase server (table epa_cars, setup41.sql).

Downloads the EPA's full vehicle file from fueleconomy.gov (one zip, every car since 1984) and saves it into epa_cars,
so adding a car in Scout never depends on fueleconomy.gov being up. Runs daily from .github/workflows/cars.yml but only
refreshes when the saved list is 30+ days old (or empty, or FORCE=1). If the EPA site is down or the file looks wrong,
nothing is changed: the old list stays and the next day's run tries again.
Secrets: SUPABASE_URL, SUPABASE_SERVICE_KEY (the secret / service_role key).
"""
import csv, io, json, os, sys, time, urllib.request, zipfile
from datetime import datetime, timezone

EPA_ZIP = "https://www.fueleconomy.gov/feg/epadata/vehicles.csv.zip"
DAYS = 30
BASE = os.environ.get("SUPABASE_URL", "").rstrip("/")
KEY = os.environ.get("SUPABASE_SERVICE_KEY", "")
HD = {"apikey": KEY, "Authorization": f"Bearer {KEY}", "Content-Type": "application/json"}


def sb(method, path, body=None, prefer=""):
    h = dict(HD, **({"Prefer": prefer} if prefer else {}))
    req = urllib.request.Request(BASE + "/rest/v1/" + path, data=None if body is None else json.dumps(body).encode(), headers=h, method=method)
    with urllib.request.urlopen(req, timeout=60) as r:
        t = r.read()
        return json.loads(t) if t else None


def num(v):
    try:
        n = float(v)
        return n if n > 0 else None
    except (TypeError, ValueError):
        return None


def version(r):                       # the same kind of text the EPA's own menu shows: "Auto (S8), 6 cyl, 3.6 L, Turbo"
    p = [r.get("trany", "").strip() or "Unknown transmission"]
    cyl, dis = num(r.get("cylinders")), num(r.get("displ"))
    if cyl: p.append(f"{int(cyl)} cyl")
    if dis: p.append(f"{dis:g} L")
    if r.get("tCharger", "").strip(): p.append("Turbo")
    if r.get("sCharger", "").strip(): p.append("Supercharger")
    d = r.get("eng_dscr", "").strip()
    if d and len(d) <= 24: p.append(d)
    return ", ".join(p)


def rows_from(zbytes):
    z = zipfile.ZipFile(io.BytesIO(zbytes))
    name = next(n for n in z.namelist() if n.lower().endswith(".csv"))
    out, seen = [], {}
    for r in csv.DictReader(io.TextIOWrapper(z.open(name), encoding="utf-8", errors="replace")):
        try: vid, yr = int(r["id"]), int(r["year"])
        except (KeyError, ValueError): continue
        ev = r.get("atvType") == "EV" or r.get("fuelType1") == "Electricity"
        opt = version(r)
        k = (yr, r["make"], r["model"], opt)                     # two versions that read the same: add the drive to tell them apart
        if k in seen: opt += ", " + (r.get("drive") or str(vid))
        seen[k] = 1
        out.append({"id": vid, "year": yr, "make": r["make"].strip(), "model": r["model"].strip(), "opt": opt,
                    "city": num(r.get("city08")), "hwy": num(r.get("highway08")), "comb": num(r.get("comb08")),
                    "fuel": "Electricity" if ev else (r.get("fuelType1") or r.get("fuelType") or "Regular Gasoline"),
                    "ev": ev, "phev": r.get("atvType") == "Plug-in Hybrid", "range": num(r.get("range")) or num(r.get("rangeA")),
                    "kwh100": num(r.get("combE")), "vclass": r.get("VClass", "")})
    return out


def main():
    if not BASE or not KEY: sys.exit("SUPABASE_URL / SUPABASE_SERVICE_KEY missing")
    meta = sb("GET", "epa_meta?k=eq.cars&select=at,n") or []
    if meta and os.environ.get("FORCE") != "1":
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(meta[0]["at"].replace("Z", "+00:00"))).days
        if age < DAYS: print(f"car list is {age} days old ({meta[0]['n']} cars): nothing to do"); return
    try:
        req = urllib.request.Request(EPA_ZIP, headers={"User-Agent": "Scout-car-list/1.0 (+github actions)"})
        with urllib.request.urlopen(req, timeout=120) as r: data = r.read()
        rows = rows_from(data)
    except Exception as e:            # EPA down or file changed: keep the old list, try again tomorrow
        print(f"::warning::couldn't get the EPA car file ({e}); the saved list stays as it is"); return
    if len(rows) < 30000:
        print(f"::warning::EPA file had only {len(rows)} cars, looks wrong; the saved list stays as it is"); return
    for i in range(0, len(rows), 2000):
        for t in range(3):
            try: sb("POST", "epa_cars?on_conflict=id", rows[i:i + 2000], "resolution=merge-duplicates,return=minimal"); break
            except Exception as e:
                if t == 2: raise
                print("retrying batch", i, e); time.sleep(5)
    sb("POST", "epa_meta?on_conflict=k", [{"k": "cars", "at": datetime.now(timezone.utc).isoformat(), "n": len(rows)}], "resolution=merge-duplicates,return=minimal")
    print(f"saved {len(rows)} cars ({min(r['year'] for r in rows)}–{max(r['year'] for r in rows)})")


if __name__ == "__main__":
    main()
