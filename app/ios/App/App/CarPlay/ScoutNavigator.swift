// Scout CarPlay: following one route. Works out where you are on it, the next turn, what's left,
// when to speak, when you've gone off the route, and when you've arrived.

import Foundation
import CoreLocation

final class ScoutNavigator {
    let route: ScoutRoute
    let stops: [ScoutPlace]          // in order; the last leg ends at the destination
    let destination: ScoutPlace

    struct Progress {
        var along: Double                // meters driven along the route
        var offset: Double               // meters from the route line
        var remaining: Double            // meters to the destination
        var timeRemaining: Double        // seconds to the destination
        var stepIndex: Int?              // the next maneuver (index into route.steps)
        var toManeuver: Double           // meters to it
        var timeToManeuver: Double
        var leg: Int
        var offRoute: Bool
        var reachedStop: ScoutPlace?     // set once when a stop is reached
        var arrived: Bool                // final destination reached
    }

    private var hint: Int?
    private var offSince: Date?
    private var reachedLegs = Set<Int>()
    private var spoken: [Int: Int] = [:]     // step index → 1 (early) / 2 (now)
    private(set) var last: Progress?
    private(set) var arrived = false

    init(route: ScoutRoute, stops: [ScoutPlace], destination: ScoutPlace) {
        self.route = route; self.stops = stops; self.destination = destination
    }

    /// Average speed the route expects, used to turn meters into time.
    private var routeSpeed: Double { route.duration > 0 ? max(3, route.distance / route.duration) : 15 }

    func update(_ loc: CLLocation) -> Progress {
        let snap = route.snap(loc.coordinate, hint: hint)
        hint = snap?.index
        let along = snap?.along ?? (last?.along ?? 0)
        let offset = snap?.offset ?? .infinity

        // off route: more than 50 m away for 6 seconds (a bad GPS fix alone doesn't count)
        if offset > 50 && loc.horizontalAccuracy < 50 { offSince = offSince ?? Date() } else if offset < 35 { offSince = nil }
        let offRoute = offSince.map { Date().timeIntervalSince($0) > 6 } ?? false

        let remaining = max(0, route.distance - along)
        // stretch or shrink the router's time estimate by how far is left
        let timeRemaining = route.distance > 0 ? route.duration * remaining / route.distance : remaining / routeSpeed

        // the next maneuver is the first one still ahead (5 m slack so we don't flick back)
        var idx: Int? = route.steps.firstIndex(where: { $0.start > along + 5 && $0.type != "depart" })
        if idx == nil, let lastStep = route.steps.indices.last { idx = lastStep }
        let toManeuver = idx.map { max(0, route.steps[$0].start - along) } ?? remaining
        let speed = loc.speed > 2 ? loc.speed : routeSpeed

        // legs and arrival
        var leg = 0
        for (i, end) in route.legEnds.enumerated() where along > end - 30 && i < route.legEnds.count - 1 { leg = i + 1 }
        var reachedStop: ScoutPlace? = nil
        if leg > 0, !reachedLegs.contains(leg - 1), leg - 1 < stops.count {
            reachedLegs.insert(leg - 1); reachedStop = stops[leg - 1]
        }
        let distToDest = ScoutGeo.meters(loc.coordinate, destination.coordinate)
        if !arrived && (remaining < 30 || (distToDest < 40 && remaining < 150)) { arrived = true }

        let p = Progress(along: along, offset: offset, remaining: remaining, timeRemaining: timeRemaining,
                         stepIndex: idx, toManeuver: toManeuver, timeToManeuver: toManeuver / speed,
                         leg: leg, offRoute: offRoute, reachedStop: reachedStop, arrived: arrived)
        last = p
        return p
    }

    /// Something to say now, or nil. Early warning first ("In half a mile, turn left onto Main Street"),
    /// then the "now" prompt a few seconds before the turn.
    func prompt(for p: Progress, speed: Double) -> String? {
        guard let i = p.stepIndex, !p.offRoute, !arrived else { return nil }
        let step = route.steps[i]
        let v = max(speed, 5)
        let highway = v > 22                      // about 50 mph
        let early = highway ? 1600.0 : 400.0      // 1 mile on the highway, a quarter mile in town
        let now = max(40, v * 6)                  // about six seconds out
        let done = spoken[i] ?? 0
        if p.toManeuver <= now && done < 2 {
            spoken[i] = 2
            return ScoutWords.instruction(step, destination: destination, isFinal: isFinal(i))
        }
        if p.toManeuver <= early && p.toManeuver > now * 1.5 && done < 1 {
            spoken[i] = 1
            return "In \(ScoutGeo.spoken(p.toManeuver)), " + lowerFirst(ScoutWords.instruction(step, destination: destination, isFinal: isFinal(i)))
        }
        // a long way to the next turn: say so once, right after the last one
        if done == 0 && p.toManeuver > 5000 && i > 0 && (spoken[i - 1] ?? 0) == 2 {
            spoken[i] = -1
            return "Continue for \(ScoutGeo.spoken(p.toManeuver))."
        }
        return nil
    }

