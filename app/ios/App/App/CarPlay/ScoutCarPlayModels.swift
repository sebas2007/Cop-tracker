// Scout CarPlay: the data the car screen works with.
//
// The web page already sends the app a snapshot every 4 seconds (index.html, nativeSync → LiHeatNative.scoutSync).
// ScoutSync reads that JSON. It is parsed by hand (not Codable) so one odd value, like a camera's "max" arriving as a
// number instead of text, never throws away the whole snapshot.

import Foundation
import CoreLocation
import MapKit

// MARK: - small JSON helpers

func scoutNum(_ v: Any?) -> Double? {
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String { return Double(s) }
    return nil
}
func scoutStr(_ v: Any?) -> String? {
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}
func scoutBool(_ v: Any?) -> Bool? {
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
}

// MARK: - places

struct ScoutPlace: Codable, Equatable {
    var name: String
    var addr: String
    var lat: Double
    var lon: Double

    init(name: String, addr: String = "", lat: Double, lon: Double) {
        self.name = name; self.addr = addr; self.lat = lat; self.lon = lon
    }
    init?(_ any: Any?) {
        guard let d = any as? [String: Any], let lat = scoutNum(d["lat"]), let lon = scoutNum(d["lon"]) else { return nil }
        self.init(name: scoutStr(d["name"]) ?? "Place", addr: scoutStr(d["addr"]) ?? "", lat: lat, lon: lon)
    }
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lon) }
    var mapItem: MKMapItem {
        let item = MKMapItem(placemark: MKPlacemark(coordinate: coordinate))
        item.name = name
        return item
    }
    var json: [String: Any] { ["name": name, "addr": addr, "lat": lat, "lon": lon] }
}

struct ScoutPlaces: Codable {
    var home: ScoutPlace?
    var work: ScoutPlace?
    var favs: [ScoutPlace] = []
    var recent: [ScoutPlace] = []
}

// MARK: - hazards

struct ScoutCop: Codable {
    var id: String
    var lat: Double
    var lon: Double
    var street: String
    var pub: Double          // when it was reported (ms or s since 1970, as the page sends it)
    var friend: Bool
    var rid: Int?            // friend report id, used for Still there / Gone votes
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lon) }
    var reportedAt: Date? {
        guard pub > 0 else { return nil }
        return Date(timeIntervalSince1970: pub > 1e12 ? pub / 1000 : pub)
    }
}

struct ScoutCam: Codable {
    var lat: Double
    var lon: Double
    var max: String
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lon) }
}

struct ScoutSettings: Codable {
    var navVoice = true
    var voice = false
    var alertCops = true
    var alertCams = true
    var radius = 2.0         // miles
    var camDist = 0.3        // miles
}

// MARK: - routes

struct ScoutLane {
    var valid: Bool
    var indication: String   // OSRM style: "left", "slight right", "straight", "uturn"…
}

struct ScoutStep {
    var type: String         // OSRM maneuver type: depart, turn, fork, off ramp, roundabout, arrive…
    var modifier: String     // left, right, slight left, straight, uturn…
    var name: String
    var ref: String
    var destinations: String
    var exits: String
    var exitNumber: Int?     // roundabout exit count
    var start: Double        // meters along the route where this maneuver happens
    var distance: Double     // meters until the next maneuver
    var leg: Int
    var lanes: [ScoutLane]
    var text: String? = nil  // ready-made instruction (Apple Maps fallback routes)
}

/// One route: the line, the turns, and fast "where am I on it" math.
final class ScoutRoute {
    let coords: [CLLocationCoordinate2D]
    let cum: [Double]        // meters from the start to each point
    let distance: Double     // meters
    let duration: Double     // seconds
    let steps: [ScoutStep]
    let legEnds: [Double]
    let source: String       // "phone", "osrm" or "apple"
    lazy var polyline: MKPolyline = {
        var c = coords
        return MKPolyline(coordinates: &c, count: c.count)
    }()

    init(coords: [CLLocationCoordinate2D], distance: Double?, duration: Double, steps: [ScoutStep], legEnds: [Double], source: String) {
        self.coords = coords
        var cum = [Double](repeating: 0, count: coords.count)
        for i in stride(from: 1, to: coords.count, by: 1) { cum[i] = cum[i - 1] + ScoutGeo.meters(coords[i - 1], coords[i]) }
        self.cum = cum
        self.distance = distance ?? (cum.last ?? 0)
        self.duration = duration
        self.steps = steps
        self.legEnds = legEnds
        self.source = source
    }

    struct Snap { let along: Double; let offset: Double; let index: Int }

