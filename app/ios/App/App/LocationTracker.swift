import UIKit
import CoreLocation

/// Real background location for LI Heat (Roadmap step 2).
///
/// While the app is open, the web page does everything as before: it gets its GPS fixes from here
/// (liheat-bridge.js points `navigator.geolocation` at this class, so iOS asks for location once, for the app),
/// and it sends your drive to friends with `push_presence` itself.
///
/// When the screen goes off or you switch apps, the page stops running. Then this class keeps the drive going:
/// it sends the same `push_presence` call to Supabase every few seconds while you drive, and `driving: false`
/// once you've been stopped for 5 minutes, using the same rules as the page's own drive detection.
/// With "Always" location it also notices a new drive with the app closed (iOS wakes the app when you move
/// a few hundred meters), which is what OwnTracks does today.
///
/// It only sends anything when the page has gone quiet for 10+ seconds, so the page and the app never both send.
final class LocationTracker: NSObject, CLLocationManagerDelegate {
    static let shared = LocationTracker()

    weak var plugin: LiHeatNativePlugin?

    private let lm = CLLocationManager()
    private let defaults = UserDefaults.standard
    private var started = false

    // what CoreLocation is doing right now
    private var fineOn = false
    private var coarseOn = false
    private var probeUntil: Date?

    // what the page asked for (navigator.geolocation.watchPosition)
    private var pageWatch = false
    private var pageHigh = false
    private var lastPageFix = Date.distantPast

    // the drive
    private(set) var driving = false
    private var driveStart = Date()
    private var fastSince: Date?
    private var fastAt: CLLocation?
    private var slowSince: Date?
    private var lastDriveEnd = Date.distantPast
    private var last: CLLocation?
    private var lastSpeed: Double = 0
    private var lastHeading: Double = 0
    private var trail: [[Double]] = []
    private var trailMi: Double = 0

    // who is sending to friends
    private var lastWebPush = Date.distantPast      // last push_presence the page sent
    private var webDriving = false                  // the page's last push said "driving"
    private var webNav: [String: Any]?              // ... and its route / destination
    private var webNavAt = Date.distantPast
    private var lastAppPush = Date.distantPast      // last push_presence this class sent
    private var sending = false

    private var isActive: Bool { UIApplication.shared.applicationState == .active }

    // MARK: settings the page shares with the app (liheat-bridge.js keeps these up to date)

    private var shareOn: Bool { defaults.object(forKey: "liheat.share") as? Bool ?? true }   // Settings → share my drives (on unless turned off)
    private var groupCount: Int { defaults.integer(forKey: "liheat.groups") }
    private var mode: String { defaults.string(forKey: "liheat.mode") ?? "drive" }
    /// may notice and share new drives on its own: sharing on, in at least one group, and not in boat or plane mode
    private var canAutoDetect: Bool { shareOn && groupCount > 0 && mode != "boat" && mode != "fly" }
    /// may keep sending this drive: auto-share rules above, or the page was already sharing it (e.g. a share link)
    private var canShare: Bool { canAutoDetect || webDriving }

    /// For the CarPlay test screen: driving now?, speed in mph, and whether this drive is (or would be) shared.
    var carPlayStatus: (driving: Bool, mph: Int, sharing: Bool) {
        let mph = lastSpeed.isFinite && lastSpeed > 0 ? Int((lastSpeed * 2.23694).rounded()) : 0
        return (driving, driving ? mph : 0, driving ? canShare : canAutoDetect)
    }

    func setPrefs(share: Bool?, groups: Int?, mode: String?) {
        if let share = share { defaults.set(share, forKey: "liheat.share") }
        if let groups = groups { defaults.set(groups, forKey: "liheat.groups") }
        if let mode = mode { defaults.set(mode, forKey: "liheat.mode") }
        apply()
    }

    // MARK: start (AppDelegate at launch, also when iOS relaunches the app in the background for a location change)

