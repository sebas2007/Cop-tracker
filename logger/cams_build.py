"""Official camera locations for New York, worked out from public records instead of volunteers' map tags.

NYC: the city doesn't publish where its school-zone speed cameras and red-light cameras are, but every camera ticket
(NYC Open Data, "Parking Violations Issued - Fiscal Year ...", violation codes 36 = school zone speed camera,
7 = red light camera) names the spot it was taken at, like "SB GRAND CONCOURSE @ E 167TH ST". Grouping the tickets of
the last few months by spot gives every camera that is actually issuing tickets, its direction, and when it last did.
Each spot is placed on the map where its two streets cross in OpenStreetMap.

Long Island: Nassau County's red-light camera intersections (a published list; the county no longer posts it, so it's
marked as "reported"). Suffolk County's red-light program ended 1 Dec 2024, so there are none there.

Writes OUT/ny.json: {t, data_to, n, c: [[lat, lon, kind("speed"|"red"), dir_deg|-1, last_ticket, tickets, src, label]]}.
Runs weekly on GitHub (cams.yml). Usage: python cams_build.py OUT_DIR
"""
import json, math, os, re, sys, time, urllib.parse, urllib.request
from collections import defaultdict
from datetime import date, datetime, timedelta

OUT = sys.argv[1] if len(sys.argv) > 1 else "pub"
UA = {"User-Agent": "Scout camera map builder (GitHub Actions; weekly)"}
MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
           "https://overpass.private.coffee/api/interpreter"]
SODA = "https://data.cityofnewyork.us/resource/"
DAYS = int(os.environ.get("DAYS", 150))           # tickets from the last ~5 months
ACTIVE = int(os.environ.get("ACTIVE", 60))        # a camera with no ticket in the last 60 days of data is left out

NYC_BB = (40.49, -74.27, 40.92, -73.68)
NASSAU_BB = (40.54, -73.77, 40.90, -73.42)
BORO = {  # ticket county code → rough borough box (s, w, n, e)
    "MN": (40.68, -74.03, 40.88, -73.90), "NY": (40.68, -74.03, 40.88, -73.90),
    "BX": (40.78, -73.94, 40.92, -73.74),
    "BK": (40.56, -74.05, 40.74, -73.83), "K": (40.56, -74.05, 40.74, -73.83),
    "QN": (40.53, -73.97, 40.81, -73.69), "Q": (40.53, -73.97, 40.81, -73.69), "QNS": (40.53, -73.97, 40.81, -73.69),
    "ST": (40.49, -74.26, 40.66, -74.04), "R": (40.49, -74.26, 40.66, -74.04), "RICH": (40.49, -74.26, 40.66, -74.04),
}
DIRS = {"N": 0, "NB": 0, "E": 90, "EB": 90, "S": 180, "SB": 180, "W": 270, "WB": 270}

NASSAU_RLC = """I.U. Willets Road / Willis Avenue
I.U. Willets Road / Roslyn Road
Atlantic Avenue / Grand Avenue
Grand Avenue / Seaman Avenue
Grand Avenue / Stanton Avenue
Grand Avenue / DeMott Avenue
Bayville Avenue / Ludlam Avenue
Jerusalem Avenue / Newbridge Road
Bellmore Avenue / Newbridge Road
Bellmore Avenue / Beltagh Avenue
Bellmore Avenue / Jerusalem Avenue
Jerusalem Avenue / Bellmore Road
Central Avenue / Stewart Avenue
Central Avenue / Broadway
Stewart Avenue / Cherry Avenue
Glen Cove Road / Old Country Road
Glen Cove Road / Westbury Avenue
Peninsula Boulevard / Rockaway Turnpike
Charles Lindbergh Boulevard / Earle Ovington Boulevard
Stewart Avenue / Merchants Concourse
Merrick Avenue / Front Street
East Meadow Avenue / Front Street
Atlantic Avenue / Ocean Avenue
Atlantic Avenue / Main Street
Elmont Road / Dutch Broadway
Elmont Road / Linden Boulevard
New Hyde Park Road / Tulip Avenue
Franklin Avenue / Corona Avenue
Glen Cove Road / Glen Head Road
Middle Neck Road / Great Neck Road
Cutter Mill Road / Great Neck Road
Glen Cove Road / Helen Street
Herricks Road / Shelter Rock Road
Old Country Road / South Oyster Bay Road
Old Country Road / Levittown Parkway
Old Country Road / Jerusalem Avenue
Old Country Road / Division Avenue
Nassau Expressway / Bay Boulevard
Nassau Expressway / Burnside Avenue
Loring Road / North Jerusalem Road
Lido Boulevard / Greenway Road
Lido Boulevard / Loop Parkway
Carmans Road / Louden Street
Broadway / Clark Boulevard
Mineola Boulevard / Franklin Avenue
Roslyn Road / Old Country Road
Long Beach Road / Mott Street
Long Beach Road / Daly Boulevard
Jackson Avenue / Convent Road
Uniondale Avenue / Front Street
Uniondale Avenue / Nassau Road
Post Avenue / Old Country Road
Old Country Road / School Street
Woodmere Boulevard / Peninsula Boulevard"""


