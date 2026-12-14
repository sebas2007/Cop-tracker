// Scout CarPlay: one shared GPS feed for the car screen.
// It uses the location permission the app already asks for. It only keeps running in the background if the app's
// Info.plist lists "location" under UIBackgroundModes (see the README); otherwise it stops when the phone locks.

import Foundation
import CoreLocation

final class ScoutLocation: NSObject, CLLocationManagerDelegate {
    static let shared = ScoutLocation()

    private let manager = CLLocationManager()
    private var listeners: [UUID: (CLLocation) -> Void] = [:]
    private(set) var last: CLLocation?
    private var users = 0

    private override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        manager.activityType = .automotiveNavigation
        manager.distanceFilter = kCLDistanceFilterNone
        manager.pausesLocationUpdatesAutomatically = false
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        if modes.contains("location") {
            manager.allowsBackgroundLocationUpdates = true
            manager.showsBackgroundLocationIndicator = true
        }
        last = manager.location
    }

    /// Start getting fixes. Call stop() with the returned id when done.
    @discardableResult
    func start(_ onFix: @escaping (CLLocation) -> Void) -> UUID {
        let id = UUID()
        listeners[id] = onFix
        users += 1
        if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
        manager.startUpdatingLocation()
        manager.startUpdatingHeading()
        if let l = last { onFix(l) }
        return id
    }

    func stop(_ id: UUID) {
        guard listeners.removeValue(forKey: id) != nil else { return }
        users -= 1
        if users <= 0 { users = 0; manager.stopUpdatingLocation(); manager.stopUpdatingHeading() }
    }

    var authorized: Bool {
        let s = manager.authorizationStatus
        return s == .authorizedAlways || s == .authorizedWhenInUse
    }

    func locationManager(_ m: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let l = locations.last, l.horizontalAccuracy >= 0, l.horizontalAccuracy < 200 else { return }
        last = l
        for f in listeners.values { f(l) }
    }

    func locationManagerDidChangeAuthorization(_ m: CLLocationManager) {
        if authorized, users > 0 { m.startUpdatingLocation() }
    }

    func locationManager(_ m: CLLocationManager, didFailWithError error: Error) { }
}
