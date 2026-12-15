import json, sys, time, urllib.request, collections
sys.path.insert(0, "logger")
import trafficcams as T
names = ["kandrive","modot","illinois","iowa","florida","michigan","maryland","south_carolina","austin","arlington","lawrence"]
fns = [(n, getattr(T, n)) for n in names] + [("sd", lambda: T.atis_sites("sd","South Dakota DOT")), ("mt", lambda: T.atis_sites("mt","Montana DOT"))]
for n, fn in fns:
    t = time.time()
    try:
        r = [c for c in fn() if c]
        print("CAM", n, len(r), "video", sum(1 for c in r if c[4]), f"{time.time()-t:.1f}s", r[:2])
    except Exception as e:
        print("CAM", n, "FAIL", repr(e)[:200])
req = urllib.request.Request("https://data.transportation.gov/resource/69qe-yiui.json?$limit=500", headers={"User-Agent": "probe"})
for r in json.loads(urllib.request.urlopen(req, timeout=60).read()):
    if r.get("needapikey"): continue
    print("WZURL", r.get("feedname"), r.get("state"), (r.get("url") or {}).get("url"))
