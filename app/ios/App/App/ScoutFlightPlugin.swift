// Scout's bridge to the Lock Screen: the web app calls Capacitor.Plugins.ScoutFlight.start / update / end
// with the flight phase, altitude, distance and landing time, and this shows them as a Live Activity.
import Foundation
import Capacitor
#if canImport(ActivityKit)
import ActivityKit
#endif

@objc(ScoutFlightPlugin)
public class ScoutFlightPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ScoutFlightPlugin"
    public let jsName = "ScoutFlight"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise)
    ]

    @objc func start(_ call: CAPPluginCall) {
        #if canImport(ActivityKit)
        guard #available(iOS 16.2, *) else { call.resolve(["ok": false, "why": "needs iOS 16.2"]); return }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { call.resolve(["ok": false, "why": "Live Activities are off for Scout"]); return }
        let attrs = ScoutFlightAttributes(from: call.getString("from") ?? "", to: call.getString("to") ?? "")
        let state = Self.state(call)
        Task {
            for old in Activity<ScoutFlightAttributes>.activities { await old.end(nil, dismissalPolicy: .immediate) }
            do {
                _ = try Activity.request(attributes: attrs, content: ActivityContent(state: state, staleDate: Date().addingTimeInterval(20 * 60)), pushType: nil)
                call.resolve(["ok": true])
            } catch {
                call.resolve(["ok": false, "why": error.localizedDescription])
            }
        }
        #else
        call.resolve(["ok": false])
        #endif
    }

    @objc func update(_ call: CAPPluginCall) {
        #if canImport(ActivityKit)
        guard #available(iOS 16.2, *) else { call.resolve(["ok": false]); return }
        let state = Self.state(call)
        Task {
            guard let a = Activity<ScoutFlightAttributes>.activities.first else { call.resolve(["ok": false, "why": "not started"]); return }
            await a.update(ActivityContent(state: state, staleDate: Date().addingTimeInterval(20 * 60)))
            call.resolve(["ok": true])
        }
        #else
        call.resolve(["ok": false])
        #endif
    }

    @objc func end(_ call: CAPPluginCall) {
        #if canImport(ActivityKit)
        guard #available(iOS 16.2, *) else { call.resolve(["ok": false]); return }
        Task {
            for a in Activity<ScoutFlightAttributes>.activities { await a.end(nil, dismissalPolicy: .after(Date().addingTimeInterval(15 * 60))) }
            call.resolve(["ok": true])
        }
        #else
        call.resolve(["ok": false])
        #endif
    }

    #if canImport(ActivityKit)
    @available(iOS 16.1, *)
    private static func state(_ call: CAPPluginCall) -> ScoutFlightAttributes.ContentState {
        let ms = call.getDouble("eta") ?? 0
        return ScoutFlightAttributes.ContentState(
            phase: call.getString("phase") ?? "Tracking",
            alt: call.getString("alt") ?? "",
            agl: call.getString("agl") ?? "",
            gs: call.getString("gs") ?? "",
            togo: call.getString("togo") ?? "",
            eta: ms > 0 ? Date(timeIntervalSince1970: ms / 1000) : nil,
            progress: min(1, max(0, call.getDouble("progress") ?? 0)))
    }
    #endif
}
