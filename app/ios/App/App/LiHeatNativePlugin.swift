import Foundation
import CoreLocation
import Capacitor

/// The page's way into the app's own features: `Capacitor.Plugins.LiHeatNative` in JavaScript.
/// Only liheat-bridge.js calls it, so the site itself never has to know about any of this.
@objc(LiHeatNativePlugin)
public class LiHeatNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LiHeatNativePlugin"
    public let jsName = "LiHeatNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refresh", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPrefs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pageSent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "watch", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        DispatchQueue.main.async { LocationTracker.shared.plugin = self }
    }

    /// Supabase project address and public key, read from the page's own requests.
    @objc func configure(_ call: CAPPluginCall) {
        let url = call.getString("url"), key = call.getString("key")
        DispatchQueue.main.async { SessionStore.shared.configure(url: url, key: key); call.resolve() }
    }

    /// The page saved its login (`liheat.sb.sess`).
    @objc func setSession(_ call: CAPPluginCall) {
        guard let tok = call.getString("tok"), let ref = call.getString("ref") else { call.resolve(); return }
        let s = SessionStore.Session(tok: tok, ref: ref, exp: call.getDouble("exp") ?? 0, uid: call.getString("uid"))
        DispatchQueue.main.async { SessionStore.shared.pageSaved(s); call.resolve() }
    }

    /// The page wants to renew its login: the app does it (see SessionStore) and answers like Supabase would.
    @objc func refresh(_ call: CAPPluginCall) {
        let ref = call.getString("ref") ?? "", url = call.getString("url"), key = call.getString("key")
        DispatchQueue.main.async {
            SessionStore.shared.configure(url: url, key: key)
            SessionStore.shared.refreshForPage(ref: ref) { status, body in call.resolve(["status": status, "body": body]) }
        }
    }

    /// Settings → share my drives, how many groups you're in, and the map mode (drive / boat / fly ...).
    @objc func setPrefs(_ call: CAPPluginCall) {
        let share = call.getBool("share"), groups = call.getInt("groups"), mode = call.getString("mode")
        DispatchQueue.main.async { LocationTracker.shared.setPrefs(share: share, groups: groups, mode: mode); call.resolve() }
    }

    /// The page just sent push_presence.
    @objc func pageSent(_ call: CAPPluginCall) {
        let driving = call.getBool("driving") ?? false, demo = call.getBool("demo") ?? false, nav = call.getString("navJson")
        DispatchQueue.main.async { LocationTracker.shared.pageSent(driving: driving, demo: demo, navJSON: nav); call.resolve() }
    }

    /// navigator.geolocation.watchPosition / clearWatch from the page.
    @objc func watch(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false, high = call.getBool("high") ?? false
        DispatchQueue.main.async {
            LocationTracker.shared.setPageWatch(on: on, high: high)
            call.resolve(["state": LocationTracker.shared.permissionState])
        }
    }

    /// navigator.permissions.query({ name: "geolocation" }) from the page.
    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["state": LocationTracker.shared.permissionState, "always": LocationTracker.shared.hasAlways])
        }
    }

    // MARK: to the page

    func sendLocation(_ loc: CLLocation, speed: Double) {
        var d: [String: Any] = [
            "lat": loc.coordinate.latitude, "lon": loc.coordinate.longitude,
            "acc": loc.horizontalAccuracy, "speed": speed,
            "t": (loc.timestamp.timeIntervalSince1970 * 1000).rounded(),
        ]
        if loc.verticalAccuracy >= 0 { d["alt"] = loc.altitude; d["altAcc"] = loc.verticalAccuracy }
        if loc.course >= 0 { d["course"] = loc.course }
        notifyListeners("location", data: d)
    }

    func sendLocationError(code: Int, message: String) {
        notifyListeners("locationError", data: ["code": code, "message": message])
    }
}
