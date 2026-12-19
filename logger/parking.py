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
DAYRE = r"\b(SUN|MON|TUE|WED|THU|FRI|SAT)(?:DAY|S|\.|RS)?(?:NESDAY|SDAY|URDAY|RSDAY)?S?\b"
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


MON = {"JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6, "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12}
SEASON = r"\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*\.?\s*(\d{1,2})\s*(?:-|THRU|TO)\s*(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*\.?\s*(\d{1,2})"
DAYRUN = r"(?:" + DAYRE + r"(?:\s*(?:THRU|THROUGH|-|TO|,|&|AND)?\s*))+"


def parse(desc):
    """One sign's text → list of rules [kind, days, start, end] (+ [m1, d1, m2, d2] if seasonal), or []."""
    t = re.sub(r"\(SUPERSEDES[^)]*\)", "", desc.upper())
    t = t.replace("THRU", " THRU ").replace("&", " & ")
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
    if re.search(r"INFORMATION BOX|XYY|GENERIC PANEL", t):       # bus-stop furniture, not a rule of its own
        return []
    season = None
    m = re.search(SEASON, t)
    if m:
        season = [MON[m.group(1)], int(m.group(2)), MON[m.group(3)], int(m.group(4))]
        t = t[:m.start()] + " " + t[m.end():]
    # EXCEPT takes out only the days right after it ("EXCEPT SUNDAY"), not "EXCEPT TRUCKS LOADING ... MON-FRI"
    exc = 0
    for m in re.finditer(r"EXCEPT\s+(" + DAYRUN + ")", t):
        exc |= day_set(m.group(1))
    t2 = re.sub(r"EXCEPT\s+" + DAYRUN, " ", t)
    school = "SCHOOL DAYS" in t2
    glob = 0b0111110 if school else (day_set(t2) or ALL_DAYS)
    fix = lambda d: (d & ~exc & ALL_DAYS) or (ALL_DAYS & ~exc)
    out = lambda r: r + [season] if season else r
    if "ANYTIME" in t2 or "ANY TIME" in t2:
        return [out([kind, fix(glob), 0, 1440])]
    spans, prev_end, last_days = [], 0, None
    for m in re.finditer(f"({TIME}|\\d{{1,2}}(?::\\d{{2}})?)\\s*(?:-|TO)\\s*({TIME})", t2):
        s_, e_ = minutes(m.group(1)), minutes(m.group(2))
        if s_ is None and e_ is not None:             # "8:30-10AM": the first time takes the second's AM/PM, unless that puts it after
            suf = "PM" if e_ >= 720 else "AM"
            s_ = minutes(m.group(1) + suf)
            if s_ is not None and s_ > e_:
                s_ = minutes(m.group(1) + ("AM" if suf == "PM" else "PM"))
        between = day_set(t2[prev_end:m.start()])
        days = between or last_days or glob       # "MON-FRI 6PM-MIDNIGHT SATURDAY 8AM-MIDNIGHT": each time goes with its own days
        if school and not between:
            days = 0b0111110
        last_days = days
        prev_end = m.end()
        if s_ is not None and e_ is not None and s_ != e_:
            spans.append(out([kind, fix(days), s_, e_]))
    if not spans:
        if kind in (3, 4):
            return []
        spans = [out([kind, fix(glob), 0, 1440])]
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


def segments(signs, side, roads=None, street=""):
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
    name = norm(street)
    for i in range(n - 1):
        a, b = pts[i], pts[i + 1]
        if roads is not None:                             # follow the real street
            line = roads.piece(a, b, name)
            if line and 3 < sum(dist(line[j], line[j + 1]) for j in range(len(line) - 1)) < 400:
                uniq = []
                for r in cover[i]:
                    if r not in uniq:
                        uniq.append(r)
                out.append((offset_line(line, a), uniq))     # toward the side the first pole stands on
                continue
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
        if roads is None:                                 # no street data this week: the old straight pieces
            out.append(([a, b], uniq))
    return out