    func start() {
        guard !started else { return }
        started = true
        lm.delegate = self
        lm.pausesLocationUpdatesAutomatically = false
        lm.showsBackgroundLocationIndicator = true
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(appActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        nc.addObserver(self, selector: #selector(appBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        apply()
    }

    @objc private func appActive() {
        if pageWatch, let loc = last, Date().timeIntervalSince(loc.timestamp) < 60 { lastPageFix = Date(); plugin?.sendLocation(loc, speed: lastSpeed) }
        apply()
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in self?.offerAlways() }
    }

    @objc private func appBackground() { apply() }

    // MARK: the page's GPS

    func setPageWatch(on: Bool, high: Bool) {
        pageWatch = on
        pageHigh = high
        if on && lm.authorizationStatus == .notDetermined { lm.requestWhenInUseAuthorization() }
        if on && isDenied { plugin?.sendLocationError(code: 1, message: "Location is turned off for LI Heat") }
        apply()
    }

    var permissionState: String {
        switch lm.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse: return "granted"
        case .denied, .restricted: return "denied"
        default: return "prompt"
        }
    }
    var hasAlways: Bool { lm.authorizationStatus == .authorizedAlways }
    private var isDenied: Bool { lm.authorizationStatus == .denied || lm.authorizationStatus == .restricted }

    /// Turns CoreLocation on or off to match what's needed right now. Called after every change.
    private func apply() {
        let auth = lm.authorizationStatus
        guard auth == .authorizedAlways || auth == .authorizedWhenInUse else {
            if fineOn { lm.stopUpdatingLocation(); fineOn = false }
            if coarseOn { lm.stopMonitoringSignificantLocationChanges(); coarseOn = false }
            return
        }
        let active = isActive
        let probing = (probeUntil ?? .distantPast) > Date()
        let wantFine: Bool
        let high: Bool
        if active {
            wantFine = pageWatch || driving
            high = pageHigh || driving
        } else {
            wantFine = (driving && canShare) || probing   // closed app: only during a shared drive, or a short check after iOS woke us
            high = true
        }
        if wantFine {
            lm.desiredAccuracy = high ? kCLLocationAccuracyBestForNavigation : kCLLocationAccuracyHundredMeters
            lm.distanceFilter = high ? kCLDistanceFilterNone : 10
            lm.activityType = driving ? .automotiveNavigation : .other
            // keep getting fixes after the screen goes off only while a drive is being shared (or checked)
            lm.allowsBackgroundLocationUpdates = (driving && canShare) || probing
            if !fineOn { lm.startUpdatingLocation(); fineOn = true }
        } else if fineOn {
            lm.allowsBackgroundLocationUpdates = false
            lm.stopUpdatingLocation()
            fineOn = false
        }
        // "Always" only: let iOS wake the app when you've moved a few hundred meters, to notice a new drive
        let wantCoarse = auth == .authorizedAlways && canAutoDetect
        if wantCoarse && !coarseOn { lm.startMonitoringSignificantLocationChanges(); coarseOn = true }
        if !wantCoarse && coarseOn { lm.stopMonitoringSignificantLocationChanges(); coarseOn = false }
    }

