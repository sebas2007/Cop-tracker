import Foundation
import Capacitor
import UserNotifications
import ActivityKit

@objc(ScoutTransitPlugin)
public final class ScoutTransitPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ScoutTransitPlugin"
    public let jsName = "ScoutTransit"
    public let pluginMethods: [CAPPluginMethod] = ["sync","end"].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }
    private var queue: Task<Void, Never>?
    private let prefix = "scout.transit."
    private struct Event {
        let date: Date
        let title: String
        let line: String
    }

    @objc func end(_ call: CAPPluginCall) { submit([], false, call) }

    @objc func sync(_ call: CAPPluginCall) {
        let now = Date()
        let events = (call.getArray("events", JSObject.self) ?? []).prefix(14).compactMap { e -> Event? in
            guard let time = e["t"] as? NSNumber, let title = e["title"] as? String, let line = e["line"] as? String else { return nil }
            let date = Date(timeIntervalSince1970: time.doubleValue)
            guard date > now, date.timeIntervalSince(now) <= 86400 else { return nil }
            return Event(date: date, title: String(title.prefix(80)), line: String(line.prefix(60)))
        }.sorted { $0.date < $1.date }
        submit(events, call.getBool("local") == true, call)
    }

    private func submit(_ events: [Event], _ local: Bool, _ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let previous = self.queue
            self.queue = Task { @MainActor in
                await previous?.value
                let center = UNUserNotificationCenter.current()
                let ids = (0..<14).map { self.prefix + String($0) }
                center.removePendingNotificationRequests(withIdentifiers: ids)
                var count = 0
                if local && !events.isEmpty {
                    let permission = await center.notificationSettings().authorizationStatus
                    if permission == .authorized || permission == .provisional {
                        for (i, event) in events.enumerated() {
                            let lead: TimeInterval = event.title.hasPrefix("Get off") ? 150 : 60
                            let delay = event.date.timeIntervalSinceNow - lead
                            guard delay >= 2 else { continue }
                            let content = UNMutableNotificationContent()
                            content.title = event.title
                            content.body = event.line + " · Planned " + DateFormatter.localizedString(from:event.date,dateStyle:.none,timeStyle:.short) + " · Check service"
                            content.threadIdentifier = "scout.transit"
                            content.sound = .default
                            let trigger = UNTimeIntervalNotificationTrigger(timeInterval:delay,repeats:false)
                            do {
                                try await center.add(UNNotificationRequest(identifier:ids[i],content:content,trigger:trigger))
                                count += 1
                            } catch { continue }
                        }
                    }
                }
                if #available(iOS 16.2, *) {
                    let active = Activity<ScoutTransitAttributes>.activities
                    if let event = events.first, ActivityAuthorizationInfo().areActivitiesEnabled {
                        let state = ScoutTransitAttributes.ContentState(action:event.title,service:event.line,time:event.date)
                        let content = ActivityContent(state:state,staleDate:event.date)
                        if let existing = active.first {
                            await existing.update(content)
                        } else {
                            _ = try? Activity.request(attributes:ScoutTransitAttributes(journey:"Scout Transit"),content:content,pushType:nil)
                        }
                    } else {
                        for a in active { await a.end(nil,dismissalPolicy:.immediate) }
                    }
                }
                call.resolve(["scheduled":count])
            }
        }
    }
}
