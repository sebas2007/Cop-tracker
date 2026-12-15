#!/usr/bin/env python3
"""Build the traffic camera list for the app: every public state-DOT camera we know of.

Output (published to the `data` branch by the GitHub job):
  tc/index.json        {"t": ms, "tile": 2, "tiles": {"20_-37": 512, ...}, "sources": {...}}
  tc/<x>_<y>.json      [[lat, lon, name, image_url, video_url, source], ...]   (2° squares)

Every camera here is a public DOT traffic camera. A source failing never stops the others.
Sources (ported from the OSIRIS camera modules):
  OpenTrafficCamMap  AL, CA, DE, HI, IN (incl. ~216 around Indy), KY, OH, TN, WA   no key
  Oregon TripCheck, Virginia VDOT (live video), MassDOT, Kentucky KYTC, MnDOT     no key
  Caltrans (12 districts, live video), North Carolina DOT (live video)             no key
  NYC DOT (all 5 boroughs)                                                          no key
  511NY data hub (NY State incl. Long Island)            NY511_USER / NY511_PASS secrets
  State 511 developer APIs (same system in every state, free key each):
    Georgia GA511_KEY, Wisconsin WI511_KEY, Utah UT511_KEY, Louisiana LA511_KEY,
    Idaho ID511_KEY, Alaska AK511_KEY, New York NY511_KEY (adds live video links)
  Ohio OHGO   OHGO_KEY            Washington WSDOT   WSDOT_KEY
  Kansas KanDrive and Missouri MoDOT (both incl. Kansas City KC Scout), Illinois, Iowa (live video),
  Florida 511, Michigan MDOT, Maryland CHART (live video), South Carolina (live video), South Dakota,
  Montana, Austin TX, Arlington TX, Lawrence KS                                    no key
  A missing key just skips that state.
"""
import base64
import collections
import concurrent.futures as cf
import hashlib
import json
import math
import os
import pathlib
import re
import time
import urllib.parse
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "data" / "tc"
TILE = 2.0
UA = {"User-Agent": "LI-Heat-cameras/1.0 (personal traffic map)", "Accept": "application/json, text/xml, */*"}


