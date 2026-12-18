"""NYC curbside parking rules → small map tiles for Scout's Parking layer.

Source: NYC DOT "Parking Regulation Locations and Signs" (NYC Open Data, nfid-uabd): every parking sign in the city,
with its text, the block face it's on (order number + side of street) and its position (State Plane feet).

Each block face becomes one short line along that side of the street, with the rules of its signs, parsed into
[kind, days, start minute, end minute]. The app colors the line for RIGHT NOW (day of the week + time):
red = no parking now, green = OK now, so the colors change by themselves (Sunday, street cleaning, rush hour...).

Output (OUT/): index.json + t_<lat>_<lon>.json tiles of 0.02° (~2 km):
  {"r": [[kind, daysMask, start, end, "sign text"], ...], "f": [[lat1, lon1, lat2, lon2, [rule, ...]], ...]}
  kind: 0 no stopping, 1 no standing, 2 no parking, 3 metered (pay), 4 time limit
  daysMask: bit 0 = Sunday ... bit 6 = Saturday; start/end: minutes after midnight (end < start = overnight)
Not covered (no data): hydrants, driveways, crosswalks, bus stops without a sign. The app says "check the sign".
"""
import json, math, os, re, sys, time, urllib.parse, urllib.request
from collections import defaultdict

OUT = sys.argv[1] if len(sys.argv) > 1 else "pub"
URL = "https://data.cityofnewyork.us/resource/nfid-uabd.json"
TILE = 0.02
ALL_DAYS = 0b1111111


def get(params, tries=4):
    u = URL + "?" + urllib.parse.urlencode(params)
    for k in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Scout parking layer (weekly)"}), timeout=180) as r:
                return json.loads(r.read())
        except Exception as e:
            print(f"  try {k + 1}: {str(e)[:100]}", flush=True)
            time.sleep(15 * (k + 1))
    raise RuntimeError("NYC Open Data didn't answer")


def ny2263(x, y):
    """NY State Plane Long Island (EPSG:2263, US feet) -> (lat, lon), Lambert conformal conic on GRS80."""
    a, f = 6378137.0, 1 / 298.257222101
    e = math.sqrt(2 * f - f * f)
    ft = 1200 / 3937
    p1, p2, p0, l0 = map(math.radians, (41 + 2 / 60, 40 + 40 / 60, 40 + 10 / 60, -74))
    m = lambda p: math.cos(p) / math.sqrt(1 - (e * math.sin(p)) ** 2)
    t = lambda p: math.tan(math.pi / 4 - p / 2) / ((1 - e * math.sin(p)) / (1 + e * math.sin(p))) ** (e / 2)
    n = (math.log(m(p1)) - math.log(m(p2))) / (math.log(t(p1)) - math.log(t(p2)))
    F = m(p1) / (n * t(p1) ** n)
    r0 = a * F * t(p0) ** n
    X, Y = x * ft - 300000.0, r0 - y * ft
    r = math.copysign(math.hypot(X, Y), n)
    tt = (r / (a * F)) ** (1 / n)
    th = math.atan2(X, Y)
    lon = th / n + l0
    lat = math.pi / 2 - 2 * math.atan(tt)
    for _ in range(6):
        lat = math.pi / 2 - 2 * math.atan(tt * ((1 - e * math.sin(lat)) / (1 + e * math.sin(lat))) ** (e / 2))
    return math.degrees(lat), math.degrees(lon)


