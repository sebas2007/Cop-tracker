import json, urllib.request, time, collections, re
UA = {"User-Agent": "LI-Heat-cameras/1.0 (personal traffic map)", "Accept": "application/json, text/xml, */*"}
def go(label, url, data=None, headers=None, n=700):
    try:
        req = urllib.request.Request(url, data=data, headers={**UA, **(headers or {})})
        with urllib.request.urlopen(req, timeout=40) as r:
            b = r.read()
            print(f"### {label} {r.status} {r.headers.get('content-type')} acao={r.headers.get('access-control-allow-origin')} {len(b)}B")
            if n: print(b[:n].decode("utf-8", "replace"))
            return b
    except Exception as e:
        print(f"### {label} FAIL {e}")
        try: print(e.read()[:300])
        except Exception: pass

go("streamlock m3u8", "https://6ae15a015eed4.streamlock.net/live/100_@_S._Grand.stream/playlist.m3u8", headers={"Origin": "https://sebas2007.github.io"}, n=300)
go("modot tisvc", "https://traveler.modot.org/tisvc/api/Tms/CameraStream/M029NBC-07-LQ", headers={"Origin": "https://sebas2007.github.io"}, n=300)
QQ = lambda extra: 'query MapFeatures($input: MapFeaturesArgs!) { mapFeaturesQuery(input: $input) { mapFeatures { bbox tooltip uri __typename features { id geometry } ' + extra + ' } error { message type } } }'
for i, extra in enumerate(["... on Camera { views { url } }", "... on Camera { views { uri } }", "... on Camera { active views { title url category } }", "... on Camera { views(limit: 8) { ... on CameraView { url } } }", "... on Camera { views { ... on CameraView { url title category } } }", "... on Camera { views { __typename } }"]):
    body = json.dumps([{"query": QQ(extra), "variables": {"input": {"north": 39.1, "south": 39.0, "east": -94.6, "west": -94.7, "zoom": 13, "layerSlugs": ["normalCameras"]}}}]).encode()
    go(f"KD view q{i} {extra}", "https://kandrive.gov/api/graphql", body, {"Content-Type": "application/json", "Referer": "https://kandrive.gov/"}, 900)
q = 'query Cam($cameraId: ID!) { cameraQuery(cameraId: $cameraId) { camera { uri title views { uri url category title } } error { message } } }'
go("KD cameraQuery", "https://kandrive.gov/api/graphql", json.dumps([{"query": q, "variables": {"cameraId": "3762"}}]).encode(), {"Content-Type": "application/json", "Referer": "https://kandrive.gov/"}, 900)
body = json.dumps([{"query": QQ(""), "variables": {"input": {"north": 40.01, "south": 36.99, "east": -94.58, "west": -102.06, "zoom": 6, "layerSlugs": ["normalCameras"]}}}]).encode()
b = go("KD statewide z6", "https://kandrive.gov/api/graphql", body, {"Content-Type": "application/json", "Referer": "https://kandrive.gov/"}, 0)
if b:
    mf = json.loads(b)[0]["data"]["mapFeaturesQuery"]["mapFeatures"]; print(len(mf), collections.Counter(x["__typename"] for x in mf))
for zoom in (8, 10, 13):
    body = json.dumps([{"query": QQ(""), "variables": {"input": {"north": 40.01, "south": 36.99, "east": -94.58, "west": -102.06, "zoom": zoom, "layerSlugs": ["normalCameras"]}}}]).encode()
    b = go(f"KD statewide z{zoom}", "https://kandrive.gov/api/graphql", body, {"Content-Type": "application/json", "Referer": "https://kandrive.gov/"}, 0)
    if b:
        mf = json.loads(b)[0]["data"]["mapFeaturesQuery"]["mapFeatures"]; print(len(mf), collections.Counter(x["__typename"] for x in mf), [x for x in mf if x["__typename"] != "Camera"][:1])
for slug in ("incidents", "construction", "closures", "roadReports", "winterDriving", "crashes"):
    body = json.dumps([{"query": QQ(""), "variables": {"input": {"north": 40.01, "south": 36.99, "east": -94.58, "west": -102.06, "zoom": 10, "layerSlugs": [slug]}}}]).encode()
    go(f"KD slug {slug}", "https://kandrive.gov/api/graphql", body, {"Content-Type": "application/json", "Referer": "https://kandrive.gov/"}, 300)
b = go("ks events", "https://ks.carsprogram.org/carsapi_v1/api/events", n=0)
if b:
    d = json.loads(b); print("ks events", len(d)); print(json.dumps(d[0])[:3500])
    print(collections.Counter((e.get("headline") or {}).get("category") for e in d).most_common(20))
    acc = [e for e in d if (e.get("headline") or {}).get("category") in ("accidentsAndIncidents", "incident", "accident", "obstruction")]
    if acc: print("ACC", json.dumps(acc[0])[:3500])
for st in ("ia", "in", "mn", "ne", "co", "nh", "vt", "me", "nd", "ma", "nysdot", "id", "wy", "mt", "sd", "ok", "ar", "ky"):
    b = go(f"{st} events", f"https://{st}.carsprogram.org/carsapi_v1/api/events", n=0)
    if b:
        try: d = json.loads(b); print(st, len(d), collections.Counter((e.get("headline") or {}).get("category") for e in d).most_common(6))
        except Exception as e: print(st, "parse", e)