def get(url, timeout=40, headers=None, raw=False):
    req = urllib.request.Request(url, headers={**UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        b = r.read()
    return b if raw else json.loads(b.decode("utf-8", "replace"))


def https(u):
    """The app runs on https: an http-only picture would be blocked, so ask for the https version."""
    u = (u or "").strip()
    return "https://" + u[7:] if u.startswith("http://") else u


def cam(lat, lon, name, img="", hls="", src=""):
    try:
        lat, lon = float(lat), float(lon)
    except (TypeError, ValueError):
        return None
    if not (-90 < lat < 90 and -180 < lon < 180) or (abs(lat) < .01 and abs(lon) < .01):
        return None
    img, hls = https(img), https(hls)
    if not img and not hls:
        return None
    return [round(lat, 5), round(lon, 5), (name or "Traffic camera").strip()[:80], img, hls, src]


# ---------- sources ----------
def otcm():
    d = get("https://raw.githubusercontent.com/AidanWelch/OpenTrafficCamMap/master/cameras/USA.json", 60)
    out = []
    for state, regions in d.items():
        for region, cams in (regions or {}).items():
            for c in cams or []:
                u = c.get("url") or ""
                if u.endswith(".svg"):
                    continue
                hls = u if u.endswith(".m3u8") else ""
                out.append(cam(c.get("latitude"), c.get("longitude"), c.get("description"), "" if hls else u, hls, f"{state} DOT"))
    return out


def oregon():
    d = get("https://tripcheck.com/Scripts/map/data/cctvinventory.js")
    return [cam(a.get("latitude"), a.get("longitude"), a.get("title") or a.get("name"),
                f"https://tripcheck.com/RoadCams/cams/{a['filename']}" if a.get("filename") else "", "", "Oregon DOT")
            for a in (f.get("attributes") or {} for f in d.get("features", []))]


def virginia():
    d = get("https://511.vdot.virginia.gov/services/map/layers/map/cams")
    out = []
    for f in d.get("features", []):
        p, g = f.get("properties") or {}, (f.get("geometry") or {}).get("coordinates") or [None, None]
        out.append(cam(g[1], g[0], p.get("name") or p.get("description"), p.get("image_url"), p.get("https_url") or "", "VDOT 511"))
    return out


def massachusetts():
    d = get("https://gisstg.massdot.state.ma.us/rh/rest/services/Hosted/MassDOT_Traffic_Cams/FeatureServer/0/query?f=geojson&where=1%3D1&outFields=*&outSR=4326")
    out = []
    for f in d.get("features", []):
        p, g = f.get("properties") or {}, (f.get("geometry") or {}).get("coordinates") or [None, None]
        out.append(cam(g[1], g[0], p.get("name") or p.get("description"), p.get("fulljpeg") or p.get("halfjpeg"), "", "MassDOT"))
    return out


def kentucky():
    d = get("https://kygisserver.ky.gov/arcgis/rest/services/WGS84WM_Services/Ky_WebCams_WGS84WM/MapServer/0/query?f=geojson&where=1%3D1&outFields=*&outSR=4326")
    return [cam(p.get("latitude"), p.get("longitude"), p.get("name") or p.get("highway"), p.get("snapshot"), "", "KYTC")
            for p in ((f.get("properties") or {}) for f in d.get("features", []))]


def minnesota():
    d = get("https://data.dot.state.mn.us/iris/camera_pub")
    return [cam(c.get("lat"), c.get("lon"), c.get("name"), c.get("pub_url"), "", "MnDOT") for c in d or []]


def caltrans():
    out = []
    for i in range(1, 13):
        try:
            d = get(f"https://cwwp2.dot.ca.gov/data/d{i}/cctv/cctvStatusD{i:02d}.json")
        except Exception:
            continue
        for item in d.get("data", []):
            c = item.get("cctv") or {}
            if str(c.get("inService", "")).lower() != "true":
                continue
            loc, im = c.get("location") or {}, c.get("imageData") or {}
            out.append(cam(loc.get("latitude"), loc.get("longitude"), loc.get("locationName"),
                           (im.get("static") or {}).get("currentImageURL"), im.get("streamingVideoURL") or "", "Caltrans"))
        time.sleep(.3)
    return out


def north_carolina():
    out, off = [], 0
    while True:
        d = get("https://services.arcgis.com/NuWFvHYDMVmmxMeM/ArcGIS/rest/services/NCDOT_Cameras/FeatureServer/0/query"
                f"?where=1%3D1&outFields=*&f=json&resultRecordCount=2000&resultOffset={off}")
        feats = d.get("features", [])
        for f in feats:
            a = {k.lower(): v for k, v in (f.get("attributes") or {}).items()}     # NCDOT capitalizes field names (CameraStatus, ImageUrl…)
            st = str(a.get("camerastatus") or "")
            if st and not st.lower().startswith(("active", "online", "enabled")):
                continue
            if str(a.get("imagestatus") or "").lower() in ("old", "stale", "offline"):
                continue
            img = a.get("imageurl") or a.get("snapshotaddress") or (f"https://cfms.services.ncdot.gov/snapshots/chan-{a['cameraid']}_h.jpg" if a.get("cameraid") else "")
            out.append(cam(a.get("latitude"), a.get("longitude"), " · ".join(x for x in (a.get("highway"), a.get("locationname") or a.get("description")) if x),
                           img, a.get("videohlsuri") or "", "NCDOT"))
        if len(feats) < 2000 or not d.get("exceededTransferLimit", len(feats) == 2000):
            break
        off += 2000
    return out


def nyc():
    last = None
    for url in ("https://webcams.nyctmc.org/api/cameras", "https://nyctmc.org/api/cameras"):
        try:
            d = get(url)
            break
        except Exception as e:
            last = e
    else:
        raise last
    out = []
    for c in d if isinstance(d, list) else d.get("cameras", []):
        if c.get("isOnline") in (False, "false"):
            continue
        cid = c.get("id")
        img = c.get("imageUrl") or (f"https://nyctmc.org/api/cameras/{cid}/image" if cid else "")
        out.append(cam(c.get("latitude"), c.get("longitude"), c.get("name"), img, "", "NYC DOT"))
    return out


def ny511():
    user, pw = os.environ.get("NY511_USER"), os.environ.get("NY511_PASS")
    if not user or not pw:
        raise RuntimeError("NY511_USER / NY511_PASS not set (GitHub secrets)")
    auth = "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode()
    xml = get("https://nysdot.carsprogram.org/hub/data/cctv.xml", 60, {"Authorization": auth, "Accept": "text/xml"}, raw=True).decode("utf-8", "replace")

    def tag(b, n):
        m = re.search(rf"<{n}>([\s\S]*?)</{n}>", b)
        return re.sub(r"&amp;", "&", m.group(1)).strip() if m else ""

    def deg(v):
        try:
            f = float(v)
            return f / 1e6 if abs(f) > 1000 else f
        except ValueError:
            return None
    out = []
    for inv in re.findall(r"<cctvInventory>([\s\S]*?)</cctvInventory>", xml):
        owner = tag(inv, "organization-name") or "511NY"
        for it in re.findall(r"<inventory-item>([\s\S]*?)</inventory-item>", inv):
            vid = re.search(r"https://[^<\s\"]+\.m3u8[^<\s\"]*", it)
            img = tag(it, "url") or tag(it, "snapshot-url") or tag(it, "image-url")
            out.append(cam(deg(tag(it, "latitude")), deg(tag(it, "longitude")), tag(it, "device-name") or tag(it, "route-designator"),
                           "" if img.endswith(".m3u8") else img, vid.group(0).replace("&amp;", "&") if vid else "", f"511NY · {owner}"))
    return out


# ---------- keyed state APIs (free keys, stored as GitHub secrets) ----------
IBI = {  # state 511 sites that all run the same software: one adapter for all of them
    "Georgia": ("https://511ga.org", "GA511_KEY"),
    "Wisconsin": ("https://511wi.gov", "WI511_KEY"),
    "Utah": ("https://udottraffic.utah.gov", "UT511_KEY"),
    "Louisiana": ("https://511la.org", "LA511_KEY"),
    "Idaho": ("https://511.idaho.gov", "ID511_KEY"),
    "Alaska": ("https://511.alaska.gov", "AK511_KEY"),
    "New York 511": ("https://511ny.org", "NY511_KEY"),
}


class NoKey(Exception):
    pass


def ibi511(state):
    base, env = IBI[state]
    key = os.environ.get(env, "").strip()
    if not key:
        raise NoKey(env)
    d = None
    for path in (f"/api/v2/get/cameras?key={key}&format=json", f"/api/getcameras?key={key}&format=json", f"/api/GetCameras?key={key}&format=json"):
        try:
            d = get(base + path, 90)
            break
        except Exception as e:
            last = e
    if d is None:
        raise last
    out = []
    for c in d if isinstance(d, list) else []:
        lat, lon = c.get("Latitude"), c.get("Longitude")
        name = c.get("Name") or c.get("Location") or c.get("RoadwayName") and f"{c.get('RoadwayName')} {c.get('DirectionOfTravel') or ''}".strip() or " ".join(x for x in (c.get("Roadway") or c.get("RoadwayName"), c.get("Direction") or c.get("DirectionOfTravel")) if x)
        views = c.get("Views") or [c]                           # newer answer: one camera with several views; older: flat
        for v in views:
            if str(v.get("Status", "Enabled")).lower() == "disabled" or v.get("Disabled") is True or v.get("Blocked") is True:
                continue
            if v.get("Id") is None and v.get("ID") is not None:   # older answer spells it ID
                v = {**v, "Id": v["ID"]}
            img = f"{base}/map/Cctv/{v.get('Id')}" if v.get("Id") is not None else v.get("Url", "")   # the snapshot picture
            desc = v.get("Description") if v.get("Description") not in (None, "", "N/A") else ""
            out.append(cam(lat, lon, f"{name} {('· ' + desc) if desc and len(views) > 1 else ''}".strip(), img, v.get("VideoUrl") or "", state))
    return out


def ohgo():
    key = os.environ.get("OHGO_KEY", "").strip()
    if not key:
        raise NoKey("OHGO_KEY")
    d = get(f"https://publicapi.ohgo.com/api/v1/cameras?api-key={key}&page-all=true", 90)
    out = []
    for c in d.get("results", []) if isinstance(d, dict) else d:
        name = c.get("location") or c.get("description") or "Ohio camera"
        for v in c.get("cameraViews") or []:
            img = v.get("largeUrl") or v.get("smallUrl") or ""
            out.append(cam(c.get("latitude"), c.get("longitude"), f"{name} · {v.get('direction')}" if v.get("direction") else name, img, "", "Ohio OHGO"))
    return out


def wsdot():
    key = os.environ.get("WSDOT_KEY", "").strip()
    if not key:
        raise NoKey("WSDOT_KEY")
    d = get(f"https://wsdot.wa.gov/Traffic/api/HighwayCameras/HighwayCamerasREST.svc/GetCamerasAsJson?AccessCode={key}", 90)
    out = []
    for c in d:
        if c.get("IsActive") is False:
            continue
        loc = c.get("CameraLocation") or {}
        out.append(cam(loc.get("Latitude") or c.get("DisplayLatitude"), loc.get("Longitude") or c.get("DisplayLongitude"),
                       c.get("Title"), c.get("ImageURL"), "", "Washington WSDOT"))
    return out


# ---------- free, no-key sources added Dec 2026 (Kansas City and more states) ----------
def _post(url, body, headers=None, timeout=60):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={**UA, "Content-Type": "application/json", **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def _text(v):
    import html as _h
    return re.sub(r"\s+", " ", re.sub(r"<[^>]*>", " ", _h.unescape(str(v or "")))).strip()


def arcgis(base, where="1=1", page=2000):
    """Every feature of a public ArcGIS layer as GeoJSON (pages through big layers)."""
    out, off = [], 0
    while off < 50000:                           # the server may send fewer than asked (its own page limit): ask until it sends none
        d = get(f"{base}/query?where={urllib.parse.quote(where)}&outFields=*&outSR=4326&f=geojson"
                f"&resultOffset={off}&resultRecordCount={page}", 90)
        fs = d.get("features") or []
        if not fs:
            break
        out += fs
        off += len(fs)
    return out


def _pt(f):
    g = f.get("geometry") or {}
    c = g.get("coordinates") if g.get("type") == "Point" else None
    return (c[1], c[0]) if c and len(c) >= 2 else (None, None)


def kandrive():
    """Kansas KanDrive (incl. KC Scout on the Kansas side): still pictures; its video links expire in minutes."""
    q = ("query MapFeatures($input: MapFeaturesArgs!) { mapFeaturesQuery(input: $input) { mapFeatures { tooltip uri __typename "
         "features { id geometry } ... on Camera { views { ... on CameraView { url title category } } } } error { message type } } }")
    body = [{"query": q, "variables": {"input": {"north": 40.01, "south": 36.99, "east": -94.58, "west": -102.06, "zoom": 10,
                                                 "layerSlugs": ["normalCameras"]}}}]
    d = _post("https://kandrive.gov/api/graphql", body, {"Referer": "https://kandrive.gov/"})
    d = d[0] if isinstance(d, list) else d
    out = []
    for m in ((d.get("data") or {}).get("mapFeaturesQuery") or {}).get("mapFeatures") or []:
        if m.get("__typename") != "Camera":
            continue
        g = ((m.get("features") or [{}])[0].get("geometry")) or {}
        c = g.get("coordinates") or []
        if g.get("type") != "Point" or len(c) < 2:
            continue
        views = [v for v in m.get("views") or [] if v.get("url") and ((v.get("category") or "IMAGE") == "IMAGE"
                                                                     or re.search(r"\.(jpe?g|png)(\?|$)", v["url"], re.I))]
        name = _text(m.get("tooltip")) or "Kansas camera"
        for v in views:
            t = _text(v.get("title"))
            out.append(cam(c[1], c[0], f"{name} · {t}" if t and len(views) > 1 and t != name else name, v["url"], "", "Kansas KanDrive"))
    return out


def modot():
    """Missouri MoDOT: KC Scout cameras (still pictures) and the rest of the state (live video)."""
    d = get("https://traveler.modot.org/timconfig/feed/desktop/StreamingCams2.json", 60)
    out = []
    for c in d if isinstance(d, list) else []:
        u = (c.get("html") or "").strip()
        name = (c.get("location") or "Missouri camera").replace("_", " ")
        m = re.search(r"/CameraStream/([A-Za-z0-9-]+?)(?:-[LH]Q)?$", u)
        if m:                                    # KC Scout: the stream needs a login, the picture doesn't
            out.append(cam(c.get("y"), c.get("x"), name, f"https://www.kcscout.net/TransSuite.VCS.CameraSnapshots/{m.group(1)}.jpg", "", "Missouri KC Scout"))
        elif u.endswith(".m3u8"):
            out.append(cam(c.get("y"), c.get("x"), name, "", u, "Missouri MoDOT"))
    return out


def illinois():
    out = []
    for f in arcgis("https://services2.arcgis.com/aIrBD8yn1TDTEXoz/arcgis/rest/services/TrafficCamerasTM_Public/FeatureServer/0"):
        p = f.get("properties") or {}
        if p.get("TooOld") in (True, "true", "True", 1):
            continue
        lat, lon = _pt(f)
        d = _text(p.get("CameraDirection"))
        out.append(cam(lat, lon, " · ".join(x for x in (_text(p.get("CameraLocation")), d) if x), p.get("SnapShot"), "", "Illinois DOT"))
    return out


def iowa():
    out = []
    for f in arcgis("https://services.arcgis.com/8lRhdTsQyJpO52F1/arcgis/rest/services/Traffic_Cameras_View/FeatureServer/0"):
        p = f.get("properties") or {}
        lat, lon = _pt(f)
        hls = p.get("VideoURL") or ""
        out.append(cam(lat or p.get("latitude"), lon or p.get("longitude"), _text(p.get("Desc_")), p.get("ImageURL"),
                       hls if ".m3u8" in hls else "", "Iowa DOT"))
    return out


def florida():
    out = []
    for f in arcgis("https://services.arcgis.com/3wFbqsFPLeKqOlIK/arcgis/rest/services/FL511_Traffic_Cameras/FeatureServer/0"):
        p = f.get("properties") or {}
        lat, lon = _pt(f)
        name = _text(p.get("DESCRIPT"))
        out.append(cam(lat or p.get("LATITUDE"), lon or p.get("LONGITUDE"), "" if name.lower() in ("[not provided]", "n/a") else name,
                       p.get("IMAGE"), "", "Florida 511"))
    return out


def michigan():
    d = get("https://mdotjboss.state.mi.us/MiDrive/camera/list", 60)
    rows = d if isinstance(d, list) else d.get("data") or []
    out = []
    for r in rows:
        ll = re.search(r"lat=(-?\d+(?:\.\d+)?)&(?:amp;)?lon=(-?\d+(?:\.\d+)?)", str(r.get("county") or ""))
        src = re.search(r"""\bsrc\s*=\s*["']([^"'<>]+)["']""", str(r.get("image") or ""), re.I)
        if not ll or not src:
            continue
        route, loc = _text(r.get("route")), _text(r.get("location"))
        out.append(cam(ll.group(1), ll.group(2), f"{route} {loc}".strip() if loc.startswith("@") else ", ".join(x for x in (route, loc) if x),
                       _text(src.group(1)), "", "Michigan MDOT"))
    return out


def maryland():
    d = get("https://chartexp1.sha.maryland.gov/CHARTExportClientService/getCameraMapDataJSON.do", 60)
    out = []
    for c in d.get("data") or []:
        cid, ip = str(c.get("id") or ""), str(c.get("cctvIp") or "")
        if c.get("opStatus") != "OK" or c.get("commMode") != "ONLINE" or not re.fullmatch(r"[0-9a-fA-F]{8,64}", cid) \
                or not re.fullmatch(r"[a-z0-9.-]+\.sha\.maryland\.gov", ip):
            continue
        out.append(cam(c.get("lat"), c.get("lon"), _text(c.get("description")), "", f"https://{ip}/rtplive/{cid}/playlist.m3u8", "Maryland CHART"))
    return out


def south_carolina():
    d = get("https://sc.cdn.iteris-atis.com/geojson/icons/metadata/icons.cameras.geojson", 60)
    out = []
    for f in d.get("features") or []:
        p = f.get("properties") or {}
        if p.get("active") is False:
            continue
        lat, lon = _pt(f)
        img = re.sub(r"/thumbs/([A-Za-z0-9_-]+)\.flv\.png$", r"/\1.png", p.get("image_url") or "")
        out.append(cam(lat, lon, _text(p.get("description")) or _text(p.get("name")), img,
                       "" if p.get("problem_stream") else p.get("https_url") or "", "South Carolina DOT"))
    return out


def atis_sites(st, label):
    d = get(f"https://{st}.cdn.iteris-atis.com/geojson/icons/metadata/icons.cameras.geojson", 60)
    out = []
    for f in d.get("features") or []:
        p = f.get("properties") or {}
        lat, lon = _pt(f)
        name = _text(p.get("name")) or _text(p.get("route"))
        views = [v for v in p.get("cameras") or [] if isinstance(v, dict) and v.get("image")]
        for v in views:
            t = _text(v.get("description"))
            out.append(cam(lat, lon, f"{name} · {t}" if t and len(views) > 1 else name, v["image"], "", label))
    return out


def austin():
    d = get("https://data.austintexas.gov/resource/b4k4-adkb.json?camera_status=TURNED_ON&$limit=5000", 60)
    out = []
    for c in d:
        ll = (c.get("location") or {}).get("coordinates") or []
        if len(ll) >= 2:
            out.append(cam(ll[1], ll[0], _text(c.get("location_name")), c.get("screenshot_address"), "", "Austin TX"))
    return out


def arlington():
    out = []
    for f in arcgis("https://services.arcgis.com/jXi5GuMZwfCYtZP9/arcgis/rest/services/Traffic_Camera_Updates_view/FeatureServer/0"):
        p = f.get("properties") or {}
        if str(p.get("Status") or "").lower() in ("inactive", "offline", "down", "out of service"):
            continue
        lat, lon = _pt(f)
        out.append(cam(lat, lon, _text(p.get("Camera_Location")), p.get("Pic_URL"), "", "Arlington TX"))
    return out


def lawrence():
    out = []
    for f in arcgis("https://services.arcgis.com/8O9UlSTnqjKptoda/arcgis/rest/services/Traffic_Cameras/FeatureServer/4"):
        p = f.get("properties") or {}
        lat, lon = _pt(f)
        u = p.get("Hyperlink") or ""
        name = urllib.parse.unquote(re.sub(r"^GEN_", "", re.sub(r"\.(jpe?g|png)$", "", u.rsplit("/", 1)[-1], flags=re.I))).replace("_", " ")
        d = _text(p.get("Direction"))
        out.append(cam(lat, lon, f"{name} · {d}" if d else name, u, "", "Lawrence KS"))
    return out


def drop_dead(cams, src_names=("Indiana DOT",)):
    """Some states answer every broken camera with the same "stream not available" picture.
    Download each picture once (daily) and drop cameras that fail or send a placeholder shared by 5+ cameras."""
    check = [c for c in cams if c and c[3] and not c[4] and c[5] in src_names]
    if not check:
        return cams, 0

    def h(c):
        try:
            b = get(c[3], 15, {"Accept": "image/*"}, raw=True)
            return hashlib.md5(b).hexdigest() if len(b) > 500 else "tiny"
        except Exception:
            return "error"
    with cf.ThreadPoolExecutor(12) as ex:
        hashes = dict(zip(map(id, check), ex.map(h, check)))
    common = {k for k, n in collections.Counter(hashes.values()).items() if n >= 5}
    bad = {i for i, k in hashes.items() if k in ("error", "tiny") or k in common}
    return [c for c in cams if id(c) not in bad], len(bad)


SOURCES = [("OpenTrafficCamMap", otcm), ("NYC DOT", nyc), ("511NY", ny511), ("Oregon", oregon), ("Virginia", virginia),
           ("Massachusetts", massachusetts), ("Kentucky", kentucky), ("Minnesota", minnesota), ("Caltrans", caltrans), ("North Carolina", north_carolina),
           *[(st, (lambda st=st: ibi511(st))) for st in IBI], ("Ohio OHGO", ohgo), ("Washington WSDOT", wsdot),
           ("Kansas KanDrive", kandrive), ("Missouri MoDOT", modot), ("Illinois", illinois), ("Iowa", iowa), ("Florida", florida),
           ("Michigan", michigan), ("Maryland", maryland), ("South Carolina", south_carolina),
           ("South Dakota", lambda: atis_sites("sd", "South Dakota DOT")), ("Montana", lambda: atis_sites("mt", "Montana DOT")),
           ("Austin TX", austin), ("Arlington TX", arlington), ("Lawrence KS", lawrence)]


def build():
    cams, counts, errors, nokey = [], {}, [], []
    for name, fn in SOURCES:
        try:
            got = [c for c in fn() if c]
            cams += got
            counts[name] = len(got)
        except NoKey as e:
            nokey.append(str(e))
        except Exception as e:
            errors.append(f"{name}: {str(e)[:90] or e.__class__.__name__}")
    if not cams:
        raise RuntimeError("no cameras: " + "; ".join(errors))
    try:
        cams, dead = drop_dead(cams)
        if dead:
            counts["removed (offline)"] = dead
    except Exception as e:
        errors.append(f"offline check: {e}")
    # the same camera listed by two sources (e.g. NYC DOT + 511NY): keep the one with live video, else the first
    vid_at = {}                                                  # spots that have a live-video camera, by source
    for c in cams:
        if c[4]:
            vid_at.setdefault((round(c[0], 4), round(c[1], 4)), set()).add(c[5])
    cams = [c for c in cams if c[4] or not (vid_at.get((round(c[0], 4), round(c[1], 4)), set()) - {c[5]})]
    seen, uniq = {}, []
    for c in sorted(cams, key=lambda c: not c[4]):
        k = (round(c[0], 4), round(c[1], 4), c[3].split("?")[0] or c[4])
        if k not in seen:
            seen[k] = 1
            uniq.append(c)
    tiles = {}
    for c in uniq:
        tiles.setdefault(f"{math.floor(c[0] / TILE)}_{math.floor(c[1] / TILE)}", []).append(c)
    if OUT.exists():
        for f in OUT.glob("*.json"):
            f.unlink()
    OUT.mkdir(parents=True, exist_ok=True)
    for k, v in tiles.items():
        (OUT / f"{k}.json").write_text(json.dumps(v, separators=(",", ":")))
    (OUT / "index.json").write_text(json.dumps({"t": int(time.time() * 1000), "tile": TILE, "tiles": {k: len(v) for k, v in tiles.items()},
                                                "sources": counts, "errors": errors, "no_key": nokey}, separators=(",", ":")))
    video = sum(1 for c in uniq if c[4])
    msg = f"traffic cameras: {len(uniq):,} ({video:,} with live video) · " + ", ".join(f"{k} {v:,}" for k, v in counts.items())
    return msg + (f" · failed: {'; '.join(errors)}" if errors else "")


if __name__ == "__main__":
    print(build())