# ---------------------------------------------------------------- reading a sign
DAYN = {"SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6}
DAYRE = r"\b(SUN|MON|TUE|WED|THU|FRI|SAT)(?:DAY|S|\.)?(?:NESDAY|SDAY|URDAY|RSDAY)?S?\b"
TIME = r"(?:\d{1,2}(?::\d{2})?\s*(?:AM|PM|A\.M\.|P\.M\.)|NOON|MIDNIGHT)"


def minutes(t):
    t = t.replace(".", "").replace(" ", "")
    if t == "NOON":
        return 720
    if t == "MIDNIGHT":
        return 0
    m = re.match(r"(\d{1,2})(?::(\d{2}))?(AM|PM)", t)
    if not m:
        return None
    h, mi = int(m.group(1)) % 12, int(m.group(2) or 0)
    return (h + (12 if m.group(3) == "PM" else 0)) * 60 + mi


def day_set(part):
    """Days named in a piece of sign text, with ranges (MON THRU FRI, MONDAY-FRIDAY)."""
    mask = 0
    for a, b in re.findall(DAYRE + r"\s*(?:THRU|THROUGH|-|TO)\s*" + DAYRE, part):
        i, j = DAYN[a], DAYN[b]
        k = i
        while True:
            mask |= 1 << k
            if k == j:
                break
            k = (k + 1) % 7
    for d in re.findall(DAYRE, part):
        mask |= 1 << DAYN[d]
    return mask


def parse(desc):
    """One sign's text → list of rules [kind, days, start, end], or [] if it isn't a parking rule we understand."""
    t = re.sub(r"\(SUPERSEDES[^)]*\)", "", desc.upper())
    t = t.replace("THRU", " THRU ").replace("&", " ")
    if re.search(r"NO STOPPING", t):
        kind = 0
    elif re.search(r"NO STANDING|BUS STOP|AUTHORIZED VEHICLES|COMMERCIAL VEHICLES ONLY|TRUCK LOADING ONLY|AMBULETTE|TAXI STAND|LOADING ZONE", t):
        kind = 1
    elif re.search(r"NO PARKING|BROOM", t):
        kind = 2
    elif re.search(r"\bHMP\b|HOUR METERED PARKING|METERED PARKING|PAY.?BY.?CELL|MUNI.?METER", t):
        kind = 3
    elif re.search(r"\d+\s*(?:HR|HOUR)S?\s+PARKING", t):
        kind = 4
    else:
        return []
    # days: everything named before EXCEPT applies; days after EXCEPT are taken out
    head, _, exc = t.partition("EXCEPT")
    if "SCHOOL DAYS" in head:
        days = 0b0111110
    else:
        days = day_set(head) or ALL_DAYS
    if exc:
        days &= ~day_set(exc) & ALL_DAYS
    if "ANYTIME" in t or "ANY TIME" in t:
        return [[kind, days, 0, 1440]]
    spans = []
    for a, b in re.findall(f"({TIME})\\s*(?:-|TO)\\s*({TIME})", t):
        s, e = minutes(a), minutes(b)
        if s is not None and e is not None and s != e:
            spans.append([kind, days, s, e])
    if not spans:
        if kind in (3, 4):
            return []                      # a meter / time limit with no hours we can read: leave it out
        spans = [[kind, days, 0, 1440]]   # "NO STANDING" with no times = always
    return spans


def short(desc):
    t = re.sub(r"\(SUPERSEDES[^)]*\)", "", desc).strip()
    t = re.sub(r"\s+", " ", t)
    return t[:90]


# ---------------------------------------------------------------- block faces → lines
def move(lat, lon, meters, bearing):
    r = math.radians(bearing)
    return lat + meters * math.cos(r) / 111320, lon + meters * math.sin(r) / (111320 * math.cos(math.radians(lat)))


def dist(a, b):
    return math.hypot((a[0] - b[0]) * 111320, (a[1] - b[1]) * 111320 * math.cos(math.radians(a[0])))


SIDE = {"N": 0, "E": 90, "S": 180, "W": 270}
ARROW = {"North": 0, "East": 90, "South": 180, "West": 270, "N": 0, "E": 90, "S": 180, "W": 270}


def bearing(a, b):
    y = math.sin(math.radians(b[1] - a[1])) * math.cos(math.radians(b[0]))
    x = math.cos(math.radians(a[0])) * math.sin(math.radians(b[0])) - math.sin(math.radians(a[0])) * math.cos(math.radians(b[0])) * math.cos(math.radians(b[1] - a[1]))
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def ang(a, b):
    return abs((a - b + 540) % 360 - 180)


def segments(signs, side):
    """One block face → curb pieces between its sign poles, each with the rules that cover it.
    In NYC a sign rules the curb from the sign in its arrow's direction up to the next sign, so:
      · signs sorted along the block (distance from the intersection)
      · a one-way arrow (-->) covers the piece on that side of the pole only; <-> (or no arrow) covers both sides
      · a piece no sign covers has no posted rule (parking allowed, the app shows it green)
    Before, every rule on the block colored the WHOLE block, so one "No standing anytime -->" at a corner or one bus stop
    turned the entire block red (56% of NYC was red on a Friday morning)."""
    poles = defaultdict(lambda: {"pt": None, "rules": [], "dirs": []})
    for s_ in signs:
        P = poles[s_["d"]]
        P["pt"] = s_["pt"]
        P["dirs"].append((s_["arrow"], s_["rules"]))
    order = sorted(poles)
    if len(order) < 2:
        return []
    pts = [poles[d]["pt"] for d in order]
    face = bearing(pts[0], pts[-1])
    n = len(order)
    cover = [[] for _ in range(n - 1)]                # piece i lies between pole i and pole i+1
    for i, d in enumerate(order):
        for arrow, rules in poles[d]["dirs"]:
            fwd = back = True
            if arrow is not None:                     # one-way arrow: which side of the pole it points to
                fwd = ang(arrow, face) < 90
                back = not fwd
            if fwd and i < n - 1:
                cover[i] += rules
            if back and i > 0:
                cover[i - 1] += rules
    out = []
    off = SIDE.get(side)
    for i in range(n - 1):
        a, b = pts[i], pts[i + 1]
        L = dist(a, b)
        # Only pieces that really run along the street: drawn as straight lines between poles, so
        #  · not too long (a long gap is usually a curve or a park edge: the straight line would cut across the park)
        #  · pointing the same way as the block (on a curved road the pieces bend away: leave them out rather than draw
        #    them through buildings or a park)
        #  · as long on the map as the city's own measure along the curb says (signs mixed up between blocks don't match)
        along = abs(order[i + 1] - order[i]) * 0.3048
        if L < 3 or L > 160 or ang(bearing(a, b), face) > 20 or abs(L - along) > max(15, along * 0.35):
            continue
        if off is not None:
            a, b = move(a[0], a[1], 4, off), move(b[0], b[1], 4, off)
        uniq = []
        for r in cover[i]:
            if r not in uniq:
                uniq.append(r)
        out.append((a, b, uniq))
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    rows, off = [], 0
    sel = "order_number,side_of_street,sign_description,sign_x_coord,sign_y_coord,arrow_direction,distance_from_intersection"
    while True:
        page = get({"$select": sel, "$where": "record_type='Current'", "$order": "order_number", "$limit": 50000, "$offset": off})
        rows += page
        print(f"  {len(rows):,} signs", flush=True)
        if len(page) < 50000:
            break
        off += 50000
    faces = defaultdict(list)
    parsed = skipped = 0
    for r in rows:
        try:
            x, y = float(r["sign_x_coord"]), float(r["sign_y_coord"])
            dft = float(r.get("distance_from_intersection") or "nan")
        except Exception:
            continue
        if x < 900000 or y < 100000 or dft != dft:
            continue
        lat, lon = ny2263(x, y)
        d = r.get("sign_description") or ""
        rules = parse(d)
        if rules:
            parsed += 1
        else:
            skipped += 1
        txt = d.upper()
        # arrow: the compass field when it's a one-way arrow; "<->" in the text = both ways; nothing = both ways
        arrow = None
        if "<->" not in txt and ("-->" in txt or "<--" in txt or "ARROW" in txt):
            arrow = ARROW.get((r.get("arrow_direction") or "").strip())
        faces[(r.get("order_number"), r.get("side_of_street", ""))].append(
            {"pt": (lat, lon), "d": round(dft), "arrow": arrow, "rules": [ru + [short(d)] for ru in rules]})
    print(f"{len(rows):,} signs, {len(faces):,} block faces; rules read from {parsed:,} signs ({skipped:,} not parking rules / unreadable)", flush=True)

    tiles = defaultdict(lambda: {"r": [], "f": [], "_i": {}})
    kept = 0
    for (_, side), signs in faces.items():
        for (la1, lo1), (la2, lo2), rules in segments(signs, side):
            key = f"t_{math.floor((la1 + la2) / 2 / TILE) * TILE:.2f}_{math.floor((lo1 + lo2) / 2 / TILE) * TILE:.2f}"
            T = tiles[key]
            idx = []
            for ru in rules:
                k = json.dumps(ru)
                if k not in T["_i"]:
                    T["_i"][k] = len(T["r"])
                    T["r"].append(ru)
                idx.append(T["_i"][k])
            T["f"].append([round(la1, 5), round(lo1, 5), round(la2, 5), round(lo2, 5), idx])
            kept += 1
    for key, T in tiles.items():
        with open(os.path.join(OUT, key + ".json"), "w") as fh:
            json.dump({"r": T["r"], "f": T["f"]}, fh, separators=(",", ":"))
    with open(os.path.join(OUT, "index.json"), "w") as fh:
        json.dump({"t": int(time.time()), "tile": TILE, "pieces": kept, "tiles": sorted(tiles)}, fh, separators=(",", ":"))
    print(f"wrote {kept:,} curb pieces in {len(tiles)} tiles in {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    main()