def get(url, data=None, timeout=300):
    req = urllib.request.Request(url, data=data, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def getj(url, data=None, timeout=300, tries=3):
    for i in range(tries):
        try: return json.loads(get(url, data, timeout))
        except Exception as e:
            print("  retry", i + 1, url[:90], e, flush=True); time.sleep(20 * (i + 1))
    raise RuntimeError("failed " + url[:120])


# ---------------- street names: tickets ("W 192ND ST", "FRANCIS LEWIS BLV") and OSM ("West 192nd Street") → one form
WORDS = {"STREET": "ST", "STR": "ST", "AVENUE": "AVE", "AV": "AVE", "AVEN": "AVE", "BOULEVARD": "BLVD", "BLV": "BLVD", "BL": "BLVD",
         "BOULV": "BLVD", "ROAD": "RD", "PARKWAY": "PKWY", "PKY": "PKWY", "PKWAY": "PKWY", "EXPRESSWAY": "EXPY", "EXPWY": "EXPY",
         "EXWY": "EXPY", "EXP": "EXPY", "PLACE": "PL", "DRIVE": "DR", "LANE": "LN", "TERRACE": "TER", "TERR": "TER", "COURT": "CT",
         "HIGHWAY": "HWY", "TURNPIKE": "TPKE", "TPK": "TPKE", "FREEWAY": "FWY", "SQUARE": "SQ", "WEST": "W", "EAST": "E",
         "NORTH": "N", "SOUTH": "S", "SAINT": "ST", "MOUNT": "MT", "FORT": "FT", "CONCOURSE": "CONC", "CONCRS": "CONC",
         "CRESCENT": "CRES", "CIRCLE": "CIR", "BRIDGE": "BR", "PLAZA": "PLZ", "THE": "", "OF": "", "AMERICAS": "6", "WALK": "WK"}
ORD = re.compile(r"^(\d+)(ST|ND|RD|TH)$")


ORDW = {"FIRST": "1", "SECOND": "2", "THIRD": "3", "FOURTH": "4", "FIFTH": "5", "SIXTH": "6", "SEVENTH": "7", "EIGHTH": "8",
        "NINTH": "9", "TENTH": "10", "ELEVENTH": "11", "TWELFTH": "12"}


def norm(s):
    s = re.sub(r"[^A-Z0-9 ]", " ", s.upper().replace("'", "").replace(".", ""))
    s = re.sub(r"\b([NSEW])(\d)", r"\1 \2", s)                     # "W102ND ST" → "W 102ND ST"
    s = re.sub(r"^([NSEW] \d+(?:ST|ND|RD|TH)?)$", r"\1 ST", s.strip())   # "W 112" (cut short) → "W 112 ST"
    out = []
    for w in s.split():
        m = ORD.match(w)
        if m: w = m.group(1)
        w = ORDW.get(w, WORDS.get(w, w))
        if w: out.append(w)
    if out[:2] == ["AVE", "6"] or out[:2] == ["6", "AVE"]: out = ["6", "AVE"]
    return " ".join(out)


DIR_RE = re.compile(r"\(\s*([NSEW])\s*/\s*B\s*\)|^\s*([NSEW]B)\b|\b([NSEW])/B\b")


def parse(street, cross):
    """'SB WILDER AVE @ AMBE' + 'R ST' → ('WILDER AVE', 'AMBER ST', 180)"""
    a, b = street or "", cross or ""
    # the city's form splits one 40-character text into two 20-character fields, sometimes mid-word
    full = a + b if len(a) >= 20 else a + " " + b
    full = re.sub(r"@\s*B (\d)", r"@ BEACH \1", full)                                 # "@ B 108TH ST" = Beach 108th St
    full = re.sub(r"(\d+(?:ST|ND|RD|TH))(ST|AVE|RD|PL|DR|BLVD|LN|TER|CT)\b", r"\1 \2", full)   # "220THST" → "220TH ST"
    d = None; m = DIR_RE.search(full)
    if m: d = DIRS.get((m.group(1) or m.group(2) or m.group(3) or "").replace("B", "") or "", None)
    full = DIR_RE.sub(" ", full)
    if "@" not in full: return None
    x, y = full.split("@", 1)
    x, y = norm(x), norm(y.split("@")[0])
    if not x or not y: return None
    return x, y, d


# ---------------- OpenStreetMap streets → where two named streets meet
PBF = os.environ.get("PBF", "ny-roads.osm.pbf")      # cams.yml cuts this out of Geofabrik's New York file (Overpass is too slow for a whole city)
_ALL = None


def osm_all():
    """every named road in NYC + Nassau: node coordinates, and street name → the nodes along it"""
    global _ALL
    if _ALL: return _ALL
    import osmium
    nodes, names = {}, defaultdict(set)
    hw = re.compile(r"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$")

    class H(osmium.SimpleHandler):
        def way(self, w):
            if not hw.match(w.tags.get("highway", "")) or "name" not in w.tags: return
            ids = []
            for nd in w.nodes:
                if nd.location.valid(): nodes[nd.ref] = (nd.location.lat, nd.location.lon); ids.append(nd.ref)
            for key in ("name", "alt_name", "old_name", "official_name", "short_name", "name:en", "loc_name"):
                for v in (w.tags.get(key) or "").split(";"):
                    v = norm(v)
                    if v: names[v].update(ids); names["~" + v.replace(" ", "")].update(ids)

    H().apply_file(PBF, locations=True)
    print("  streets", len(names), "nodes", len(nodes), flush=True)
    _ALL = (nodes, names)
    return _ALL


def osm_index(bb, n=0):
    return osm_all()


def m_dist(a, b):
    return math.hypot((a[0] - b[0]) * 111320, (a[1] - b[1]) * 111320 * math.cos(a[0] * math.pi / 180))


def street_nodes(names, x):
    if x in names: return names[x]
    if "~" + x.replace(" ", "") in names: return names["~" + x.replace(" ", "")]          # "CROSSBAY BLVD" = "Cross Bay Boulevard"
    if re.match(r"^\d", x):                                                                # "42 ST" in Manhattan = West/East 42nd Street
        v = set().union(*(names.get(p + " " + x, set()) for p in ("W", "E", "N", "S")))
        if v: return v
    if re.match(r"^[NSEW] \d", x) and x[2:] in names: return names[x[2:]]
    if len(x) >= 6:   # tickets cut long names short ("BRONX RIVER PKWY R"): the street that starts the same way
        import bisect
        ks = names.get("_sorted") or names.setdefault("_sorted", sorted(k for k in names if not k.startswith("~") and k != "_sorted"))
        i = bisect.bisect_left(ks, x); c = []
        while i < len(ks) and ks[i].startswith(x) and len(c) < 4: c.append(ks[i]); i += 1
        c += [x[:L] for L in range(len(x) - 3, len(x)) if x[:L] in names and x[:L] not in c]
        if 0 < len(c) <= 3: return set().union(*(names[k] for k in c))
    return set()


def meet(nodes, names, x, y, box):
    A, B = street_nodes(names, x), street_nodes(names, y)
    if not A or not B or x == y: return None
    inb = lambda p: box is None or (box[0] - .01 <= p[0] <= box[2] + .01 and box[1] - .01 <= p[1] <= box[3] + .01)
    pts = [nodes[i] for i in A & B if i in nodes and inb(nodes[i])]
    if not pts:      # divided roads and service roads don't always share a node: the closest pair within 60 m
        g = defaultdict(list)
        for i in B:
            p = nodes.get(i)
            if p and inb(p): g[(round(p[0] * 300), round(p[1] * 300))].append(p)
        best = None
        for i in A:
            p = nodes.get(i)
            if not p or not inb(p): continue
            k = (round(p[0] * 300), round(p[1] * 300))
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for q in g.get((k[0] + dx, k[1] + dy), ()):
                        d = m_dist(p, q)
                        if d < 60 and (best is None or d < best[0]): best = (d, ((p[0] + q[0]) / 2, (p[1] + q[1]) / 2))
        if best: pts = [best[1]]
    if not pts or len(pts) > 40: return None          # 40+ shared points: the "two" streets are really one, not a crossing
    c = (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
    if max(m_dist(c, p) for p in pts) > 400:          # the same two names meet in different places: take the biggest group
        grp = max(([q for q in pts if m_dist(p, q) < 200] for p in pts), key=len)
        if len(grp) < len(pts) / 2 + .5: return None
        c = (sum(p[0] for p in grp) / len(grp), sum(p[1] for p in grp) / len(grp))
    return c


# ---------------- NYC tickets
def fy_datasets():
    u = "https://api.us.socrata.com/api/catalog/v1?" + urllib.parse.urlencode(
        {"domains": "data.cityofnewyork.us", "q": "Parking Violations Issued Fiscal Year", "limit": 60})
    out = []
    for r in getj(u).get("results", []):
        nm = r["resource"]["name"]; m = re.search(r"Parking Violations Issued.*Fiscal Year (\d{4})", nm)
        if m: out.append((int(m.group(1)), r["resource"]["id"]))
    out.sort(reverse=True)
    print("datasets", out[:4], flush=True)
    return out[:2]


def tickets():
    since = (date.today() - timedelta(days=DAYS)).isoformat()
    rows = defaultdict(lambda: [0, ""])
    for fy, ds in fy_datasets():
        q = {"$select": "violation_code,street_name,intersecting_street,violation_county,count(*) as n,max(issue_date) as last",
             "$where": f"violation_code in('7','07','36') AND issue_date >= '{since}T00:00:00'",
             "$group": "violation_code,street_name,intersecting_street,violation_county", "$limit": "100000"}
        try: res = getj(SODA + ds + ".json?" + urllib.parse.urlencode(q), timeout=600)
        except Exception as e: print("  skip", ds, e, flush=True); continue
        print(" ", fy, ds, len(res), "spots", flush=True)
        for r in res:
            k = (r.get("violation_code", "").lstrip("0"), r.get("street_name", ""), r.get("intersecting_street", ""), r.get("violation_county", ""))
            v = rows[k]; v[0] += int(r.get("n") or 0); v[1] = max(v[1], (r.get("last") or "")[:10])
    return rows


def scout_review(nodes, names, a, b):
    """Review-only candidates. No nearest-node guesses or automatic publication."""
    def variants(street):
        base = {street}
        if street.startswith("IU "): base.add("I U "+street[3:])
        return base | {d+" "+v for d in ("N","E","S","W") for v in base}
    candidates = set()
    for x in variants(a):
        for y in variants(b):
            if x == y: continue
            shared = names.get(x,set()) & names.get(y,set())
            for i in shared:
                p = nodes.get(i)
                if p and 40.54 <= p[0] <= 40.91 and -73.77 <= p[1] <= -73.42:
                    candidates.add((round(p[0],6),round(p[1],6)))
    points=sorted(candidates)
    status="unresolved"
    if points:
        status="review" if len(points)<=12 and all(m_dist(points[0],p)<80 for p in points) else "ambiguous"
    return {"status":status,"points":points[:12],"count":len(points)}

def scout_save(doc,review):
    # Run under cams.yml which initializes pub with the previous feed.
    target=os.path.join(OUT,"ny.json")
    previous={}
    if os.path.isfile(target):
        with open(target) as f: previous=json.load(f)
    def labels(feed):
        return {r[7] for r in feed.get("c",[]) if r[6]=="nassau"}
    def nyc(feed):
        return sum(r[6]=="nyc" for r in feed.get("c",[]))
    lost=sorted((labels(previous)-labels(doc)) & set(NASSAU_RLC.splitlines()))
    blocked=bool(lost or not nyc(doc) or nyc(doc)<0.8*nyc(previous) or
                 (previous.get("data_to") or "")>(doc.get("data_to") or ""))
    audit={"publish_blocked":blocked,"lost_seed_labels":lost,"unplaced":review,
           "previous_nyc":nyc(previous),"proposed_nyc":nyc(doc),"generated":doc["t"]}
    def save(path,data):
        tmp=path+".pending"
        try:
            with open(tmp,"w") as f: json.dump(data,f,separators=(",",":"),allow_nan=False)
            os.replace(tmp,path)
        finally:
            if os.path.exists(tmp): os.remove(tmp)
    save(os.path.join(OUT,"ny-coverage.json"),audit)
    if blocked:
        print("::warning::Camera feed regression. Retaining previous ny.json. Review ny-coverage.json.")
        raise RuntimeError("Camera coverage guard")
    save(target,doc)

def main():
    os.makedirs(OUT, exist_ok=True)
    rows = tickets()
    data_to = max((v[1] for v in rows.values()), default="")
    cut = (datetime.fromisoformat(data_to) - timedelta(days=ACTIVE)).date().isoformat() if data_to else ""
    print("ticket spots", len(rows), "data to", data_to, flush=True)
    spots = defaultdict(lambda: [0, "", None, ""])
    for (code, st, x, cty), (n, last) in rows.items():
        if last < cut or n < 3: continue
        p = parse(st, x)
        if not p: continue
        a, b, d = p
        kind = "speed" if code == "36" else "red"
        s = spots[(kind, a, b, d, cty.upper())]; s[0] += n; s[1] = max(s[1], last); s[3] = f"{a} @ {b}"
    print("camera spots", len(spots), flush=True)

    nodes, names = osm_index(NYC_BB)
    out, miss = [], []
    t0 = time.time()
    for si, ((kind, a, b, d, cty), (n, last, _, label)) in enumerate(spots.items()):
        if si % 500 == 0: print("  placing", si, round(time.time() - t0), "s", flush=True)
        c = meet(nodes, names, a, b, BORO.get(cty))
        if not c: miss.append(label + " (" + cty + ")" + ("" if street_nodes(names, a) else " [no " + a + "]") + ("" if street_nodes(names, b) else " [no " + b + "]")); continue
        out.append([round(c[0], 5), round(c[1], 5), kind, -1 if d is None else d, last, n, "nyc", label.title()])
    print("NYC placed", len(out), "missed", len(miss), flush=True)
    nodes = names = None

    nodes, names = osm_index(NASSAU_BB, 3)
    review = {}
    nas = 0
    for line in NASSAU_RLC.splitlines():
        a, b = [norm(x) for x in line.split("/")[:2]]
        c = meet(nodes, names, a, b, NASSAU_BB)
        if not c:
            review[line] = scout_review(nodes,names,a,b)
            miss.append(line + " (Nassau)")
            continue
        out.append([round(c[0], 5), round(c[1], 5), "red", -1, "", 0, "nassau", line.strip()]); nas += 1
    print("Nassau placed", nas, flush=True)

    # one icon per camera: the same spot listed twice (both directions, or "N/B" vs "NB" spellings) stays separate only if the directions differ
    out.sort(key=lambda r: -r[5])
    keep = []
    for r in out:
        if any(k[2] == r[2] and k[3] == r[3] and m_dist(k, r) < 25 for k in keep): continue
        keep.append(r)
    doc = {"t": int(time.time()), "data_to": data_to, "n": len(keep), "src": "NYC Open Data camera tickets (codes 36, 7) + Nassau County list; placed with OpenStreetMap",
           "c": keep}
    scout_save(doc,review)
    with open(os.path.join(OUT, "missed.txt"), "w") as f: f.write("\n".join(sorted(miss)))
    print("wrote", len(keep), "cameras;", len(miss), "spots not placed", flush=True)


if __name__ == "__main__":
    main()
