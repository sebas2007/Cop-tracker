import json, urllib.request, collections
UA = {"User-Agent": "LI-Heat-cameras/1.0 (personal traffic map)", "Accept": "application/json, */*"}
def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return r.read(), r.headers
def keys(o, p="", out=None, depth=0):
    out = out if out is not None else collections.Counter()
    if isinstance(o, dict):
        for k, v in o.items(): out[p + "/" + k] += 1; keys(v, p + "/" + k, out, depth + 1)
    elif isinstance(o, list):
        for v in o[:3]: keys(v, p + "[]", out, depth + 1)
    return out
b, h = get("https://ks.carsprogram.org/carsapi_v1/api/events")
d = json.loads(b)
k = collections.Counter()
for e in d: keys(e, "", k)
for kk, n in sorted(k.items()):
    if any(w in kk.lower() for w in ("loc", "lat", "lon", "geo", "coord", "point", "road", "link", "route", "direction", "lane", "kind", "categ", "time", "status")): print(n, kk)
acc = [e for e in d if str(e.get("event-id", "")).startswith("KCSCOUT")]
print("KCSCOUT", len(acc))
if acc:
    e = acc[0]; det = e["details"][0]
    print(json.dumps({kk: v for kk, v in det.items() if kk not in ("source",)})[:4000])
for st in ("in", "mn", "ma"):
    try:
        b, h = get(f"https://{st}.carsprogram.org/carsapi_v1/api/events"); print(st, len(b), h.get("content-encoding"))
    except Exception as ex: print(st, ex)
reg = json.loads(get("https://data.transportation.gov/resource/69qe-yiui.json?$limit=500")[0])
for r in reg:
    if r.get("needapikey") or r.get("feedname") in ("CivicLink_CrewCast", "pbs", "quebec"): continue
    u = (r.get("url") or {}).get("url")
    try:
        b, h = get(u); j = json.loads(b); f = j.get("features") or []
        print("WZDX", r["feedname"], r["state"], len(b) // 1000, "KB", len(f), collections.Counter((x.get("properties", {}).get("core_details") or {}).get("event_type") for x in f).most_common(3), collections.Counter(x.get("geometry", {}).get("type") for x in f).most_common(3))
    except Exception as ex: print("WZDX", r["feedname"], "FAIL", str(ex)[:80])