    /// The first thing said when guidance starts.
    func openingLine() -> String {
        let road = route.steps.first.map { ScoutWords.road($0) } ?? ""
        return "Starting route to \(destination.name)." + (road.isEmpty ? "" : " Head toward \(road).")
    }

    func isFinal(_ i: Int) -> Bool { i == route.steps.count - 1 }

    private func lowerFirst(_ s: String) -> String { s.prefix(1).lowercased() + s.dropFirst() }
}

// MARK: - turning OSRM's steps into words (same idea as the page's instruction text)

enum ScoutWords {
    static func road(_ s: ScoutStep) -> String {
        if !s.name.isEmpty && !s.ref.isEmpty { return "\(s.name) (\(s.ref))" }
        if !s.name.isEmpty { return s.name }
        return s.ref
    }

    private static func side(_ mod: String) -> String {
        switch mod {
        case "slight left": return "slight left"
        case "slight right": return "slight right"
        case "sharp left": return "sharp left"
        case "sharp right": return "sharp right"
        case "left", "right": return mod
        case "uturn": return "U-turn"
        default: return "straight"
        }
    }

    private static func ordinal(_ n: Int) -> String {
        switch n { case 1: return "1st"; case 2: return "2nd"; case 3: return "3rd"; default: return "\(n)th" }
    }

    /// Full sentence, e.g. "Turn left onto Main Street", "Take exit 12 toward Downtown".
    static func instruction(_ s: ScoutStep, destination: ScoutPlace? = nil, isFinal: Bool = false) -> String {
        if let t = s.text, !t.isEmpty { return t }
        let r = road(s)
        let onto = r.isEmpty ? "" : " onto \(r)"
        let toward = s.destinations.isEmpty ? "" : " toward \(s.destinations.components(separatedBy: ",").first ?? s.destinations)"
        if s.modifier == "uturn" && s.type != "arrive" { return "Make a U-turn" + (r.isEmpty ? "" : " on \(r)") }
        switch s.type {
        case "depart":
            return r.isEmpty ? "Head out" : "Head toward \(r)"
        case "arrive":
            let name = isFinal ? (destination?.name ?? "your destination") : "your stop"
            switch s.modifier {
            case "left": return "Arrive at \(name), on the left"
            case "right": return "Arrive at \(name), on the right"
            default: return "Arrive at \(name)"
            }
        case "merge":
            return "Merge" + (s.modifier.contains("left") ? " left" : s.modifier.contains("right") ? " right" : "") + onto
        case "on ramp":
            return "Take the ramp" + (r.isEmpty ? toward : onto + toward)
        case "off ramp":
            let exit = s.exits.isEmpty ? "the exit" : "exit \(s.exits.components(separatedBy: ";").first ?? s.exits)"
            return "Take \(exit)" + (s.modifier.contains("left") ? " on the left" : "") + (toward.isEmpty ? onto : toward)
        case "fork":
            return "Keep \(s.modifier.contains("left") ? "left" : "right") at the fork" + (toward.isEmpty ? onto : toward)
        case "end of road":
            return "At the end of the road, turn \(s.modifier.contains("left") ? "left" : "right")" + onto
        case "roundabout", "rotary", "roundabout turn":
            if let n = s.exitNumber { return "At the roundabout, take the \(ordinal(n)) exit" + onto }
            return "Enter the roundabout" + onto
        case "exit roundabout", "exit rotary":
            return "Exit the roundabout" + onto
        case "new name", "continue":
            if s.modifier.isEmpty || s.modifier == "straight" { return "Continue" + (r.isEmpty ? " straight" : " onto \(r)") }
            return "Keep \(s.modifier.contains("left") ? "left" : "right")" + onto
        case "notification":
            return "Continue" + onto
        default:
            let sd = side(s.modifier)
            if sd == "straight" { return "Continue straight" + onto }
            return "Turn \(sd)" + onto
        }
    }

    /// Shorter versions for the car's turn card, longest first.
    static func variants(_ s: ScoutStep, destination: ScoutPlace?, isFinal: Bool) -> [String] {
        let full = instruction(s, destination: destination, isFinal: isFinal)
        let r = road(s)
        var out = [full]
        if !r.isEmpty, r != full { out.append(r) }
        if s.name.isEmpty == false, s.name != r { out.append(s.name) }
        return out
    }
}
