import json, sys, time, collections
sys.path.insert(0, "logger")
import trafficcams as T
for n in ["kandrive", "illinois", "lawrence"]:
    r = [c for c in getattr(T, n)() if c]
    print("CAM", n, len(r), "kcscout", sum(1 for c in r if "kcscout" in c[3]), r[:1])
