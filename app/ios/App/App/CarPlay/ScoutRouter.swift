// Scout CarPlay: getting a route for a trip that was started on the car screen.
// First choice is the same free OSRM server the web page uses, so turns and lanes match the phone.
// If that fails (no signal to it, server busy), Apple Maps directions are used instead.

import Foundation
import CoreLocation
import MapKit

enum ScoutRouter {
    enum RouteError: LocalizedError {
        case none
        var errorDescription: String? { "Couldn't find a route. Check your signal and try again." }
    }

    /// Up to 3 choices when there are no stops (OSRM alternatives), else one route through every stop in order.
    static func routes(from: CLLocationCoordinate2D, via stops: [ScoutPlace] = [], to dest: ScoutPlace,
                       completion: @escaping (Result<[ScoutRoute], Error>) -> Void) {
        osrm(from: from, via: stops, to: dest) { list in
            if let list = list, !list.isEmpty { completion(.success(list)); return }
            apple(from: from, via: stops, to: dest) { list in
                if let list = list, !list.isEmpty { completion(.success(list)) } else { completion(.failure(RouteError.none)) }
            }
        }
    }

    // MARK: OSRM (index.html: OSRM const + parseOSRM)

    private static func osrm(from: CLLocationCoordinate2D, via stops: [ScoutPlace], to dest: ScoutPlace,
                             completion: @escaping ([ScoutRoute]?) -> Void) {
        let pts = [from] + stops.map { $0.coordinate } + [dest.coordinate]
        let path = pts.map { String(format: "%.6f,%.6f", $0.longitude, $0.latitude) }.joined(separator: ";")
        let alt = stops.isEmpty ? "3" : "false"
        guard let url = URL(string: "https://router.project-osrm.org/route/v1/driving/\(path)?alternatives=\(alt)&steps=true&geometries=geojson&overview=full") else {
            completion(nil); return
        }
        URLSession.shared.dataTask(with: URLRequest(url: url, timeoutInterval: 8)) { data, resp, _ in
            var out: [ScoutRoute]? = nil
            if let data = data, (resp as? HTTPURLResponse)?.statusCode == 200,
               let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               (o["code"] as? String) == "Ok", let routes = o["routes"] as? [[String: Any]] {
                out = routes.compactMap(parseOSRM)
            }
            DispatchQueue.main.async { completion(out) }
        }.resume()
    }

    private static func parseOSRM(_ r: [String: Any]) -> ScoutRoute? {
        guard let geom = (r["geometry"] as? [String: Any])?["coordinates"] as? [[Any]] else { return nil }
        let coords = geom.compactMap { a -> CLLocationCoordinate2D? in
            guard a.count >= 2, let lon = scoutNum(a[0]), let lat = scoutNum(a[1]) else { return nil }
            return CLLocationCoordinate2D(latitude: lat, longitude: lon)
        }
        guard coords.count >= 2 else { return nil }
        var steps: [ScoutStep] = [], legEnds: [Double] = [], along = 0.0
        for (li, leg) in ((r["legs"] as? [[String: Any]]) ?? []).enumerated() {
            for st in (leg["steps"] as? [[String: Any]]) ?? [] {
                let m = st["maneuver"] as? [String: Any] ?? [:]
                let dist = scoutNum(st["distance"]) ?? 0
                var lanes: [ScoutLane] = []
                if let ints = st["intersections"] as? [[String: Any]], let first = ints.first,
                   let ls = first["lanes"] as? [[String: Any]] {
                    lanes = ls.map { ScoutLane(valid: scoutBool($0["valid"]) ?? false,
                                               indication: ($0["indications"] as? [String])?.first ?? "straight") }
                }
                steps.append(ScoutStep(type: scoutStr(m["type"]) ?? "turn", modifier: scoutStr(m["modifier"]) ?? "",
                                       name: scoutStr(st["name"]) ?? "", ref: scoutStr(st["ref"]) ?? "",
                                       destinations: scoutStr(st["destinations"]) ?? "", exits: scoutStr(st["exits"]) ?? "",
                                       exitNumber: scoutNum(m["exit"]).map { Int($0) }, start: along, distance: dist,
                                       leg: li, lanes: lanes))
                along += dist
            }
            legEnds.append(along)
        }
        return ScoutRoute(coords: coords, distance: scoutNum(r["distance"]), duration: scoutNum(r["duration"]) ?? 0,
                          steps: steps, legEnds: legEnds, source: "osrm")
    }

    // MARK: Apple Maps fallback

    private static func apple(from: CLLocationCoordinate2D, via stops: [ScoutPlace], to dest: ScoutPlace,
                              completion: @escaping ([ScoutRoute]?) -> Void) {
        let pts = [ScoutPlace(name: "Start", lat: from.latitude, lon: from.longitude)] + stops + [dest]
        var legs: [MKRoute?] = Array(repeating: nil, count: pts.count - 1)
        var alternatives: [MKRoute] = []
        let group = DispatchGroup()
        for i in 0..<(pts.count - 1) {
            let req = MKDirections.Request()
            req.source = pts[i].mapItem
            req.destination = pts[i + 1].mapItem
            req.transportType = .automobile
            req.requestsAlternateRoutes = stops.isEmpty
            group.enter()
            MKDirections(request: req).calculate { resp, _ in
                legs[i] = resp?.routes.first
                if stops.isEmpty { alternatives = resp?.routes ?? [] }
                group.leave()
            }
        }
        group.notify(queue: .main) {
            if stops.isEmpty { completion(alternatives.prefix(3).map { join([$0]) }); return }
            let all = legs.compactMap { $0 }
            completion(all.count == legs.count ? [join(all)] : nil)
        }
    }

    private static func join(_ legs: [MKRoute]) -> ScoutRoute {
        var coords: [CLLocationCoordinate2D] = [], steps: [ScoutStep] = [], legEnds: [Double] = []
        var along = 0.0, time = 0.0
        for (li, r) in legs.enumerated() {
            var c = [CLLocationCoordinate2D](repeating: CLLocationCoordinate2D(), count: r.polyline.pointCount)
            r.polyline.getCoordinates(&c, range: NSRange(location: 0, length: c.count))
            coords += coords.isEmpty ? c : Array(c.dropFirst())
            for (si, s) in r.steps.enumerated() {
                let last = si == r.steps.count - 1
                let type = si == 0 && li == 0 ? "depart" : (last ? "arrive" : "turn")
                steps.append(ScoutStep(type: type, modifier: guessModifier(s.instructions), name: "", ref: "",
                                       destinations: "", exits: "", exitNumber: nil, start: along, distance: s.distance,
                                       leg: li, lanes: [], text: s.instructions.isEmpty ? nil : s.instructions))
                along += s.distance
            }
            time += r.expectedTravelTime
            legEnds.append(along)
        }
        return ScoutRoute(coords: coords, distance: along, duration: time, steps: steps, legEnds: legEnds, source: "apple")
    }

    private static func guessModifier(_ text: String) -> String {
        let t = text.lowercased()
        if t.contains("u-turn") { return "uturn" }
        if t.contains("slight left") || t.contains("keep left") || t.contains("bear left") { return "slight left" }
        if t.contains("slight right") || t.contains("keep right") || t.contains("bear right") { return "slight right" }
        if t.contains("left") { return "left" }
        if t.contains("right") { return "right" }
        return "straight"
    }
}