# ---------------------------------------------------------------- following the real street (OpenStreetMap)
# Sign positions are on the sidewalk, so lines drawn sign-to-sign wobble and don't follow the street, and on bends they
# cut corners. Instead each piece is laid onto the street's own OSM line (the street named on the sign), between the two
# points nearest its poles, then moved ~5 m to the side of the street the signs are on: it follows every curve.
PBF = os.environ.get("PBF", "ny-roads.osm.pbf")
ABBR = {"STREET": "ST", "AVENUE": "AVE", "BOULEVARD": "BLVD", "ROAD": "RD", "PLACE": "PL", "DRIVE": "DR", "PARKWAY": "PKWY",
        "LANE": "LN", "COURT": "CT", "TERRACE": "TER", "EXPRESSWAY": "EXPY", "HIGHWAY": "HWY", "TURNPIKE": "TPKE", "SQUARE": "SQ",
        "EAST": "E", "WEST": "W", "NORTH": "N", "SOUTH": "S", "SAINT": "ST", "FORT": "FT", "MOUNT": "MT"}


def norm(n):
    n = re.sub(r"[^A-Z0-9 ]", " ", (n or "").upper())
    n = re.sub(r"\b(\d+)(ST|ND|RD|TH)\b", r"\1", n)
    return " ".join(ABBR.get(w, w) for w in n.split())