    // MARK: CLLocationManagerDelegate

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if pageWatch && isDenied { plugin?.sendLocationError(code: 1, message: "Location is turned off for LI Heat") }
        apply()
        if lm.authorizationStatus == .authorizedWhenInUse {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.offerAlways() }
        }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if (error as? CLError)?.code == .denied { plugin?.sendLocationError(code: 1, message: "Location is turned off for LI Heat") }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last, loc.horizontalAccuracy >= 0 else { return }
        let active = isActive

        // iOS woke the app (closed) because you moved: look closely for 3 minutes to see if it's a drive
        if !active && !driving && !fineOn && canAutoDetect {
            probeUntil = Date().addingTimeInterval(180)
            apply()
        }

        let v = speed(of: loc)
        // to the page: every fix while it's on screen; now and then while it's in the background, so when you come back
        // it doesn't think the GPS was lost for the whole drive and end the drive by itself
        if pageWatch && (active || Date().timeIntervalSince(lastPageFix) > 15) {
            lastPageFix = Date()
            plugin?.sendLocation(loc, speed: v)
        }
        detect(loc, speed: v)
        last = loc
        lastSpeed = v
        if loc.course >= 0 && v > 2 { lastHeading = loc.course }

        if driving {
            addToTrail(loc)
            maybePush(loc)
        } else if let until = probeUntil, until <= Date() {
            probeUntil = nil
            apply()
        }
    }

    /// m/s. Some fixes have no speed: work it out from the last fix instead (like the page does).
    private func speed(of loc: CLLocation) -> Double {
        if loc.speed >= 0 { return loc.speed }
        guard let p = last else { return 0 }
        let dt = loc.timestamp.timeIntervalSince(p.timestamp)
        guard dt > 0.4 && dt < 15 else { return lastSpeed }
        let v = loc.distance(from: p) / dt
        return v < 70 ? lastSpeed * 0.4 + v * 0.6 : lastSpeed
    }

    // MARK: drive detection: same numbers as the page's autoDrive()

    private func detect(_ loc: CLLocation, speed v: Double) {
        if mode == "boat" || mode == "fly" { fastSince = nil; slowSince = nil; return }   // a boat ride or a flight isn't a drive
        if loc.horizontalAccuracy > 40 { return }                                         // fuzzy fix (indoors, jumping around)
        let now = Date()
        if !driving {
            // driving = 7+ mph for 8+ seconds AND actually covered 100+ m
            if v > 3.13 {
                if fastSince == nil { fastSince = now; fastAt = loc }
                else if let t = fastSince, let at = fastAt, now.timeIntervalSince(t) > 8, loc.distance(from: at) > 100 { startDrive() }
            } else { fastSince = nil; fastAt = nil }
        } else {
            // stopped (under 4.5 mph) for 5 minutes = the drive is over
            if v < 2 {
                if slowSince == nil { slowSince = now }
                else if let t = slowSince, now.timeIntervalSince(t) > 300 { endDrive() }
            } else { slowSince = nil }
        }
    }

    private func startDrive() {
        driving = true
        driveStart = Date()
        slowSince = nil
        fastSince = nil
        trail = []
        trailMi = 0
        lastAppPush = .distantPast
        // the page tells friends "Sebas started driving" itself when it notices the drive; only do it when the page is asleep,
        // and not again if the last drive ended less than 10 minutes ago (a long red light, a quick stop)
        if canAutoDetect && !isActive && pageQuiet && Date().timeIntervalSince(lastDriveEnd) > 600 { sendDriveStarted() }
        apply()
    }

    private func endDrive() {
        let wasShared = canShare
        driving = false
        slowSince = nil
        lastDriveEnd = Date()
        if wasShared && pageQuiet { sendPresence(driving: false, loc: nil) }   // the page sends its own "stopped" when it's awake
        webDriving = false
        webNav = nil
        trail = []
        trailMi = 0
        apply()
    }

    private var pageQuiet: Bool { Date().timeIntervalSince(lastWebPush) > 10 }

    // MARK: what the page sends

    /// The page just sent push_presence (liheat-bridge.js sees it go out). The page is awake and in charge.
    func pageSent(driving pageDriving: Bool, demo: Bool, navJSON: String?) {
        lastWebPush = Date()
        if demo { return }   // a demo drive isn't a real drive: never carry it on
        if pageDriving {
            var nav: [String: Any]?
            if let s = navJSON, let d = s.data(using: .utf8) { nav = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] }
            webDriving = true
            webNav = nav
            webNavAt = Date()
            if !driving {
                driving = true
                slowSince = nil
                if let since = nav?["since"] as? Double { driveStart = Date(timeIntervalSince1970: since / 1000) } else { driveStart = Date() }
                trail = (nav?["trail"] as? [[Double]]) ?? []
                trailMi = (nav?["mi"] as? Double) ?? 0
            }
        } else if driving || webDriving {
            // the page ended the drive
            driving = false
            webDriving = false
            webNav = nil
            slowSince = nil
            lastDriveEnd = Date()
            trail = []
            trailMi = 0
        }
        apply()
    }

    // MARK: sending to friends (same push_presence call as the page)

    private func addToTrail(_ loc: CLLocation) {
        let here = [r5(loc.coordinate.latitude), r5(loc.coordinate.longitude)]
        guard let lastPt = trail.last, lastPt.count == 2 else { trail.append(here); return }
        let d = loc.distance(from: CLLocation(latitude: lastPt[0], longitude: lastPt[1]))
        if d > 35 && d < 2000 {
            trailMi += d / 1609.34
            trail.append(here)
            if trail.count > 60 { trail.removeFirst() }
        }
    }

    private func maybePush(_ loc: CLLocation) {
        guard driving, canShare, pageQuiet, !sending else { return }
        // app open: the page notices the same drive within a second or two and sends it itself; only step in if it hasn't after 20 s
        if isActive && Date().timeIntervalSince(driveStart) < 20 { return }
        let every: TimeInterval = lastSpeed > 5 ? 3 : 5
        guard Date().timeIntervalSince(lastAppPush) >= every else { return }
        lastAppPush = Date()
        sendPresence(driving: true, loc: loc)
    }

    private func navForPush() -> [String: Any] {
        var nav: [String: Any] = [
            "demo": false,
            "since": (driveStart.timeIntervalSince1970 * 1000).rounded(),
            "mode": mode,
            "trail": trail,
            "mi": (trailMi * 100).rounded() / 100,
        ]
        // keep showing the destination and route you set in the page (ETA counted down from the page's last one)
        if let w = webNav, w["dest"] != nil, Date().timeIntervalSince(webNavAt) < 3 * 3600 {
            for k in ["dest", "to", "route"] { if let v = w[k] { nav[k] = v } }
            if let eta = w["eta"] as? Double { nav["eta"] = max(0, (eta - Date().timeIntervalSince(webNavAt)).rounded()) }
        }
        return nav
    }

    private func sendPresence(driving d: Bool, loc: CLLocation?) {
        var args: [String: Any] = ["p_driving": d, "p_lat": NSNull(), "p_lon": NSNull(), "p_heading": NSNull(), "p_speed": NSNull(), "p_nav": NSNull()]
        if d, let loc = loc {
            args["p_lat"] = r5(loc.coordinate.latitude)
            args["p_lon"] = r5(loc.coordinate.longitude)
            args["p_heading"] = Int(lastHeading.rounded())
            args["p_speed"] = (lastSpeed * 10).rounded() / 10
            args["p_nav"] = navForPush()
        }
        post("/rest/v1/rpc/push_presence", args)
    }

    private func sendDriveStarted() {
        post("/functions/v1/notify", ["type": "drive"])
    }

    private func post(_ path: String, _ body: [String: Any], retried: Bool = false) {
        let store = SessionStore.shared
        guard let base = store.baseURL, let key = store.apiKey, let url = URL(string: base + path),
              let data = try? JSONSerialization.data(withJSONObject: body) else { return }
        sending = true
        store.withToken { [weak self] tok in
            guard let self = self else { return }
            guard let tok = tok else { self.sending = false; return }   // no login yet (open the app once, signed in)
            var req = URLRequest(url: url, timeoutInterval: 8)
            req.httpMethod = "POST"
            req.setValue(key, forHTTPHeaderField: "apikey")
            req.setValue("Bearer " + tok, forHTTPHeaderField: "Authorization")
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = data
            let bg = BackgroundTask.begin("liheat.push")
            URLSession.shared.dataTask(with: req) { _, resp, _ in
                DispatchQueue.main.async {
                    self.sending = false
                    BackgroundTask.end(bg)
                    if (resp as? HTTPURLResponse)?.statusCode == 401 && !retried {
                        store.forceRefresh { tok in if tok != nil { self.post(path, body, retried: true) } }
                    }
                }
            }.resume()
        }
    }

    private func r5(_ x: Double) -> Double { (x * 100_000).rounded() / 100_000 }

    // MARK: asking for "Always" (once)

    /// "While Using" can only carry on a drive you started with the app open. To notice drives with the app
    /// closed (like OwnTracks), iOS needs "Always". Ask once, with a short explanation first.
    private func offerAlways() {
        guard isActive, lm.authorizationStatus == .authorizedWhenInUse, canAutoDetect, !driving,
              !defaults.bool(forKey: "liheat.askedAlways"),
              let root = Self.rootViewController(),
              root.presentedViewController == nil else { return }
        defaults.set(true, forKey: "liheat.askedAlways")
        let a = UIAlertController(
            title: "Share drives with the app closed?",
            message: "LI Heat can already keep sharing a drive you start with the app open. To also notice when you start driving with the app closed, like OwnTracks does, choose \"Change to Always Allow\" on the next screen. You can change this any time in Settings → LI Heat → Location.",
            preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Not now", style: .cancel))
        a.addAction(UIAlertAction(title: "Continue", style: .default) { [weak self] _ in self?.lm.requestAlwaysAuthorization() })
        root.present(a, animated: true)
    }

    /// The screen showing the site, found through the app's window scene (the app uses the scene life cycle).
    private static func rootViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap { $0.windows }
        return (windows.first { $0.isKeyWindow } ?? windows.first)?.rootViewController
    }
}

/// Lets a network request finish if the app goes into the background halfway through.
enum BackgroundTask {
    private final class Box: @unchecked Sendable { var id: UIBackgroundTaskIdentifier = .invalid }

    static func begin(_ name: String) -> UIBackgroundTaskIdentifier {
        let box = Box()   // a class, because iOS's time-up handler can't change a local variable
        box.id = UIApplication.shared.beginBackgroundTask(withName: name) {
            if box.id != .invalid { UIApplication.shared.endBackgroundTask(box.id); box.id = .invalid }
        }
        return box.id
    }

    static func end(_ id: UIBackgroundTaskIdentifier) {
        if id != .invalid { UIApplication.shared.endBackgroundTask(id) }
    }
}
