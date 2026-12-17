#!/usr/bin/env python3
"""Scout flight tracker data: everything Fly mode needs to suggest your IFR route and draw it, built from free FAA data.

  aero/meta.json            when it was built, which FAA cycle, how many of each thing (and any problems)
  aero/routes/<ORIG>.json   routes out of an airport (FAA id, e.g. JFK, FRG, CYHU): FAA preferred routes (incl. TEC routes
                            around New York) + Coded Departure Routes. {DEST: [{"r": route, "t": type, "n": notes, "c": CDR code}]}
  aero/pts/<C>.json         fixes, navaids and airports by the first character of their name: {ID: [[lat, lon, kind], ...]}
                            (kind F = fix, V = navaid, A = airport). Same name in two places: both are kept, the app picks the nearer.
  aero/awy/<C>.json         airways in order: {"J6": [[id, lat, lon], ...]}
  aero/proc/<C>.json        SIDs and STARs: {"ALDAN4": {"k": "STAR", "b": [[[id, lat, lon], ...], ...] (one list per runway branch),
                            "t": {"FIX": [[id, lat, lon], ...]}} (transitions, by their named end)
  aero/apt/<C>.json         airports with runway ends: {"JFK": {"i": "KJFK", "n": name, "p": [lat, lon], "e": elev ft,
                            "r": [[end, lat, lon, true heading, elev], ...]}}
  aero/apd.json             FAA airport diagram PDF for each airport that has one: {"JFK": url}
  aero/iap/<C>.json         instrument approaches from FAA CIFP: {"JFK": {"I31R": {"n": "ILS RWY 31R", "ty": "ILS", "rw": "31R",
                            "va": 3.0, "f": [[fix, lat, lon, alt, alt2, altdesc, role], ...] (final), "m": [...] (missed),
                            "t": {"CRI": [...]}}}  role is IAF, IF, FAF, MAP or RW

Sources (all free, no key): FAA Command Center preferred routes + CDRs (fly.faa.gov), FAA NASR 28-day subscription CSVs
(nfdc.faa.gov), FAA d-TPP metafile and CIFP (aeronav.faa.gov). Runs on GitHub (aero.yml) once a week. Usage: python aero_build.py OUT_DIR
"""
import csv, io, json, math, os, re, sys, time, urllib.parse, urllib.request, zipfile, datetime as dt
import xml.etree.ElementTree as ET
from collections import defaultdict

