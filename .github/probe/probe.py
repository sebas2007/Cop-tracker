import json, urllib.request, sys, time
UA = {"User-Agent": "LI-Heat-cameras/1.0 (personal traffic map)", "Accept": "application/json, text/xml, */*"}
def go(label, url, data=None, headers=None, n=700):
    t = time.time()
    try:
        req = urllib.request.Request(url, data=data, headers={**UA, **(headers or {})})
        with urllib.request.urlopen(req, timeout=40) as r:
            b = r.read()
            print(f"### {label} {r.status} {r.headers.get('content-type')} acao={r.headers.get('access-control-allow-origin')} {len(b)}B {time.time()-t:.1f}s")
            print(b[:n].decode("utf-8", "replace"))
            return b
    except Exception as e:
        print(f"### {label} FAIL {e}")
Q = 'query MapFeatures($input: MapFeaturesArgs!) { mapFeaturesQuery(input: $input) { mapFeatures { bbox tooltip uri __typename features { id geometry } ... on Camera { views(limit: 8) { uri url category title sources { type src } } } } error { message type } } }'
def cars(host, slugs, box, zoom=12):
    body = json.dumps([{"query": Q, "variables": {"input": {"north": box[3], "south": box[1], "east": box[2], "west": box[0], "zoom": zoom, "layerSlugs": slugs, "nonClusterableUris": ["dashboard"]}}}]).encode()
    return go(f"CARS {host} {slugs} z{zoom}", f"https://{host}/api/graphql", body, {"Content-Type": "application/json", "Referer": f"https://{host}/"}, 1500)
KC = [-94.75, 38.95, -94.5, 39.15]
cars("kandrive.gov", ["normalCameras"], KC)
cars("www.kandrive.gov", ["normalCameras"], KC)
cars("kandrive.gov", ["normalCameras"], [-102.1, 36.99, -94.58, 40.0], 7)
for s in (["incidents"], ["roadReports"], ["constructionReports"], ["closures"], ["construction"], ["roadwork"], ["weatherWarnings"], ["truckers"]):
    cars("kandrive.gov", s, KC, 11)
go("CARS intro", "https://kandrive.gov/api/graphql", json.dumps({"query": "{ __schema { queryType { fields { name } } } }"}).encode(), {"Content-Type": "application/json"})
for h in ("511ia.org", "511mn.org", "511.nebraska.gov", "511in.org", "www.cotrip.org", "newengland511.org", "511ny.org", "www.511pa.com", "travel.dot.nd.gov", "511.idaho.gov", "kscam.carsprogram.org"):
    cars(h, ["normalCameras"], [-180, 0, 0, 80], 5)
go("MoDOT cams", "https://traveler.modot.org/timconfig/feed/desktop/StreamingCams2.json", n=1500)
go("MoDOT inc layer 5", "https://mapping.modot.org/arcgis/rest/services/TravelerInformation/TravelerInformationMod/MapServer/5/query?where=1%3D1&outFields=*&f=geojson&outSR=4326&resultRecordCount=3", n=2500)
go("MoDOT inc layer 0", "https://mapping.modot.org/arcgis/rest/services/TravelerInformation/TravelerInformationMod/MapServer/0/query?where=1%3D1&outFields=*&f=geojson&outSR=4326&resultRecordCount=2", n=1500)
go("KCScout snap", "https://www.kcscout.net/TransSuite.VCS.CameraSnapshots/M029NBC-07.jpg", n=0)
go("IL", "https://services2.arcgis.com/aIrBD8yn1TDTEXoz/arcgis/rest/services/TrafficCamerasTM_Public/FeatureServer/0/query?where=1%3D1&outFields=*&f=geojson&resultRecordCount=2")
go("IA", "https://services.arcgis.com/8lRhdTsQyJpO52F1/arcgis/rest/services/Traffic_Cameras_View/FeatureServer/0/query?where=1%3D1&outFields=*&f=geojson&resultRecordCount=2", n=1500)
go("FL", "https://services.arcgis.com/3wFbqsFPLeKqOlIK/arcgis/rest/services/FL511_Traffic_Cameras/FeatureServer/0/query?where=1%3D1&outFields=*&f=geojson&resultRecordCount=2", n=1500)
go("MI", "https://mdotjboss.state.mi.us/MiDrive/camera/list", n=1200)
go("MD", "https://chartexp1.sha.maryland.gov/CHARTExportClientService/getCameraMapDataJSON.do", n=1200)
go("MD incidents", "https://chartexp1.sha.maryland.gov/CHARTExportClientService/getEventMapDataJSON.do", n=1500)
go("AL cams", "https://api.algotraffic.com/v4.0/Cameras", n=1200)
go("AL incidents", "https://api.algotraffic.com/v4.0/TrafficEvents", n=1500)
for st in ("sc", "sd", "mt", "nd", "ne", "ar", "ok", "tn", "ms", "nm", "tx", "co", "wy", "nv", "az", "pa", "nj", "ct", "ri", "vt", "me", "wv"):
    go(f"ATIS {st}", f"https://{st}.cdn.iteris-atis.com/geojson/icons/metadata/icons.cameras.geojson", n=600)
go("Austin", "https://data.austintexas.gov/resource/b4k4-adkb.json?camera_status=TURNED_ON&$limit=2")
go("Arlington", "https://services.arcgis.com/jXi5GuMZwfCYtZP9/arcgis/rest/services/Traffic_Camera_Updates_view/FeatureServer/0/query?where=1%3D1&outFields=*&f=geojson&resultRecordCount=2")
go("Lawrence", "https://services.arcgis.com/8O9UlSTnqjKptoda/arcgis/rest/services/Traffic_Cameras/FeatureServer/4/query?where=1%3D1&outFields=*&f=geojson&resultRecordCount=2")
go("WZDx registry", "https://data.transportation.gov/resource/69qe-yiui.json?$limit=500", n=200)
b = go("WZDx registry2", "https://data.transportation.gov/resource/69qe-yiui.json?$limit=500", n=0)
if b:
    for r in json.loads(b):
        print(" ", r.get("feedname"), r.get("state"), r.get("needapikey") or r.get("apikeyneeded"), (r.get("url") or {}).get("url") if isinstance(r.get("url"), dict) else r.get("url"), {k: v for k, v in r.items() if k not in ("url",)} if r.get("feedname") in ("kansas", "modot") else "")
go("MN camera_pub", "https://data.dot.state.mn.us/iris/camera_pub", n=300)
go("OK", "https://oktraffic.org/api/Cameras", n=600)
go("TN smartway", "https://www.tdot.tn.gov/opendata/api/public/RoadwayCameras", n=600)
go("Arkansas", "https://www.idrivearkansas.com/api/cameras", n=600)
go("NE", "https://www.nebraska511.gov/cameras", n=200)