    /// Closest point on the route. `hint` (the last index) keeps the search near where we were, so a road that
    /// loops back near itself doesn't make us jump ahead.
    func snap(_ p: CLLocationCoordinate2D, hint: Int? = nil) -> Snap? {
        guard coords.count >= 2 else { return nil }
        var lo = 0, hi = coords.count - 2
        if let h = hint { lo = max(0, h - 20); hi = min(coords.count - 2, h + 600) }
        var best: Snap? = nil
        let k = cos(p.latitude * .pi / 180) * 111_320.0
        for i in lo...hi {
            let a = coords[i], b = coords[i + 1]
            let ax = (a.longitude - p.longitude) * k, ay = (a.latitude - p.latitude) * 110_540.0
            let bx = (b.longitude - p.longitude) * k, by = (b.latitude - p.latitude) * 110_540.0
            let dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy
            var t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0
            t = min(1, max(0, t))
            let px = ax + t * dx, py = ay + t * dy
            let d = (px * px + py * py).squareRoot()
            if best == nil || d < best!.offset {
                best = Snap(along: cum[i] + t * (cum[i + 1] - cum[i]), offset: d, index: i)
            }
        }
        if let h = hint, let b = best, b.offset > 80, (lo > 0 || hi < coords.count - 2) {
            _ = h
            return snap(p, hint: nil)   // lost the thread: search the whole route
        }
        return best
    }

    /// Point at a distance along the route.
    func coordinate(atAlong along: Double) -> CLLocationCoordinate2D {
        guard let last = coords.last else { return CLLocationCoordinate2D() }
        if along <= 0 { return coords[0] }
        guard let i = cum.firstIndex(where: { $0 >= along }), i > 0 else { return last }
        let seg = cum[i] - cum[i - 1], t = seg > 0 ? (along - cum[i - 1]) / seg : 0
        let a = coords[i - 1], b = coords[i]
        return CLLocationCoordinate2D(latitude: a.latitude + (b.latitude - a.latitude) * t, longitude: a.longitude + (b.longitude - a.longitude) * t)
    }

    /// How many police reports sit on this route (within 60 m of the line).
    func policeCount(_ cops: [ScoutCop]) -> Int {
        cops.filter { c in (snap(c.coordinate)?.offset ?? .infinity) < 60 }.count
    }
}

// MARK: - the snapshot from the page

struct ScoutSync {
    var receivedAt = Date()
    var visible = false
    var settings = ScoutSettings()
    var cops: [ScoutCop] = []
    var cams: [ScoutCam] = []
    var places: ScoutPlaces?
    var navActive = false
    var navTrav: Double?
    var navDest: ScoutPlace?
    var navStops: [ScoutPlace] = []
    var navRoute: ScoutRoute?    // only sent when the route changed; otherwise keep the last one

    static func parse(_ json: String) -> ScoutSync? {
        guard let data = json.data(using: .utf8),
              let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        var s = ScoutSync()
        s.visible = scoutBool(o["visible"]) ?? false
        if let st = o["settings"] as? [String: Any] {
            s.settings.navVoice = scoutBool(st["navVoice"]) ?? true
            s.settings.voice = scoutBool(st["voice"]) ?? false
            s.settings.alertCops = scoutBool(st["alertCops"]) ?? true
            s.settings.alertCams = scoutBool(st["alertCams"]) ?? true
            s.settings.radius = scoutNum(st["radius"]) ?? 2
            s.settings.camDist = scoutNum(st["camDist"]) ?? 0.3
        }
        s.cops = (o["cops"] as? [Any] ?? []).compactMap { any in
            guard let d = any as? [String: Any], let lat = scoutNum(d["lat"]), let lon = scoutNum(d["lon"]) else { return nil }
            return ScoutCop(id: scoutStr(d["id"]) ?? "\(lat),\(lon)", lat: lat, lon: lon, street: scoutStr(d["street"]) ?? "",
                            pub: scoutNum(d["pub"]) ?? 0, friend: scoutBool(d["friend"]) ?? false, rid: scoutNum(d["rid"]).map { Int($0) })
        }
        s.cams = (o["cams"] as? [Any] ?? []).compactMap { any in
            guard let d = any as? [String: Any], let lat = scoutNum(d["lat"]), let lon = scoutNum(d["lon"]) else { return nil }
            return ScoutCam(lat: lat, lon: lon, max: scoutStr(d["max"]) ?? "")
        }
        if let p = o["places"] as? [String: Any] {
            s.places = ScoutPlaces(home: ScoutPlace(p["home"]), work: ScoutPlace(p["work"]),
                                   favs: (p["favs"] as? [Any] ?? []).compactMap { ScoutPlace($0) },
                                   recent: (p["recent"] as? [Any] ?? []).compactMap { ScoutPlace($0) })
        }
        if let n = o["nav"] as? [String: Any] {
            s.navActive = true
            s.navTrav = scoutNum(n["trav"])
            s.navDest = ScoutPlace(n["dest"])
            s.navStops = (n["stops"] as? [Any] ?? []).compactMap { ScoutPlace($0) }
            if let r = n["route"] as? [String: Any] { s.navRoute = parseRoute(r) }
        }
        return s
    }

