import sys, json
sys.path.insert(0, "logger")
import trafficcams as T
print("BUILD", T.build())
d = json.load(open("logger/data/tc/index.json")); print("ERRORS", d["errors"], "NOKEY", d["no_key"])
import glob
kc = [c for f in glob.glob("logger/data/tc/*_*.json") for c in json.load(open(f)) if 38.7 < c[0] < 39.5 and -95.1 < c[1] < -94.2]
import collections; print("KC", len(kc), collections.Counter(c[5] for c in kc))