class Roads:
    CELL = 0.002

    def __init__(self, path):
        import osmium
        self.ways, self.grid, self.kind, self.nids = [], defaultdict(list), [], []
        self.loc, self.adj, self.node_names = {}, defaultdict(list), defaultdict(set)   # the street graph, by OSM node
        hw = re.compile(r"^(trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|primary_link|secondary_link|tertiary_link|trunk_link)$")
        ways, loc, adj, nn, kinds, nids = self.ways, self.loc, self.adj, self.node_names, self.kind, self.nids

        class H(osmium.SimpleHandler):
            def way(self, w):
                h = w.tags.get("highway", "")
                if not hw.match(h):
                    return
                names = {norm(w.tags.get(k, "")) for k in ("name", "alt_name", "old_name", "official_name", "short_name")} - {""}
                if h == "service" and not names:
                    return
                ids, pts = [], []
                for nd in w.nodes:
                    if nd.location.valid():
                        ids.append(nd.ref)
                        pts.append((nd.location.lat, nd.location.lon))
                        loc[nd.ref] = pts[-1]
                if len(pts) < 2:
                    return
                wi = len(ways)
                ways.append((names, pts))
                kinds.append(h)
                nids.append(ids)
                for k in range(len(ids)):
                    nn[ids[k]] |= names
                    if k:
                        d = dist(pts[k - 1], pts[k])
                        adj[ids[k - 1]].append((ids[k], d, wi))
                        adj[ids[k]].append((ids[k - 1], d, wi))

        H().apply_file(path, locations=True)
        self.ngrid = defaultdict(list)
        for nid, q in self.loc.items():
            self.ngrid[(int(q[0] / self.CELL), int(q[1] / self.CELL))].append(nid)
        for wi, (_, pts) in enumerate(self.ways):
            for si in range(len(pts) - 1):
                a, b = pts[si], pts[si + 1]
                for cell in {(int(a[0] / self.CELL), int(a[1] / self.CELL)), (int(b[0] / self.CELL), int(b[1] / self.CELL)),
                             (int((a[0] + b[0]) / 2 / self.CELL), int((a[1] + b[1]) / 2 / self.CELL))}:
                    self.grid[cell].append((wi, si))
        print(f"  OSM streets: {len(self.ways):,} ways, {len(self.loc):,} nodes", flush=True)

    def nearest(self, p, name, wi_only=None):
        """closest point on a street named `name` (or any street if none is named alike) → (meters off, way, seg, t, point)"""
        best = None
        cy, cx = int(p[0] / self.CELL), int(p[1] / self.CELL)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for wi, si in self.grid.get((cy + dy, cx + dx), ()):
                    if wi_only is not None and wi != wi_only:
                        continue
                    wn, pts = self.ways[wi]
                    q, t = project(p, pts[si], pts[si + 1])
                    d = dist(p, q) + (0 if (not name or name in wn) else 15)     # the street on the sign wins
                    if best is None or d < best[0]:
                        best = (d, wi, si, t, q)
        return best

    def piece(self, a, b, name):
        """the street's own shape between the points nearest a and b, or None"""
        A = self.nearest(a, name)
        if not A or A[0] > 30:
            return None
        B = self.nearest(b, name, wi_only=A[1])          # the same OSM way, so the piece follows one street
        if not B or B[0] > 30:
            return None
        pts = self.ways[A[1]][1]
        (sa, ta, qa), (sb, tb, qb) = (A[2], A[3], A[4]), (B[2], B[3], B[4])
        if (sa, ta) <= (sb, tb):
            line = [qa] + pts[sa + 1: sb + 1] + [qb]
        else:
            line = [qb] + pts[sb + 1: sa + 1] + [qa]
            line.reverse()                               # keep the direction a → b
        return line

    def corners(self, p, on, cross, radius=250):
        """street corners where `on` meets `cross` near p, nearest first"""
        out = []
        cy, cx = int(p[0] / self.CELL), int(p[1] / self.CELL)
        R = int(radius / 222) + 1
        for dy in range(-R, R + 1):
            for dx in range(-R, R + 1):
                for nid in self.ngrid.get((cy + dy, cx + dx), ()):
                    nm = self.node_names[nid]
                    if on in nm and cross in nm:
                        d = dist(p, self.loc[nid])
                        if d < radius:
                            out.append((d, nid))
        return [n for _, n in sorted(out)]

    def path(self, a, b, on, limit=900):
        """the street `on` from corner node a to corner node b (shortest way along ways named `on`), as points"""
        import heapq
        best, prev, pq = {a: 0.0}, {}, [(0.0, a)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == b:
                break
            if d > limit or d > best.get(u, 1e18):
                continue
            for v, w, wi in self.adj[u]:
                if on not in self.ways[wi][0]:
                    continue
                nd = d + w
                if nd < best.get(v, 1e18):
                    best[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
        if b not in best or best[b] > limit:
            return None
        out, u = [self.loc[b]], b
        while u != a:
            u = prev[u]
            out.append(self.loc[u])
        out.reverse()
        return out

    def block(self, on, frm, to, first, last):
        """the whole block face: along `on` from its corner with `frm` (near the first sign) to its corner with `to`"""
        if not (on and frm and to) or frm == to:
            return None
        A = self.corners(first, on, frm)[:3]
        B = self.corners(last, on, to)[:3]
        span = dist(first, last)
        for a in A:
            for b in B:
                if a == b:
                    continue
                line = self.path(a, b, on)
                if not line:
                    continue
                L = sum(dist(line[i], line[i + 1]) for i in range(len(line) - 1))
                if span - 20 <= L <= span + 260:          # a block, not a detour round the neighborhood
                    return line
        return None


def along(line, p):
    """(meters along the line, meters off it, which side: +1 left / -1 right) for point p"""
    best, run = None, 0.0
    for i in range(len(line) - 1):
        q, t = project(p, line[i], line[i + 1])
        L = dist(line[i], line[i + 1])
        d = dist(p, q)
        if best is None or d < best[1]:
            a, b = line[i], line[i + 1]
            kx = math.cos(math.radians(a[0]))
            cr = (b[1] - a[1]) * kx * (p[0] - a[0]) - (b[0] - a[0]) * (p[1] - a[1]) * kx
            best = (run + t * L, d, 1 if cr > 0 else -1)
        run += L
    return best


def cut(line, s0, s1):
    """the part of a line between s0 and s1 meters along it"""
    out, run = [], 0.0
    for i in range(len(line) - 1):
        a, b = line[i], line[i + 1]
        L = dist(a, b) or 1e-9
        lo, hi = max(s0, run), min(s1, run + L)
        if lo < hi:
            pa = (a[0] + (b[0] - a[0]) * (lo - run) / L, a[1] + (b[1] - a[1]) * (lo - run) / L)
            pb = (a[0] + (b[0] - a[0]) * (hi - run) / L, a[1] + (b[1] - a[1]) * (hi - run) / L)
            if not out:
                out.append(pa)
            out.append(pb)
        run += L
    return out


def shift(line, side, meters):
    """offset_line with a known side (+1 left of the line's direction, -1 right)"""
    a, b = line[0], line[-1]
    kx = math.cos(math.radians(a[0]))
    # a point on the wanted side, so offset_line can judge it the same way
    vx, vy = (line[1][1] - a[1]) * kx, line[1][0] - a[0]
    n = math.hypot(vx, vy) or 1
    px, py = -vy / n * side, vx / n * side
    ref = (a[0] + py * 3 / 111320, a[1] + px * 3 / (111320 * kx))
    return offset_line(line, ref, meters)


def face_pieces(signs, side, roads, on, frm, to):
    """One whole block face, corner to corner along the real street, cut at each sign pole:
    a sign's rule runs from its pole in its arrow's direction to the next pole (or the corner); <-> both ways.
    Returns None when the block can't be found on the street map (then the pole-to-pole pieces are used)."""
    if roads is None:
        return None
    ss = sorted(signs, key=lambda s_: s_["d"])
    line = roads.block(norm(on), norm(frm), norm(to), ss[0]["pt"], ss[-1]["pt"])
    if not line:
        return None
    L = sum(dist(line[i], line[i + 1]) for i in range(len(line) - 1))
    proj = [(along(line, s_["pt"]), s_) for s_ in ss]
    if sum(1 for (pa, s_) in proj if pa[1] > 40) > len(proj) / 3:
        return None                                       # the signs aren't along this street: wrong block
    sides = [pa[2] for pa, _ in proj]
    sd = 1 if sum(sides) >= 0 else -1
    offs = sorted(pa[1] for pa, _ in proj)
    off = min(9.0, max(3.0, offs[len(offs) // 2] - 1.5))   # the curb: a little inside where the signs stand
    poles = defaultdict(list)
    for (pa, s_) in proj:
        k = round(pa[0] / 3)                              # signs within ~3 m share a pole
        poles[k].append((pa[0], s_))
    pos = sorted((sum(x for x, _ in v) / len(v), [s_ for _, s_ in v]) for v in poles.values())
    cuts = [0.0] + [min(max(x, 0.0), L) for x, _ in pos] + [L]
    n = len(pos)
    cover = [[] for _ in range(n + 1)]                    # piece i: from cut i to cut i+1 (piece 0 = corner → first pole)
    face = bearing(line[0], line[-1])
    for i, (_, sg) in enumerate(pos):
        for s_ in sg:
            fwd = back = True
            if s_["arrow"] is not None:
                fwd = ang(s_["arrow"], face) < 90
                back = not fwd
            if fwd:
                cover[i + 1] += s_["rules"]
            if back:
                cover[i] += s_["rules"]
    out = []
    for i in range(n + 1):
        s0, s1 = cuts[i], cuts[i + 1]
        if s1 - s0 < 2:
            continue
        seg = cut(line, s0 + (1 if i == 0 else 0), s1 - (1 if i == n else 0))   # stop just short of the corners
        if len(seg) < 2:
            continue
        uniq = []
        for r in cover[i]:
            if r not in uniq:
                uniq.append(r)
        out.append((shift(seg, sd, off), uniq))
    return out


def project(p, a, b):
    ky = 111320.0
    kx = 111320.0 * math.cos(math.radians(p[0]))
    ax, ay, bx, by, px, py = a[1] * kx, a[0] * ky, b[1] * kx, b[0] * ky, p[1] * kx, p[0] * ky
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t), t


def offset_line(line, signs_side_pt, meters=5.0):
    """moves a line sideways by `meters` toward the side of the street where the signs stand"""
    if len(line) < 2:
        return line
    a, b = line[0], line[1]                       # the side is judged at the start, against the first bit of street
    kx = math.cos(math.radians(a[0]))
    vx, vy = (b[1] - a[1]) * kx, b[0] - a[0]
    wx, wy = (signs_side_pt[1] - a[1]) * kx, signs_side_pt[0] - a[0]
    side = 1 if vx * wy - vy * wx > 0 else -1          # left (+1) or right (-1) of the direction a → b
    out = []
    for i, p in enumerate(line):
        q = line[min(i + 1, len(line) - 1)] if i < len(line) - 1 else p
        r = line[i - 1] if i > 0 else p
        u, w = (q if i < len(line) - 1 else p), (r if i > 0 else p)
        ex, ey = (u[1] - w[1]) * kx, u[0] - w[0]
        n = math.hypot(ex, ey) or 1
        nx, ny = -ey / n * side, ex / n * side            # unit normal toward the signs
        out.append((p[0] + ny * meters / 111320, p[1] + nx * meters / (111320 * kx)))
    return out


FILL = {"primary", "secondary", "tertiary", "unclassified", "residential", "living_street"}


def fill_gaps(roads, drawn, sign_cells):
    """Every curb the signs don't cover, on NYC streets with parking: no posted rule → green ("no signs on record").
    Walks each street both sides every 5 m; a stretch of 12 m+ with no drawn curb nearby becomes a piece.
    Skipped: corners (10 m round an intersection), the median side of divided roads, and streets with no NYC signs nearby
    (New Jersey / Nassau in the download box, parks)."""
    CY, CX = 0.000027, 0.000036                  # ~3 m cells
    cov = set()
    for line in drawn:
        for i in range(len(line) - 1):
            a, b = line[i], line[i + 1]
            n = max(1, int(dist(a, b) / 2))
            for k in range(n + 1):
                q = (a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n)
                cov.add((int(q[0] / CY), int(q[1] / CX)))

    def covered(q):
        y, x = int(q[0] / CY), int(q[1] / CX)
        return any((y + dy, x + dx) in cov for dy in (-1, 0, 1) for dx in (-1, 0, 1))

    def median(q, names, wi):                     # another carriageway of the same road right there
        cy, cx = int(q[0] / roads.CELL), int(q[1] / roads.CELL)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for wj, sj in roads.grid.get((cy + dy, cx + dx), ()):
                    if wj == wi or not (roads.ways[wj][0] & names):
                        continue
                    pts = roads.ways[wj][1]
                    r, _ = project(q, pts[sj], pts[sj + 1])
                    if dist(q, r) < 7:
                        return True
        return False

    out = []
    for wi, (names, pts) in enumerate(roads.ways):
        if roads.kind[wi] not in FILL or not names:
            continue
        if (int(pts[0][0] / 0.01), int(pts[0][1] / 0.01)) not in sign_cells and (int(pts[-1][0] / 0.01), int(pts[-1][1] / 0.01)) not in sign_cells:
            continue
        ids = roads.nids[wi]
        run, cum = [], [0.0]
        for i in range(len(pts) - 1):
            cum.append(cum[-1] + dist(pts[i], pts[i + 1]))
        L = cum[-1]
        if L < 15:
            continue
        corners = [cum[i] for i, nid in enumerate(ids) if len(roads.adj[nid]) >= 3]
        kx = math.cos(math.radians(pts[0][0]))
        for side in (1, -1):
            gaps, start, last = [], None, None
            s_ = 5.0
            seg = 0
            while s_ < L - 2:
                while seg < len(pts) - 2 and cum[seg + 1] < s_:
                    seg += 1
                a, b = pts[seg], pts[seg + 1]
                t = (s_ - cum[seg]) / ((cum[seg + 1] - cum[seg]) or 1)
                c = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
                vx, vy = (b[1] - a[1]) * kx, b[0] - a[0]
                nrm = math.hypot(vx, vy) or 1
                q = (c[0] + vx / nrm * side * 5 / 111320, c[1] - vy / nrm * side * 5 / (111320 * kx))
                ok = not any(abs(s_ - cc) < 10 for cc in corners) and not covered(q) and not median(q, names, wi)
                if ok and start is None:
                    start = s_
                if not ok and start is not None:
                    gaps.append((start, last))
                    start = None
                last = s_
                s_ += 5.0
            if start is not None:
                gaps.append((start, last))
            for g0, g1 in gaps:
                if g1 - g0 >= 12:
                    piece = cut(pts, g0 - 2.5, g1 + 2.5)
                    if len(piece) >= 2:
                        out.append(shift(piece, side, 5.0))         # side +1 = left of the way's direction, as sampled
    return out


SF_URL = "https://data.sfgov.org/resource/yhqp-riqs.json"
SF_DAY = {"sun": 0, "mon": 1, "tue": 2, "tues": 2, "wed": 3, "thu": 4, "thur": 4, "thurs": 4, "fri": 5, "sat": 6, "holiday": None}
ORD = {1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 5: "5th"}


def sf_sweeping():
    """San Francisco street cleaning (DataSF "Street Sweeping Schedule", yhqp-riqs): each block side with its day, hours and
    weeks of the month → [(curb line, rules)]. Rule: [2 (no parking), daysMask, start, end, text, None, weeksMask (bit w = week w)]."""
    rows, off = [], 0
    while True:
        q = urllib.parse.urlencode({"$limit": 50000, "$offset": off, "$order": ":id"})
        page = None
        for i in range(4):
            try:
                req = urllib.request.Request(SF_URL + "?" + q, headers={"User-Agent": "scout-parking"})
                with urllib.request.urlopen(req, timeout=120) as r:
                    page = json.loads(r.read())
                break
            except Exception as e:
                print("  SF retry", i, str(e)[:100], flush=True)
                time.sleep(10 * (i + 1))
        if page is None:
            break
        rows += page
        if len(page) < 50000:
            break
        off += 50000
    faces = defaultdict(lambda: {"line": None, "rules": []})
    for r in rows:
        try:
            g = r.get("line") or r.get("the_geom") or r.get("geometry") or {}
            cs = g.get("coordinates") or []
            if g.get("type") == "MultiLineString":
                cs = max(cs, key=len) if cs else []
            line = [(float(c[1]), float(c[0])) for c in cs]
            if len(line) < 2:
                continue
            wd = (r.get("weekday") or r.get("fullname") or "").strip().lower().rstrip(".")
            d = SF_DAY.get(wd, SF_DAY.get(wd[:3]))
            if d is None:
                continue
            a, b = int(float(r.get("fromhour"))), int(float(r.get("tohour")))
            weeks = 0
            for w in range(1, 6):
                if str(r.get(f"week{w}", "0")).strip() in ("1", "true", "True", "Y"):
                    weeks |= 1 << w
            if not weeks:
                continue
            side = (r.get("cnnrightleft") or "").strip().upper()[:1]
            key = (r.get("cnn"), side)
            f = faces[key]
            if f["line"] is None or len(line) > len(f["line"]):
                f["line"], f["side"] = line, side
            ws = [ORD[w] for w in range(1, 6) if weeks >> w & 1]
            txt = "NO PARKING " + f"{a % 12 or 12}{'AM' if a < 12 else 'PM'}-{b % 12 or 12}{'AM' if b < 12 or b == 24 else 'PM'} " + \
                ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"][d] + ("" if len(ws) == 5 else " (" + " & ".join(ws) + " of the month)") + " STREET CLEANING"
            f["rules"].append([2, 1 << d, a * 60, (b * 60) % 1440, txt, None, 0 if len(ws) == 5 else weeks])
        except Exception:
            continue
    out = []
    for (cnn, side), f in faces.items():
        line = f["line"]
        # the street's centerline: moved ~5 m to the side the schedule is for (L/R of the line's direction)
        try:
            line = shift(line, 1 if f.get("side") == "L" else -1, 5.0) if f.get("side") in ("L", "R") else line
        except Exception:
            pass
        uniq = []
        for ru in f["rules"]:
            if ru not in uniq:
                uniq.append(ru)
        out.append((line, uniq))
    print(f"  San Francisco: {len(rows):,} sweeping rows → {len(out):,} curbs", flush=True)
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    rows, off = [], 0
    sel = "order_number,side_of_street,on_street,from_street,to_street,sign_description,sign_x_coord,sign_y_coord,arrow_direction,distance_from_intersection"
    roads = None
    if os.path.exists(PBF):
        try:
            roads = Roads(PBF)
        except Exception as e:
            print("  no OSM streets:", str(e)[:120], flush=True)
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
        if not re.search(r"<-+>", txt) and ("-->" in txt or "<--" in txt or "SINGLE ARROW" in txt):
            arrow = ARROW.get((r.get("arrow_direction") or "").strip())
        faces[(r.get("order_number"), r.get("side_of_street", ""), r.get("on_street", ""), r.get("from_street", ""), r.get("to_street", ""))].append(
            {"pt": (lat, lon), "d": round(dft), "arrow": arrow, "rules": [ru[:4] + [short(d)] + ru[4:] for ru in rules]})
    print(f"{len(rows):,} signs, {len(faces):,} block faces; rules read from {parsed:,} signs ({skipped:,} not parking rules / unreadable)", flush=True)

    tiles = defaultdict(lambda: {"r": [], "f": [], "_i": {}})
    kept = 0
    whole = 0
    drawn = []
    for (_, side, street, frm, to), signs in faces.items():
        got = None
        try:
            got = face_pieces(signs, side, roads, street, frm, to)
        except Exception:
            pass
        if got:
            whole += 1
        drawn += got or segments(signs, side, roads, street)
    sign_cells = set()
    for signs in faces.values():
        for s_ in signs:
            sign_cells.add((int(s_["pt"][0] / 0.01), int(s_["pt"][1] / 0.01)))
    try:
        drawn += sf_sweeping()                 # San Francisco street cleaning (same tiles, same colors)
    except Exception as e:
        print("  San Francisco skipped:", str(e)[:150], flush=True)
    filled = []
    if roads is not None:
        t1 = time.time()
        filled = fill_gaps(roads, [ln for ln, _ in drawn], sign_cells)
        print(f"  {len(filled):,} curbs with no signs on record filled in ({time.time() - t1:.0f}s)", flush=True)

    def add(line, rules):
        nonlocal kept
        la1, lo1 = line[0]; la2, lo2 = line[-1]
        key = f"t_{math.floor((la1 + la2) / 2 / TILE) * TILE:.2f}_{math.floor((lo1 + lo2) / 2 / TILE) * TILE:.2f}"
        T = tiles[key]
        idx = []
        for ru in rules:
            k = json.dumps(ru)
            if k not in T["_i"]:
                T["_i"][k] = len(T["r"])
                T["r"].append(ru)
            idx.append(T["_i"][k])
        flat = [round(v, 5) for p in line for v in p]       # [lat, lon, lat, lon, ...] along the curb
        T["f"].append(flat + [idx])
        kept += 1
    for line, rules in drawn:
        add(line, rules)
    for line in filled:
        add(line, [])
    for key, T in tiles.items():
        with open(os.path.join(OUT, key + ".json"), "w") as fh:
            json.dump({"r": T["r"], "f": T["f"]}, fh, separators=(",", ":"))
    with open(os.path.join(OUT, "index.json"), "w") as fh:
        json.dump({"t": int(time.time()), "tile": TILE, "pieces": kept, "tiles": sorted(tiles)}, fh, separators=(",", ":"))
    print(f"  {whole:,} of {len(faces):,} block faces drawn corner to corner along the street", flush=True)
    print(f"wrote {kept:,} curb pieces in {len(tiles)} tiles in {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    main()
