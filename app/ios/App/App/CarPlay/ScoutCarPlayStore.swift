// Scout CarPlay: the shared state between the phone's web page and the car screen.
//
// In:  the page's 4-second snapshot. Hook it up with ONE line in your LiHeatNative plugin's scoutSync method:
//          ScoutCarPlayStore.shared.ingest(json: call.getString("json"))
// Out: commands back to the page through window.scoutNativeCommand (already in index.html: go, end, stop, reported).
//
// Sign-in: reports and votes use the page's own Supabase login, read from the web view. This file NEVER renews that
// login itself: renewing uses up the saved refresh token, and the page would then think its login is gone and make a
// new account (which drops you out of your groups). If the login is missing or old, the car asks you to open Scout.

import Foundation
import CoreLocation
import UIKit
import WebKit
import Capacitor

final class ScoutCarPlayStore {
    static let shared = ScoutCarPlayStore()
    static let didChange = Notification.Name("ScoutCarPlayStoreDidChange")

    // Same project as the web app (index.html: SB_URL / SB_KEY). The publishable key is public by design.
    static let supabaseURL = "https://gmzdyqtwllghmoflohyt.supabase.co"
    static let supabaseKey = "sb_publishable_2OOY8MwcwwYeWeKVyBCXsQ_jNKGOW4n"

    private(set) var latest: ScoutSync?
    private(set) var places = ScoutPlaces()
    private(set) var cops: [ScoutCop] = []
    private(set) var cams: [ScoutCam] = []
    private(set) var settings = ScoutSettings()
    /// The trip the phone is navigating, if any.
    private(set) var phoneNavActive = false
    private(set) var phoneDest: ScoutPlace?
    private(set) var phoneStops: [ScoutPlace] = []
    private(set) var phoneRoute: ScoutRoute?
    private(set) var phoneRouteVersion = 0

    private var pending: [[String: Any]] = []
    private var pendingTimer: Timer?
    private var lastSave = Date.distantPast
    private var session: (token: String, expires: Date)?

    private let defaults = UserDefaults.standard
    private let placesKey = "scout.carplay.places"
    private let hazardsKey = "scout.carplay.hazards"
    private let settingsKey = "scout.carplay.settings"

    private init() { loadSaved() }

    // MARK: in from the page

    /// Call from LiHeatNative.scoutSync. Safe from any thread.
    func ingest(json: String?) {
        guard let json = json, let s = ScoutSync.parse(json) else { return }
        DispatchQueue.main.async { self.apply(s) }
    }

    private func apply(_ s: ScoutSync) {
        latest = s
        settings = s.settings
        cops = s.cops
        cams = s.cams
        if let p = s.places { places = p }
        phoneNavActive = s.navActive
        if s.navActive {
            phoneDest = s.navDest ?? phoneDest
            phoneStops = s.navStops
            if let r = s.navRoute { phoneRoute = r; phoneRouteVersion += 1 }
        } else {
            phoneDest = nil; phoneStops = []; phoneRoute = nil
        }
        if Date().timeIntervalSince(lastSave) > 30 { save() }
        NotificationCenter.default.post(name: ScoutCarPlayStore.didChange, object: self)
    }

    /// True when the page is on screen and already guiding with its own voice, so the car stays quiet.
    var phoneIsSpeaking: Bool {
        guard let s = latest, Date().timeIntervalSince(s.receivedAt) < 10 else { return false }
        return s.visible && s.navActive && s.settings.navVoice
    }

    // MARK: saved copy (the car can open before the phone app has loaded its page)

    private func save() {
        lastSave = Date()
        let enc = JSONEncoder()
        if let d = try? enc.encode(places) { defaults.set(d, forKey: placesKey) }
        if let d = try? enc.encode(settings) { defaults.set(d, forKey: settingsKey) }
        if let d = try? enc.encode(SavedHazards(at: Date(), cops: cops, cams: cams)) { defaults.set(d, forKey: hazardsKey) }
    }

    private struct SavedHazards: Codable { var at: Date; var cops: [ScoutCop]; var cams: [ScoutCam] }

    private func loadSaved() {
        let dec = JSONDecoder()
        if let d = defaults.data(forKey: placesKey), let p = try? dec.decode(ScoutPlaces.self, from: d) { places = p }
        if let d = defaults.data(forKey: settingsKey), let s = try? dec.decode(ScoutSettings.self, from: d) { settings = s }
        if let d = defaults.data(forKey: hazardsKey), let h = try? dec.decode(SavedHazards.self, from: d) {
            cams = h.cams                                                          // cameras don't move
            if Date().timeIntervalSince(h.at) < 2 * 3600 { cops = h.cops }         // police reports go stale
        }
    }

    // MARK: out to the page

    /// Sends {type:"go"|"end"|"stop"|"reported", …} to window.scoutNativeCommand. Waits up to 90 s for the page.
    func sendToPhone(_ command: [String: Any]) {
        pending.append(command)
        flush()
    }

