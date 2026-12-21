#!/usr/bin/env python3
"""Scout Transit 278 for the existing CarPlay project.
From the repository root run with python3 for a dry run, then --install to back up and apply.
Includes the three Swift files from d45096e759f84fe49213857618dbd249f789cb80 with the standalone widget entry point removed.
"""
from pathlib import Path
import difflib, os, shutil, subprocess, sys, tempfile

def require(ok, reason):
    if not ok:
        raise SystemExit(reason)

require(sys.argv[1:] in ([], ["--install"]), "Use --install or no arguments")
require(subprocess.check_output(["git","branch","--show-current"], text=True).strip()=="ios-app-4-carplay", "Expected the existing CarPlay checkout")
root=Path.cwd()
os.chdir("app/ios/App")
require(Path.cwd()==root/"app/ios/App", "Unexpected Xcode path")
orig=["App.xcodeproj/project.pbxproj","App/AppViewController.swift","ScoutWidgets/ScoutWidgetsBundle.swift"]
new={
    "App/ScoutTransitAttributes.swift": r'''import Foundation
import ActivityKit

@available(iOS 16.2, *)
struct ScoutTransitAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let action: String
        let service: String
        let time: Date
    }
    let journey: String
}
''',
    "App/ScoutTransitPlugin.swift": r'''import Foundation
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
''',
    "ScoutWidgets/ScoutTransitWidget.swift": r'''import ActivityKit
import WidgetKit
import SwiftUI

struct ScoutTransitWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for:ScoutTransitAttributes.self) { context in
            HStack(spacing:12) {
                Image(systemName:"tram.fill").foregroundStyle(.cyan).font(.title)
                VStack(alignment:.leading,spacing:4) {
                    Text(context.isStale ? "Check current service" : context.state.action).font(.headline)
                    Text(context.state.service).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer()
                Text(context.state.time,style:.time).font(.headline.monospacedDigit())
            }.foregroundStyle(.white).padding().activityBackgroundTint(Color(red:0.07,green:0.1,blue:0.16))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Label("Scout",systemImage:"tram.fill").foregroundStyle(.cyan) }
                DynamicIslandExpandedRegion(.trailing) { Text(context.state.time,style:.time) }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack {
                        Text(context.isStale ? "Check current service" : context.state.action).font(.headline)
                        Text(context.state.service).font(.caption)
                    }
                }
            } compactLeading: {
                Image(systemName:"tram.fill").foregroundStyle(.cyan)
            } compactTrailing: {
                if !context.isStale && context.state.time > Date() {
                    Text(timerInterval:Date()...max(Date(),context.state.time),countsDown:true).monospacedDigit().frame(width:55)
                } else { Image(systemName:"clock") }
            } minimal: { Image(systemName:"tram.fill") }
        }
    }
}
''',
}
for f in [*orig,*new]:
    require(Path(f).resolve()==Path.cwd()/f, "Unexpected symlink "+f)
for f in orig:
    require("ScoutTransit" not in Path(f).read_text(), "Already integrated or partial installation in "+f)
for f in new:
    require(not os.path.lexists(f), "Refusing to replace "+f)
pb,vc,bundle=orig
require(Path(vc).read_text().count("super.capacitorDidLoad()")==1 and Path(bundle).read_text().count("ScoutWidgetsLiveActivity()")==1,"Check plug-in and widget registration manually")
out=[]
for l in Path(pb).read_text().splitlines(True):
 out.append(l)
 for a,b in [('ScoutActivityAttributes','ScoutTransitAttributes'),('ScoutNavigationProtocol','ScoutTransitPlugin')]:
  if a+'.swift' in l:
   require('6A1E0C' in l,'Unexpected target identifiers')
   out.append(l.replace(a,b).replace('6A1E0C','7B3C0D'))
edits={pb:''.join(out),vc:Path(vc).read_text().replace('super.capacitorDidLoad()','super.capacitorDidLoad()\n        bridge?.registerPluginInstance(ScoutTransitPlugin())'),bundle:Path(bundle).read_text().replace('ScoutWidgetsLiveActivity()','ScoutWidgetsLiveActivity()\n        ScoutTransitWidget()')}

require(edits[pb].count('ScoutTransitAttributes.swift in Sources')==4 and edits[pb].count('ScoutTransitPlugin.swift in Sources')==2 and '7B3C0D' not in Path(pb).read_text(), "Review target membership manually")
subprocess.run(["plutil","-lint","--","-"],input=edits[pb],text=True,check=True)
patch=""
for name,newContent in {**new,**edits}.items():
 oldContent=Path(name).read_text() if name in orig else ""
 name="app/ios/App/"+name
 patch+="diff --git a/"+name+" b/"+name+"\n"
 if not oldContent:patch+="new file mode 100644\n"
 patch+="".join(difflib.unified_diff(oldContent.splitlines(True),newContent.splitlines(True),fromfile="a/"+name if oldContent else "/dev/null",tofile="b/"+name,n=2))
 if not patch.endswith("\n"):patch+="\n"
p=subprocess.run(["git","--no-optional-locks","apply","--check","--verbose","-"],input=patch,text=True,cwd="../../..",capture_output=True)
print(p.stderr,file=sys.stderr)
p.check_returncode()

if "--install" in sys.argv:
    backup=Path(tempfile.mkdtemp(prefix="Scout-before-Transit-",dir=Path.home()))
    print("Backup folder",backup,flush=True)
    for f in orig:
        dst=backup/"app/ios/App"/f
        dst.parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(f,dst)
    subprocess.run(["git","apply","-"],input=patch,text=True,cwd=root,check=True)
    print("Installed Scout Transit. Build App and ScoutWidgetsExtension in Xcode.")
else:
    print("Dry run passed. No files changed.")