OUT = sys.argv[1] if len(sys.argv) > 1 else "pub"          # the branch root: files go to <OUT>/routes/..., <OUT>/pts/...
UA = {"User-Agent": "Mozilla/5.0 (Scout personal flight tracker; GitHub Actions)"}
META = {"built": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"), "counts": {}, "problems": [], "headers": {}}


def get(url, tries=3, timeout=180):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
                return r.read()
        except Exception as e:
            print(f"  {url}: {e}", flush=True)
            if i == tries - 1: raise
            time.sleep(5 * (i + 1))


def problem(msg):
    print("PROBLEM:", msg, flush=True); META["problems"].append(msg)


def write(rel, obj):
    p = os.path.join(OUT, rel); os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f: json.dump(obj, f, separators=(",", ":"))


def chunked(name, d):
    """{ID: value} → name/<first char>.json"""
    by = defaultdict(dict)
    for k, v in d.items():
        c = k[0].upper()
        by[c if c.isalnum() else "_"][k] = v
    for c, part in by.items(): write(f"{name}/{c}.json", part)


# ---------- FAA cycles ----------
def airac(today=None):
    """28-day AIRAC cycles: [(effective date, 'YYNN')], newest last, ending with the one in effect today."""
    today = today or dt.date.today()
    d, out, year, n = dt.date(2025, 1, 23), [], 2025, 1        # 2501 took effect on Jan 23, 2025
    while d <= today:
        if d.year != year: year, n = d.year, 1
        out.append((d, f"{year % 100:02d}{n:02d}")); d += dt.timedelta(days=28); n += 1
    return out


# ---------- small CSV helpers (NASR column names are looked up, not assumed) ----------
def rows(blob, member_re):
    z = zipfile.ZipFile(io.BytesIO(blob))
    names = [n for n in z.namelist() if re.search(member_re, n.split("/")[-1], re.I)]
    if not names:
        # some NASR zips hold another zip inside
        for n in z.namelist():
            if n.lower().endswith(".zip"):
                try: return rows(z.read(n), member_re)
                except FileNotFoundError: pass
        raise FileNotFoundError(f"{member_re} not in {z.namelist()[:12]}")
    txt = z.read(names[0]).decode("latin-1").lstrip("\ufeff").replace("\u00ef\u00bb\u00bf", "", 1)
    r = list(csv.DictReader(io.StringIO(txt)))
    META["headers"][names[0].split("/")[-1]] = list(r[0].keys()) if r else []
    return r


def col(sample, *cands):
    keys = list(sample.keys())
    for c in cands:
        if c in keys: return c
    for c in cands:
        for k in keys:
            if c in k: return k
    return None


def num(v):
    try: return float(str(v).strip())
    except Exception: return None


def r4(v): return round(v, 4)


# ---------- 1. NASR: airports, fixes, navaids, airways, procedures ----------
pts = defaultdict(list)        # ID -> [[lat, lon, kind], ...]
apts = {}
MAPPTS = []                    # for the vector flight map: [id, lat, lon, kind, extra] (A airport: 1 towered/0; F fix; V navaid: "type freq")


def add_pt(i, lat, lon, kind):
    i = (i or "").strip().upper()
    if not i or lat is None or lon is None or not (-90 <= lat <= 90): return
    p = [r4(lat), r4(lon), kind]
    for q in pts[i]:
        if q[2] == kind and abs(q[0] - p[0]) < .02 and abs(q[1] - p[1]) < .02: return
    pts[i].append(p)


def nasr_zip(stamp, kind):
    return get(f"https://nfdc.faa.gov/webContent/28DaySub/extra/{stamp}_{kind}_CSV.zip")


def load_nasr():
    cyc = airac()
    for eff, _ in reversed(cyc[-2:]):                     # the one in effect; the one before if it isn't posted yet
        stamp = eff.strftime("%d_%b_%Y")
        try: apt_blob = nasr_zip(stamp, "APT"); break
        except Exception: problem(f"NASR {stamp} not available")
    else:
        raise SystemExit("no NASR cycle could be downloaded")
    META["nasr"] = stamp; print("NASR", stamp, flush=True)

    # airports + runway ends
    A = rows(apt_blob, r"^APT_BASE\.csv$")
    s = A[0]; cid, cicao, cname, clat, clon, celev, ctype = (col(s, "ARPT_ID"), col(s, "ICAO_ID"), col(s, "ARPT_NAME"), col(s, "LAT_DECIMAL"),
                                                             col(s, "LONG_DECIMAL"), col(s, "ELEV"), col(s, "SITE_TYPE_CODE"))
    ctwr, cuse = col(s, "TWR_TYPE_CODE"), col(s, "FACILITY_USE_CODE")
    for r in A:
        i, lat, lon = r[cid].strip(), num(r[clat]), num(r[clon])
        if not i or lat is None: continue
        icao = (r.get(cicao) or "").strip() if cicao else ""
        typ = (r.get(ctype) or "A").strip() if ctype else "A"
        if typ not in ("A", "") and not icao: continue           # heliports, seaplane bases etc. only if they have an ICAO code
        apts[i] = {"i": icao, "n": (r.get(cname) or "").strip().title(), "p": [r4(lat), r4(lon)], "e": num(r.get(celev)) if celev else None, "r": []}
        add_pt(i, lat, lon, "A")
        if icao and icao != i: add_pt(icao, lat, lon, "A")
        twr = (r.get(ctwr) or "").strip().upper() if ctwr else ""
        if typ in ("A", ""): MAPPTS.append([icao or i, r4(lat), r4(lon), "A", (1 if twr.startswith("ATCT") else 0) + (2 if cuse and (r.get(cuse) or "").strip() == "PR" else 0)])
    try:
        E = rows(apt_blob, r"^APT_RWY_END\.csv$"); s = E[0]
        cid, cend, clat, clon, chdg, celev = (col(s, "ARPT_ID"), col(s, "RWY_END_ID"), col(s, "LAT_DECIMAL"), col(s, "LONG_DECIMAL"),
                                              col(s, "TRUE_ALIGNMENT"), col(s, "RWY_END_ELEV"))
        n = 0
        for r in E:
            a = apts.get(r[cid].strip()); lat, lon = num(r[clat]), num(r[clon])
            if not a or lat is None or lon is None: continue
            a["r"].append([r[cend].strip(), r4(lat), r4(lon), num(r.get(chdg)) if chdg else None, num(r.get(celev)) if celev else None]); n += 1
        META["counts"]["runway_ends"] = n
    except Exception as e: problem(f"runway ends: {e}")
    META["counts"]["airports"] = len(apts)

    # fixes
    F = rows(nasr_zip(stamp, "FIX"), r"^FIX_BASE\.csv$"); s = F[0]
    cid, clat, clon = col(s, "FIX_ID"), col(s, "LAT_DECIMAL"), col(s, "LONG_DECIMAL")
    for r in F:
        add_pt(r[cid], num(r[clat]), num(r[clon]), "F")
        if num(r[clat]) is not None and num(r[clon]) is not None: MAPPTS.append([r[cid].strip().upper(), r4(num(r[clat])), r4(num(r[clon])), "F", ""])
    META["counts"]["fixes"] = len(F)

    # navaids
    N = rows(nasr_zip(stamp, "NAV"), r"^NAV_BASE\.csv$"); s = N[0]
    cid, clat, clon = col(s, "NAV_ID"), col(s, "LAT_DECIMAL"), col(s, "LONG_DECIMAL")
    ctyp, cfreq = col(s, "NAV_TYPE"), col(s, "FREQ")
    for r in N:
        add_pt(r[cid], num(r[clat]), num(r[clon]), "V")
        if num(r[clat]) is not None and num(r[clon]) is not None:
            MAPPTS.append([r[cid].strip().upper(), r4(num(r[clat])), r4(num(r[clon])), "V", ((r.get(ctyp) or "").strip() if ctyp else "") + " " + ((r.get(cfreq) or "").strip() if cfreq else "")])
    META["counts"]["navaids"] = len(N)
    return stamp


def near_pt(i, ref):
    """the point named i nearest to ref (lat, lon); any if no ref"""
    c = pts.get((i or "").strip().upper())
    if not c: return None
    if ref is None: return c[0]
    return min(c, key=lambda p: (p[0] - ref[0]) ** 2 + ((p[1] - ref[1]) * .75) ** 2)


def chain(ids, hint=None):
    """[id, ...] in order → [[id, lat, lon], ...], each name resolved near the one before"""
    out, ref = [], hint
    for i in ids:
        p = near_pt(i, ref)
        if p: out.append([i, p[0], p[1]]); ref = p
    return out


def load_airways(stamp):
    blob = nasr_zip(stamp, "AWY"); awy = {}
    try:
        B = rows(blob, r"^AWY_BASE\.csv$"); s = B[0]
        cid, cloc, cstr = col(s, "AWY_ID"), col(s, "AWY_LOCATION"), col(s, "AIRWAY_STRING")
        if cstr:
            for r in B:
                i = r[cid].strip().upper(); loc = (r.get(cloc) or "C").strip() if cloc else "C"
                if not i or (i in awy and loc != "C"): continue
                c = chain(r[cstr].split())
                if len(c) >= 2: awy[i] = c
    except Exception as e: problem(f"AWY_BASE: {e}")
    if not awy:                                           # build from the segment list instead
        try:
            S = rows(blob, r"^AWY_SEG"); s = S[0]
            cid, cseq, cpt, cloc = col(s, "AWY_ID"), col(s, "POINT_SEQ", "SEQ"), col(s, "FROM_POINT", "POINT_ID", "POINT"), col(s, "AWY_LOCATION")
            seq = defaultdict(list)
            for r in S:
                if cloc and (r.get(cloc) or "C").strip() not in ("C", ""): continue
                seq[r[cid].strip().upper()].append((num(r[cseq]) or 0, r[cpt].strip()))
            for i, L in seq.items():
                c = chain([p for _, p in sorted(L)])
                if len(c) >= 2: awy[i] = c
        except Exception as e: problem(f"AWY_SEG: {e}")
    META["counts"]["airways"] = len(awy)
    chunked("awy", awy)


def load_procs(stamp):
    procs = {}
    for kind in ("DP", "STAR"):
        try:
            R = rows(nasr_zip(stamp, kind), rf"^{kind}_RTE\.csv$")
        except Exception as e:
            problem(f"{kind}: {e}"); continue
        s = R[0]
        ccode = col(s, f"{kind}_COMPUTER_CODE", "COMPUTER_CODE")
        cpart, ctr, cseq, cpt, cbseq, croute = (col(s, "ROUTE_PORTION_TYPE"), col(s, "TRANSITION_COMPUTER_CODE"), col(s, "POINT_SEQ"),
                                                col(s, "POINT"), col(s, "BODY_SEQ"), col(s, "ROUTE_NAME"))
        if not (ccode and cpt):
            problem(f"{kind}_RTE: unknown columns"); continue
        groups = defaultdict(list)
        for r in R:
            code = (r.get(ccode) or "").strip().upper()
            names = [x for x in re.split(r"[.\s]", code) if re.fullmatch(r"[A-Z]{2,6}\d", x)]
            if not names: continue
            name = names[0]
            part = (r.get(cpart) or "").upper() if cpart else ""
            tcode = (r.get(ctr) or "").strip().upper() if ctr else ""
            tfix = next((x for x in re.split(r"[.\s]", tcode) if x and x != name and not re.fullmatch(r"[A-Z]{2,6}\d", x)), "")
            body = "BODY" in part or not tfix
            key = (name, "b" if body else "t:" + tfix, ((r.get(cbseq) or "") if cbseq else "") + "|" + ((r.get(croute) or "") if croute and body else ""))
            groups[key].append((num(r.get(cseq)) if cseq else 0, r[cpt].strip().upper()))
        for (name, g, _), L in groups.items():
            P = procs.setdefault(name, {"k": kind if kind == "STAR" else "SID", "b": [], "t": {}})
            ids, seen = [], set()
            for _, p in sorted(L, key=lambda x: x[0] or 0):           # flight order; a point listed twice is kept once
                if p and not p.startswith("RW") and p not in seen: seen.add(p); ids.append(p)
            c = chain(ids)
            if not c: continue
            if g == "b":                                         # each runway's branch of the body kept apart; the app picks the one that fits
                if [x[0] for x in c] not in [[y[0] for y in b] for b in P["b"]]: P["b"].append(c)
            else:
                P["t"][g[2:]] = c
        META["counts"][kind.lower()] = sum(1 for v in procs.values() if v["k"] == ("STAR" if kind == "STAR" else "SID"))
    chunked("proc", procs)


# ---------- 2. preferred routes + CDRs ----------
def faa_id(a):
    a = (a or "").strip().upper()
    return a[1:] if len(a) == 4 and a[0] == "K" and a[1:] in apts else a


def load_routes():
    routes = defaultdict(lambda: defaultdict(list))
    seen = set()

    def add(o, d, r, t, n="", c=""):
        o, d, r = faa_id(o), faa_id(d), " ".join((r or "").upper().split())
        if not o or not d or not r or (o, d, r) in seen: return
        seen.add((o, d, r))
        e = {"r": r, "t": t}
        if n: e["n"] = n
        if c: e["c"] = c
        routes[o][d].append(e)

    try:
        P = list(csv.DictReader(io.StringIO(get("https://www.fly.faa.gov/rmt/data_file/prefroutes_db.csv").decode("utf-8-sig", "replace"))))
        META["headers"]["prefroutes_db.csv"] = list(P[0].keys()) if P else []
        for r in P:
            n = " · ".join(x for x in [(r.get("Area") or "").strip(), ("alt " + r["Altitude"].strip()) if (r.get("Altitude") or "").strip() else "",
                                       (r.get("Aircraft") or "").strip(), (r.get("Direction") or "").strip(),
                                       ("hours " + r["Hours1"].strip()) if (r.get("Hours1") or "").strip() else ""] if x)
            add(r.get("Orig"), r.get("Dest"), r.get("Route String"), (r.get("Type") or "").strip() or "PREF", n)
        META["counts"]["preferred"] = len(P)
    except Exception as e: problem(f"preferred routes: {e}")
    try:
        C = list(csv.DictReader(io.StringIO(get("https://www.fly.faa.gov/rmt/data_file/codedswap_db.csv").decode("utf-8-sig", "replace"))))
        META["headers"]["codedswap_db.csv"] = list(C[0].keys()) if C else []
        for r in C:
            n = " · ".join(x for x in [("play " + r["Play"].strip()) if (r.get("Play") or "").strip() else "",
                                       "coordination required" if (r.get("CoordReq") or "").strip() == "Y" else ""] if x)
            add(r.get("Orig"), r.get("Dest"), r.get("Route String"), "CDR", n, (r.get("RCode") or "").strip())
        META["counts"]["cdr"] = len(C)
    except Exception as e: problem(f"CDRs: {e}")
    for o, by in routes.items(): write(f"routes/{o}.json", by)
    META["counts"]["route_origins"] = len(routes)


# ---------- 3. airport diagrams (d-TPP) ----------
def load_apd():
    apd = {}
    for _, cyc in reversed(airac()[-2:]):
        try: x = get(f"https://aeronav.faa.gov/d-tpp/{cyc}/xml_data/d-tpp_Metafile.xml", tries=2, timeout=240)
        except Exception: problem(f"d-TPP {cyc} metafile not available"); continue
        for _, el in ET.iterparse(io.BytesIO(x)):
            if el.tag != "airport_name": continue
            ident = (el.get("apt_ident") or el.get("ID") or "").upper()
            for rec in el.findall("record"):
                if (rec.findtext("chart_code") or "") == "APD" and ident:
                    apd[ident] = f"https://aeronav.faa.gov/d-tpp/{cyc}/{rec.findtext('pdf_name')}"
                    icao = (el.get("icao_ident") or "").upper()
                    if icao: apd[icao] = apd[ident]
                    break
            el.clear()
        META["dtpp"] = cyc; break
    META["counts"]["diagrams"] = len(apd)
    write("apd.json", apd)


# ---------- 4. instrument approaches (FAA CIFP, ARINC 424) ----------
# aero/iap/<C>.json   {"JFK": {"I31R": {"n": "ILS 31R", "ty": "ILS", "rw": "31R", "va": 3.0,
#                       "f": [[fix, lat, lon, alt, alt2, altdesc, role], ...]   final approach (IF/FAF → runway / MAP)
#                       "m": [[fix, lat, lon, alt, alt2, altdesc, role], ...]   missed approach
#                       "t": {"CRI": [[...], ...]}}}                            transitions, by name
IAP_TYPES = {"I": "ILS", "L": "LOC", "R": "RNAV (GPS)", "H": "RNAV (RNP)", "V": "VOR", "D": "VOR/DME", "N": "NDB",
             "Q": "NDB/DME", "B": "LOC BC", "X": "LDA", "U": "SDF", "P": "GPS", "S": "VOR", "J": "GLS", "T": "TACAN", "W": "MLS"}
LL_RE = re.compile(r"([NS])(\d{2})(\d{2})(\d{2})(\d{2})([EW])(\d{3})(\d{2})(\d{2})(\d{2})")
PATHS = {"IF", "TF", "CF", "DF", "FA", "FC", "FD", "FM", "CA", "CD", "CI", "CR", "RF", "AF", "VA", "VD", "VI", "VM", "VR", "PI", "HA", "HF", "HM"}


def ll(text):
    m = LL_RE.search(text)
    if not m: return None
    g = m.groups()
    la = int(g[1]) + int(g[2]) / 60 + (int(g[3]) + int(g[4]) / 100) / 3600
    lo = int(g[6]) + int(g[7]) / 60 + (int(g[8]) + int(g[9]) / 100) / 3600
    return [r4(-la if g[0] == "S" else la), r4(-lo if g[5] == "W" else lo)]


def alt_ft(v):
    v = v.strip()
    if not v: return None
    if v.startswith("FL"):
        try: return int(v[2:]) * 100
        except ValueError: return None
    try: return int(v)
    except ValueError: return None


def cifp_blob():
    for d, _ in reversed(airac()[-2:]):
        url = f"https://aeronav.faa.gov/Upload_313-d/cifp/CIFP_{d.strftime('%y%m%d')}.zip"
        try:
            return get(url, tries=2, timeout=300), url
        except Exception:
            problem(f"CIFP {d} not available")
    return None, None


def load_cifp():
    blob, url = cifp_blob()
    if not blob: return
    META["cifp"] = url
    z = zipfile.ZipFile(io.BytesIO(blob))
    name = next((n for n in z.namelist() if re.search(r"FAACIFP", n, re.I)), None)
    if not name:
        problem("CIFP: no FAACIFP file in the zip"); return
    lines = z.read(name).decode("latin-1").splitlines()
    fixes, legs = {}, defaultdict(list)
    icao_to_id = {v.get("i"): k for k, v in apts.items() if v.get("i")}
    sample = []
    for r in lines:
        if len(r) < 120 or r[0] != "S": continue
        sec = r[4]
        cont = r[38] if r[4:5] == "P" and r[12] == "F" else r[21]       # continuation number: col 39 on procedure legs, col 22 elsewhere
        if sec == "E" and r[5] == "A":                                   # enroute waypoint
            p = ll(r[32:52])
            if p: fixes.setdefault(("W", r[13:18].strip(), ""), p)
        elif sec == "D":                                                  # navaids: VHF (VOR/DME) and NDB
            p = ll(r[32:52]) or ll(r[55:75])
            if p: fixes.setdefault(("V" if r[5] == " " else "N", r[13:17].strip(), ""), p)
        elif sec == "P":
            apt, sub = r[6:10].strip(), r[12]
            if sub == "C":
                p = ll(r[32:52])
                if p: fixes[("W", r[13:18].strip(), apt)] = p
            elif sub == "N":
                p = ll(r[32:52])
                if p: fixes[("N", r[13:17].strip(), apt)] = p
            elif sub == "G" and cont in "01":
                p = ll(r[32:52])
                if p: fixes[("R", r[13:18].strip(), apt)] = p
            elif sub == "A" and cont in "01":
                p = ll(r[32:52])
                if p: fixes[("A", apt, apt)] = p
            elif sub == "F" and cont in "01":
                pt = r[47:49]
                if pt not in PATHS: continue
                ident, rtype, trans = r[13:19].strip(), r[19], r[20:25].strip()
                fix, fsec, fsub = r[29:34].strip(), r[36], r[37]
                va = r[102:106].strip()
                legs[(apt, ident)].append({"seq": int(r[26:29]) if r[26:29].strip().isdigit() else 0, "rt": rtype, "tr": trans, "fix": fix,
                                           "fs": fsec + fsub, "desc": r[39:43], "pt": pt, "ad": r[82].strip(), "a1": alt_ft(r[84:89]),
                                           "a2": alt_ft(r[89:94]), "va": va})
                if apt == "KJFK" and ident.startswith("I31R") and len(sample) < 6: sample.append(r)
    META["cifp_sample"] = sample

    def where(fix, fs, apt, ref):
        kinds = {"PC": ["W"], "EA": ["W"], "D ": ["V"], "DB": ["N"], "PN": ["N"], "PG": ["R"], "PA": ["A"]}.get(fs, ["W", "V", "N", "R"])
        for k in kinds:
            for key in ((k, fix, apt), (k, fix, "")):
                if key in fixes: return fixes[key]
        p = near_pt(fix, ref) if ref else None
        return [p[0], p[1]] if p else None

    out, n = defaultdict(dict), 0
    for (apt, ident), L in legs.items():
        aid = icao_to_id.get(apt) or (apt[1:] if len(apt) == 4 and apt[0] == "K" else apt)
        A = apts.get(aid)
        ref = A["p"] if A else fixes.get(("A", apt, apt))
        m = re.match(r"([A-Z])(\d{2}[LRC]?)", ident)
        ty = IAP_TYPES.get(ident[0], ident[0])
        rw = m.group(2) if m else ""
        P = {"n": f"{ty} {('RWY ' + rw) if rw else ''}{(' ' + ident[len(m.group(0)):].strip('-')) if m and len(ident) > len(m.group(0)) else ''}".strip(),
             "ty": ty, "rw": rw, "f": [], "m": [], "t": {}}
        L.sort(key=lambda x: (x["rt"] == "A", x["tr"], x["seq"]))
        fin = [x for x in L if x["rt"] != "A"]
        missed = False
        for x in fin:
            p = where(x["fix"], x["fs"], apt, ref) if x["fix"] else None
            role = "MAP" if x["desc"][3:4] == "M" else "FAF" if x["desc"][3:4] == "F" else "IAF" if x["desc"][3:4] == "A" else "IF" if x["desc"][3:4] == "I" else "RW" if x["fix"].startswith("RW") else ""
            row = [x["fix"], p[0] if p else None, p[1] if p else None, x["a1"], x["a2"], x["ad"], role]
            (P["m"] if missed else P["f"]).append(row)
            if x["va"] and x["va"].lstrip("-").isdigit() and not missed:
                try: P["va"] = round(abs(int(x["va"])) / 100, 2)
                except ValueError: pass
            if role in ("MAP", "RW") or (x["fix"].startswith("RW") and not missed): missed = True
        for x in L:
            if x["rt"] != "A" or not x["tr"]: continue
            p = where(x["fix"], x["fs"], apt, ref) if x["fix"] else None
            role = "IAF" if x["desc"][3:4] == "A" else ""
            P["t"].setdefault(x["tr"], []).append([x["fix"], p[0] if p else None, p[1] if p else None, x["a1"], x["a2"], x["ad"], role])
        if P["f"]:
            out[aid][ident] = P; n += 1
    META["counts"]["approaches"] = n
    META["counts"]["approach_airports"] = len(out)
    chunked("iap", dict(out))


# ---------- 6. the vector flight map: everything above plus Class B / C / D airspace, cut into 2° squares ----------
def load_airspace():
    """Class B, C and D from the FAA's open airspace data (ADDS / AIS ArcGIS hub). Coordinates rounded to ~100 m."""
    base = "https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/Class_Airspace/FeatureServer/0/query"
    out, off = [], 0
    while off < 20000:
        q = ("?where=" + urllib.parse.quote("CLASS IN ('B','C','D')") + "&outFields=CLASS,NAME,UPPER_VAL,LOWER_VAL,LOWER_DESC,LOCAL_TYPE"
             + f"&f=geojson&geometryPrecision=3&resultOffset={off}&resultRecordCount=1000")
        j = json.loads(get(base + q))
        F = j.get("features") or []
        for f in F:
            g, pr = f.get("geometry"), f.get("properties") or {}
            if not g or g.get("type") not in ("Polygon", "MultiPolygon"): continue
            lo = pr.get("LOWER_VAL"); lo = 0 if (lo in (None, "", -9998) or str(pr.get("LOWER_DESC") or "").upper().startswith("SFC")) else lo
            out.append({"type": "Feature", "geometry": g, "properties": {"c": pr.get("CLASS"), "n": (pr.get("NAME") or "").title(),
                        "u": pr.get("UPPER_VAL"), "l": lo}})
        if len(F) < 1000: break
        off += 1000
    META["counts"]["airspace"] = len(out)
    return out


def simplify(ring, tol=.0012):
    """Douglas-Peucker (~130 m) after dropping repeated points: the FAA outlines come with thousands of points per circle"""
    pts = []
    for c in ring:
        c = [round(c[0], 3), round(c[1], 3)]
        if not pts or c != pts[-1]: pts.append(c)
    if len(pts) < 5: return pts
    keep = [False] * len(pts); keep[0] = keep[-1] = True; stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop(); ax, ay = pts[i]; bx, by = pts[j]; dx, dy = bx - ax, by - ay; L = math.hypot(dx, dy) or 1e-9; best, k = 0, -1
        for m in range(i + 1, j):
            d = abs(dy * (pts[m][0] - ax) - dx * (pts[m][1] - ay)) / L if (dx or dy) else math.hypot(pts[m][0] - ax, pts[m][1] - ay)
            if d > best: best, k = d, m
        if best > tol and k > 0: keep[k] = True; stack += [(i, k), (k, j)]
    out = [q for q, kq in zip(pts, keep) if kq]
    return out if len(out) >= 4 else pts


def write_map_grid():
    cells = defaultdict(lambda: {"p": [], "a": []})
    key = lambda la, lo: f"{int(math.floor(la / 2) * 2)}_{int(math.floor(lo / 2) * 2)}"
    for p in MAPPTS: cells[key(p[1], p[2])]["p"].append(p)
    try: air = load_airspace()
    except Exception as e: problem(f"airspace: {e}"); air = []
    for i, f in enumerate(air):
        f["properties"]["id"] = i
        g = f["geometry"]
        if g["type"] == "Polygon": g["coordinates"] = [simplify(r) for r in g["coordinates"]]
        else: g["coordinates"] = [[simplify(r) for r in poly] for poly in g["coordinates"]]
        rings = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        xs = [c[0] for poly in rings for ring in poly for c in ring]; ys = [c[1] for poly in rings for ring in poly for c in ring]
        if not xs: continue
        for la in range(int(math.floor(min(ys) / 2) * 2), int(math.floor(max(ys) / 2) * 2) + 1, 2):
            for lo in range(int(math.floor(min(xs) / 2) * 2), int(math.floor(max(xs) / 2) * 2) + 1, 2):
                cells[f"{la}_{lo}"]["a"].append(f)
    for k, v in cells.items(): write(f"map/{k}.json", v)
    META["counts"]["map_cells"] = len(cells)


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    stamp = load_nasr()
    for step in (lambda: load_airways(stamp), lambda: load_procs(stamp), load_routes, load_apd, load_cifp):
        try: step()
        except Exception as e: problem(f"{getattr(step, '__name__', 'step')}: {e}")
    try: write_map_grid()
    except Exception as e: problem(f"map grid: {e}")
    chunked("pts", dict(pts))
    chunked("apt", apts)
    META["counts"]["points"] = len(pts)
    write("meta.json", META)
    print(json.dumps({k: v for k, v in META.items() if k != "headers"}, indent=1))