    private func flush() {
        guard !pending.isEmpty else { pendingTimer?.invalidate(); pendingTimer = nil; return }
        guard let web = bridgeWebView(),
              let data = try? JSONSerialization.data(withJSONObject: pending),
              let list = String(data: data, encoding: .utf8) else { scheduleRetry(); return }
        let sent = pending
        let js = "(function(l){if(!window.scoutNativeCommand)return 'wait';l.forEach(function(c){window.scoutNativeCommand(c)});return 'ok'})(\(list))"
        web.evaluateJavaScript(js) { result, _ in
            if (result as? String) == "ok" {
                self.pending.removeFirst(min(sent.count, self.pending.count))
                self.pendingTimer?.invalidate(); self.pendingTimer = nil
            } else { self.scheduleRetry() }
        }
    }

    private var firstTry = Date()
    private func scheduleRetry() {
        if pendingTimer == nil { firstTry = Date() }
        if Date().timeIntervalSince(firstTry) > 90 { pending.removeAll(); pendingTimer?.invalidate(); pendingTimer = nil; return }
        if pendingTimer != nil { return }
        pendingTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.flush() }
    }

    /// The phone app's web view, when its window is open.
    func bridgeWebView() -> WKWebView? {
        for scene in UIApplication.shared.connectedScenes {
            guard let ws = scene as? UIWindowScene else { continue }
            for w in ws.windows {
                if let vc = Self.findBridge(w.rootViewController), let web = vc.bridge?.webView { return web }
            }
        }
        return nil
    }

    private static func findBridge(_ vc: UIViewController?) -> CAPBridgeViewController? {
        guard let vc = vc else { return nil }
        if let b = vc as? CAPBridgeViewController { return b }
        for c in vc.children { if let b = findBridge(c) { return b } }
        return findBridge(vc.presentedViewController)
    }

    // MARK: Supabase (report police, vote on a report)

    enum StoreError: LocalizedError {
        case notSignedIn, server(String)
        var errorDescription: String? {
            switch self {
            case .notSignedIn: return "Open Scout on your iPhone, then try again."
            case .server(let m): return m
            }
        }
    }

    /// Reads the page's current login (localStorage "liheat.sb.sess") without renewing it.
    private func withToken(_ done: @escaping (String?) -> Void) {
        if let s = session, s.expires.timeIntervalSinceNow > 60 { done(s.token); return }
        guard let web = bridgeWebView() else { done(nil); return }
        web.evaluateJavaScript("localStorage.getItem('liheat.sb.sess')") { result, _ in
            guard let text = result as? String, let data = text.data(using: .utf8),
                  let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let tok = scoutStr(o["tok"]), let exp = scoutNum(o["exp"]) else { done(nil); return }
            let expires = Date(timeIntervalSince1970: exp / 1000)
            guard expires.timeIntervalSinceNow > 60 else { done(nil); return }
            self.session = (tok, expires)
            done(tok)
        }
    }

    func rpc(_ fn: String, _ args: [String: Any], completion: @escaping (Result<Any?, Error>) -> Void) {
        withToken { tok in
            guard let tok = tok else { completion(.failure(StoreError.notSignedIn)); return }
            guard let url = URL(string: "\(Self.supabaseURL)/rest/v1/rpc/\(fn)") else { return }
            var req = URLRequest(url: url, timeoutInterval: 10)
            req.httpMethod = "POST"
            req.setValue(Self.supabaseKey, forHTTPHeaderField: "apikey")
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: args)
            URLSession.shared.dataTask(with: req) { data, resp, err in
                DispatchQueue.main.async {
                    if err != nil { completion(.failure(StoreError.server("No signal. Try again in a moment."))); return }
                    let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                    let obj = data.flatMap { try? JSONSerialization.jsonObject(with: $0, options: [.fragmentsAllowed]) }
                    if code == 401 { self.session = nil; completion(.failure(StoreError.notSignedIn)); return }
                    if !(200..<300).contains(code) {
                        let msg = scoutStr((obj as? [String: Any])?["message"]) ?? "Server error \(code)"
                        completion(.failure(StoreError.server(msg))); return
                    }
                    completion(.success(obj))
                }
            }.resume()
        }
    }

    func reportPolice(at c: CLLocationCoordinate2D, street: String, completion: @escaping (Error?) -> Void) {
        let r5 = { (v: Double) in (v * 1e5).rounded() / 1e5 }
        rpc("report_cop", ["p_lat": r5(c.latitude), "p_lon": r5(c.longitude), "p_street": street]) { res in
            if case .failure(let e) = res { completion(e); return }
            self.sendToPhone(["type": "reported"])     // the page reloads friends' reports and says thanks
            completion(nil)
        }
    }

    func vote(reportId: Int, stillThere: Bool, completion: ((Error?) -> Void)? = nil) {
        rpc("vote_report", ["p_id": reportId, "p_still": stillThere]) { res in
            if case .failure(let e) = res { completion?(e) } else { completion?(nil) }
        }
    }
}