    static func parseRoute(_ r: [String: Any]) -> ScoutRoute? {
        let coords: [CLLocationCoordinate2D] = (r["geom"] as? [Any] ?? []).compactMap { g in
            guard let a = g as? [Any], a.count >= 2, let lat = scoutNum(a[0]), let lon = scoutNum(a[1]) else { return nil }
            return CLLocationCoordinate2D(latitude: lat, longitude: lon)
        }
        guard coords.count >= 2 else { return nil }
        let steps: [ScoutStep] = (r["steps"] as? [Any] ?? []).compactMap { any in
            guard let d = any as? [String: Any] else { return nil }
            let lanes: [ScoutLane] = (d["lanes"] as? [Any] ?? []).compactMap { l in
                guard let ld = l as? [String: Any] else { return nil }
                return ScoutLane(valid: scoutBool(ld["v"]) ?? false, indication: scoutStr(ld["i"]) ?? "straight")
            }
            return ScoutStep(type: scoutStr(d["type"]) ?? "turn", modifier: scoutStr(d["mod"]) ?? "", name: scoutStr(d["name"]) ?? "",
                             ref: scoutStr(d["ref"]) ?? "", destinations: scoutStr(d["dest"]) ?? "", exits: scoutStr(d["exits"]) ?? "",
                             exitNumber: scoutNum(d["exit"]).map { Int($0) }, start: scoutNum(d["start"]) ?? 0,
                             distance: scoutNum(d["dist"]) ?? 0, leg: Int(scoutNum(d["leg"]) ?? 0), lanes: lanes)
        }
        let dist = scoutNum(r["dist"])
        let eta = scoutNum(r["eta"]) ?? ((dist ?? 0) / 15)
        let legEnds = (r["legEnds"] as? [Any] ?? []).compactMap { scoutNum($0) }
        return ScoutRoute(coords: coords, distance: dist, duration: eta, steps: steps, legEnds: legEnds, source: "phone")
    }
}

// MARK: - geometry and wording

enum ScoutGeo {
    static func meters(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        let r = 6_371_000.0, la1 = a.latitude * .pi / 180, la2 = b.latitude * .pi / 180
        let dLa = la2 - la1, dLo = (b.longitude - a.longitude) * .pi / 180
        let h = sin(dLa / 2) * sin(dLa / 2) + cos(la1) * cos(la2) * sin(dLo / 2) * sin(dLo / 2)
        return 2 * r * asin(min(1, h.squareRoot()))
    }

    /// "500 feet", "0.3 miles", "2 miles" (spoken and on alerts).
    static func spoken(_ meters: Double) -> String {
        let feet = meters * 3.28084, miles = meters / 1609.34
        if miles < 0.1 { return "\(max(50, Int((feet / 50).rounded()) * 50)) feet" }
        if abs(miles - 0.5) < 0.06 { return "half a mile" }
        if abs(miles - 0.25) < 0.04 { return "a quarter mile" }
        if miles < 10 {
            let v = (miles * 10).rounded() / 10
            return v == 1 ? "1 mile" : String(format: "%.1f miles", v)
        }
        return "\(Int(miles.rounded())) miles"
    }

    static func short(_ meters: Double) -> String {
        let miles = meters / 1609.34
        if miles < 0.1 { return "\(Int((meters * 3.28084 / 50).rounded()) * 50) ft" }
        return miles < 10 ? String(format: "%.1f mi", miles) : "\(Int(miles.rounded())) mi"
    }

    static func minutes(_ seconds: Double) -> String {
        let m = Int((seconds / 60).rounded())
        if m < 60 { return "\(max(1, m)) min" }
        return "\(m / 60) h \(m % 60) min"
    }

    static func ago(_ date: Date?) -> String {
        guard let d = date else { return "" }
        let m = Int(-d.timeIntervalSinceNow / 60)
        if m < 1 { return "just now" }
        if m < 60 { return "\(m) min ago" }
        return "\(m / 60) h ago"
    }
}