b = go("ks wzdx full", "https://ks.carsprogram.org/carsapi_v1/api/wzdx", n=0)
if b:
    d = json.loads(b); f = d.get("features", [])
    print("features", len(f)); print(json.dumps(f[:1])[:2000])
    print(collections.Counter((x.get("properties", {}).get("core_details") or {}).get("event_type") for x in f))
    print([x["geometry"]["type"] for x in f[:5]])
for lid in (0, 5, 9, 13):
    b = go(f"MoDOT L{lid}", f"https://mapping.modot.org/arcgis/rest/services/TravelerInformation/TravelerInformationMod/MapServer/{lid}/query?where=1%3D1&outFields=TYPE_CODE,LEVEL_OF_IMPACT_CODE,DISTRICT_ABBR,ATMS_SOURCE&f=json&returnGeometry=false", n=0)
    if b:
        d = json.loads(b); print(len(d.get("features", [])), collections.Counter((a["attributes"]["TYPE_CODE"], a["attributes"]["DISTRICT_ABBR"], a["attributes"]["ATMS_SOURCE"]) for a in d.get("features", [])).most_common(12))
b = go("MD events", "https://chartexp1.sha.maryland.gov/CHARTExportClientService/getEventMapDataJSON.do", n=0)
if b: d = json.loads(b)["data"]; print(len(d), collections.Counter(x.get("incidentType") for x in d).most_common(15))
b = go("AL events", "https://api.algotraffic.com/v4.0/TrafficEvents", n=0)
if b: d = json.loads(b); print(len(d), collections.Counter(x.get("type") for x in d).most_common(15)); print([ (x["title"], x.get("subTitle")) for x in d if x.get("type") != "Roadwork"][:4])
b = go("SC events?", "https://sc.cdn.iteris-atis.com/geojson/icons/metadata/icons.incident.geojson", n=400)
for k in ("incidents", "construction", "events", "rwis"):
    go(f"SD {k}", f"https://sd.cdn.iteris-atis.com/geojson/icons/metadata/icons.{k}.geojson", n=300)
    go(f"SC {k}", f"https://sc.cdn.iteris-atis.com/geojson/icons/metadata/icons.{k}.geojson", n=300)
b = go("ATIS sc cams", "https://sc.cdn.iteris-atis.com/geojson/icons/metadata/icons.cameras.geojson", n=0)
if b: f = json.loads(b)["features"]; print(len(f)); print(json.dumps(f[0])[:1500])
for st in ("sd", "mt"):
    b = go(f"ATIS {st}", f"https://{st}.cdn.iteris-atis.com/geojson/icons/metadata/icons.cameras.geojson", n=0)
    if b: f = json.loads(b)["features"]; print(len(f), sum(len(x["properties"].get("cameras") or []) for x in f))
    go(f"ATIS {st} rwis", f"https://{st}.cdn.iteris-atis.com/geojson/icons/metadata/icons.rwis.geojson", n=200)
b = go("MI", "https://mdotjboss.state.mi.us/MiDrive/camera/list", n=0)
if b: print("MI", len(json.loads(b)))
b = go("MD cams", "https://chartexp1.sha.maryland.gov/CHARTExportClientService/getCameraMapDataJSON.do", n=0)
if b: d = json.loads(b)["data"]; print("MD", len(d), collections.Counter(x.get("cctvIp") for x in d).most_common(5))
go("MD hls", "https://strmr5.sha.maryland.gov/rtplive/7a00a1dc01250075004d823633235daa/playlist.m3u8", n=300)
for nm, u in (("IL", "https://services2.arcgis.com/aIrBD8yn1TDTEXoz/arcgis/rest/services/TrafficCamerasTM_Public/FeatureServer/0"),
              ("IA", "https://services.arcgis.com/8lRhdTsQyJpO52F1/arcgis/rest/services/Traffic_Cameras_View/FeatureServer/0"),
              ("FL", "https://services.arcgis.com/3wFbqsFPLeKqOlIK/arcgis/rest/services/FL511_Traffic_Cameras/FeatureServer/0"),
              ("Arlington", "https://services.arcgis.com/jXi5GuMZwfCYtZP9/arcgis/rest/services/Traffic_Camera_Updates_view/FeatureServer/0"),
              ("Lawrence", "https://services.arcgis.com/8O9UlSTnqjKptoda/arcgis/rest/services/Traffic_Cameras/FeatureServer/4")):
    go(nm + " count", u + "/query?where=1%3D1&returnCountOnly=true&f=json", n=100)
    go(nm + " info", u + "?f=json", n=0)
b = go("Lawrence rec", "https://services.arcgis.com/8O9UlSTnqjKptoda/arcgis/rest/services/Traffic_Cameras/FeatureServer/4/query?where=1%3D1&outFields=*&f=geojson&resultRecordCount=1", n=2500)
go("Austin rec", "https://data.austintexas.gov/resource/b4k4-adkb.json?camera_status=TURNED_ON&$limit=1", n=2500)
go("Austin count", "https://data.austintexas.gov/resource/b4k4-adkb.json?$select=count(*)&camera_status=TURNED_ON", n=200)
go("Arlington rec", "https://services.arcgis.com/jXi5GuMZwfCYtZP9/arcgis/rest/services/Traffic_Camera_Updates_view/FeatureServer/0/query?where=1%3D1&outFields=*&f=geojson&resultRecordCount=1", n=1500)
go("KCScout snap2", "https://www.kcscout.net/TransSuite.VCS.CameraSnapshots/M029NBC-07.jpg", headers={"Referer": "https://sebas2007.github.io/"}, n=0)
