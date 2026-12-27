#!/usr/bin/env python3
"""Validate or apply the Build 13 GPS fixes. No Git staging or App Store submission."""
from pathlib import Path
import sys, shutil, subprocess, tempfile, plistlib, json
if sys.argv[1:] not in ([],["--install"]): sys.exit("Run with --install to apply")
project=Path("app/ios/App/App.xcodeproj")
target=project.parent/"App/CarPlaySceneDelegate.swift"
if not target.is_file() or target.is_symlink() or (project/"project.pbxproj").read_text().count("CURRENT_PROJECT_VERSION = 13;")!=4:
    sys.exit("Run from the Build 13 Cop-tracker folder.")
patch=r'''--- a/app/ios/App/App/CarPlaySceneDelegate.swift
+++ b/app/ios/App/App/CarPlaySceneDelegate.swift
@@ -2308,6 +2308,7 @@
         offscreen = true
         needsInitialCamera = true
         backToFollow?.cancel()
+        speedExpiryWork?.cancel(); speedExpiryWork = nil; overSamples = nil
         limitExpiryWork?.cancel(); limitExpiryAt = nil
         stopTicker()
     }
@@ -2768,15 +2769,49 @@
     /// The limit sign shows when the road's limit is known. Your speed shows under it while you drive,
     /// and turns red when you're more than 5 over.
     private var wasOver = false
-    private var overTicks = 0
+    private var overSamples: (limit: Int, start: Date, last: Date, warned: Bool)?
+    private var speedExpiryWork: DispatchWorkItem?
+
+    // One outstanding check per display. Refreshes must not extend the life of a GPS sample.
+    private func scheduleSpeedExpiry() {
+        guard !compact, !speedView.isHidden, speedExpiryWork == nil,
+              let fix = ScoutCore.shared.lastLocation else { return }
+        let remaining = max(0.05, 6.1 + fix.timestamp.timeIntervalSinceNow)
+        let work = DispatchWorkItem { [weak self] in
+            guard let self else { return }
+            self.speedExpiryWork = nil
+            guard self.canDisplay, !self.speedView.isHidden else { return }
+            if ScoutCore.shared.shownSpeed <= 0 {
+                self.speedView.isHidden = true
+                self.wasOver = false
+                self.overSamples = nil
+            } else {
+                self.scheduleSpeedExpiry()
+            }
+        }
+        speedExpiryWork = work
+        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: work)
+    }
+
     private var overSaidAt = Date.distantPast
     /// 10+ over for 3 seconds: say it, with what the speed buys you ("saves about 40 seconds to your destination"),
     /// at most every 90 s. The phone page says it itself when it's running; this covers the phone locked.
     private func speedVoice(mph: Int, lim: Int?) {
-        guard !compact, let l = lim, mph >= l + 10 else { overTicks = 0; return }
-        overTicks += 1
         let core = ScoutCore.shared
-        guard overTicks == 3, Date().timeIntervalSince(overSaidAt) > 90, !core.pageInCharge else { return }
+        guard !compact, let l = lim, mph >= l + 10, let stamp = core.lastLocation?.timestamp,
+              (-1...3).contains(-stamp.timeIntervalSinceNow) else { overSamples = nil; return }
+        // Count elapsed GPS time, never the number of refresh callbacks.
+        guard var sample = overSamples, sample.limit == l, stamp >= sample.last,
+              stamp.timeIntervalSince(sample.last) <= 3 else {
+            overSamples = (l, stamp, stamp, false)
+            return
+        }
+        guard stamp > sample.last else { return }
+        sample.last = stamp
+        overSamples = sample
+        guard !sample.warned, stamp.timeIntervalSince(sample.start) >= 3,
+              Date().timeIntervalSince(overSaidAt) > 90, !core.pageInCharge else { return }
+        overSamples?.warned = true
         overSaidAt = Date()
         let toGo = core.isNavigating && core.remaining > 800 ? core.remaining / 1609.34 : 10
         let saved = toGo / Double(l) * 3600 - toGo / Double(mph) * 3600
@@ -2829,7 +2864,10 @@
             let expiry = verified.addingTimeInterval(120)
             limitExpiryAt = verified
             if expiry > Date() {
-                let work = DispatchWorkItem { [weak self] in self?.updateSpeedBadge() }
+                let work = DispatchWorkItem { [weak self] in
+                    guard let self, self.canDisplay else { return }
+                    self.updateSpeedBadge()
+                }
                 limitExpiryWork = work
                 DispatchQueue.main.asyncAfter(deadline: .now() + expiry.timeIntervalSinceNow + 0.1, execute: work)
             }
@@ -2840,6 +2878,7 @@
         limitCaption?.text = limitState.displayStatus == .estimated ? "EST.\nLIMIT" : "SPEED\nLIMIT"
         let mph = Int((max(0, ScoutCore.shared.shownSpeed) * 2.23694).rounded())
         speedView.isHidden = compact || !on || mph < 3                  // your speed shows even where the road's limit isn't known
+        scheduleSpeedExpiry()
         if speedNumber.text != String(mph) { speedNumber.text = String(mph) }
         let over = limitState.displayStatus == .confirmed && (lim.map { mph > $0 + 5 } ?? false)
         speedView.backgroundColor = over ? UIColor.systemRed : ScoutCarStyle.card.withAlphaComponent(0.92)
@@ -3036,7 +3075,7 @@
         let n = CACurrentMediaTime(); stepGlide(n - glideTick); glideTick = n
         tick()
         // the speed badge once a second even without new GPS fixes (stopped = no fixes), so it drops to 0 at a light
-        if Date().timeIntervalSince(lastBadgeAt) > 1 { updateSpeedBadge() }
+        if canDisplay && Date().timeIntervalSince(lastBadgeAt) > 1 { updateSpeedBadge() }
     }
 
     private func startTicker() {
@@ -3105,6 +3144,7 @@
         sceneSuspended = true
         needsInitialCamera = true
         backToFollow?.cancel()
+        speedExpiryWork?.cancel(); speedExpiryWork = nil; overSamples = nil
         limitExpiryWork?.cancel(); limitExpiryAt = nil
         stopTicker()
     }
@@ -3145,13 +3185,6 @@
         if !camera.animating && following && now >= holdUntil { camera.settle() }
         if !force && !tickerShouldRun {
             stopTicker()
-            // Let a stale speed badge expire even when the display link has gone to sleep.
-            if core.shownSpeed > 0 {
-                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
-                    guard let self, self.canDisplay, self.link == nil else { return }
-                    self.updateSpeedBadge()
-                }
-            }
             return
         }
         // Keep the last coherent pose moving until the new line and its
@@ -5095,7 +5128,8 @@
             self.cells.append(cell)
             guard originalRoute === core.route, originalStep == core.stepIndex,
                   -self.lastPage.timeIntervalSinceNow > 25,
-                  let latest = core.lastLocation, latest.distance(from:fix) <= 32,
+                  let latest = core.lastLocation, (0...20).contains(latest.horizontalAccuracy),
+                  latest.timestamp >= fix.timestamp, latest.distance(from:fix) <= 32,
                   (-1...5).contains(-latest.timestamp.timeIntervalSinceNow) else { return }
             self.select(cell,latest)
             NotificationCenter.default.post(name: ScoutCarExtras.changed, object:nil)
'''
def check(*args):
    return subprocess.run(["git","apply","--check",*args,"-"],text=True,input=patch,stderr=subprocess.PIPE).returncode==0
pending=check()
if not pending and not check("--reverse"): sys.exit("CarPlay files have changed. Patch does not match. Nothing applied.")
print("Build 13 GPS patch ready" if pending else "Already patched. Rechecking.")
if "--install" not in sys.argv: sys.exit(0)
for tool in ("node","xcodebuild","xcrun","git"):
    if not shutil.which(tool):sys.exit("Missing tool "+tool)
out=Path(tempfile.mkdtemp(prefix="Scout-13-check-",dir=Path.home()))
shutil.copy2(target,out/target.name)
(out/"changes.patch").write_text(patch)
print("Backup and test output:",out,flush=True)
if pending:
    subprocess.run(["git","apply","-"],input=patch,text=True,check=True)
src=target.read_text()
def part(start,end):
    i=src.index(start)
    return src[i:src.index(end,i)]
# Exercise the production voice gate with a deterministic clock and no vehicle.
fixture="""import Foundation
final class ScoutCore {
    static let shared = ScoutCore()
    var pageInCharge = false
    struct Fix { var timestamp: Date }
    var lastLocation: Fix?
}
final class Probe {
    var compact = false
    var fired = 0
    var overSaidAt = Date.distantPast
""" + part("    private var overSamples:", "    private var speedExpiryWork:") + part("    private func speedVoice(", "        overSaidAt = Date()") + """
        fired += 1
    }
    func feed(_ seconds: Double, _ lim: Int? = 25) {
        ScoutCore.shared.lastLocation = .init(timestamp: base.addingTimeInterval(seconds))
        speedVoice(mph: 42, lim: lim)
    }
}
let base = Date().addingTimeInterval(-2.5)
let p = Probe()
for _ in 0..<12 { p.feed(0) }
precondition(p.fired == 0)
p.feed(1); p.feed(2); p.feed(3); p.feed(3.1)
precondition(p.fired == 1)
let q = Probe()
q.feed(0); q.feed(1); q.feed(2, nil); q.feed(3)
precondition(q.fired == 0)
let r = Probe()
r.feed(-12); r.feed(0); r.feed(1); r.feed(2, 30); r.feed(3, 30)
precondition(r.fired == 0)
print("PASS repeated GPS, sustained speed, stale and changing limits")
"""
fixture=fixture.replace("-stamp.timeIntervalSinceNow","base.addingTimeInterval(2.5).timeIntervalSince(stamp)")
(out/"SpeedSamples.swift").write_text(fixture)
subprocess.run(["xcrun","swift",str(out/"SpeedSamples.swift")],check=True)
paths=[target]
for name in ["CameraPolicy","NavigationProtocol","NavigationReplay"]:
    app=paths[0].parent
    executable=out/name
    subprocess.run(["xcrun","swiftc",*[str(app/(s+".swift")) for s in ("ScoutCameraPolicy","ScoutNavigationProtocol","ScoutActivityAttributes")],"app/ios/Tests/"+name+"/main.swift","-o",str(executable)],check=True)
    subprocess.run([str(executable)],check=True)
for f in ["NavigationProtocol/test.js","NavigationReplay/test.js","NavigationReplay/free-drive.cjs","NavigationReplay/watch.cjs"]:
    subprocess.run(["node","app/ios/Tests/"+f],check=True)

for config,dest in [("Debug","generic/platform=iOS Simulator"),("Release","generic/platform=iOS")]:
    args=["xcodebuild","-project",str(project),"-scheme","App","-configuration",config,"-destination",dest]
    subprocess.run(args+["-quiet","build"],check=True)
    settings=json.loads(subprocess.check_output(args+["-showBuildSettings","-json"]))
    build=next(x["buildSettings"] for x in settings if x["target"]=="App")
    bundle=Path(build["TARGET_BUILD_DIR"])/build["FULL_PRODUCT_NAME"]
    for product in [bundle,bundle/"PlugIns/ScoutWidgetsExtension.appex"]:
        info=plistlib.loads((product/"Info.plist").read_bytes())
        if str(info["CFBundleVersion"])!="13":sys.exit("Unexpected build number in "+str(product))
    if config=="Release":
        subprocess.run(["codesign","--verify","--deep","--strict",str(bundle)],check=True)
        ent=plistlib.loads(subprocess.check_output(["codesign","-d","--entitlements",":-",str(bundle)]))
        if ent.get("com.apple.developer.carplay-maps") is not True:sys.exit("Missing CarPlay navigation entitlement")
print("Build 13 checks passed. Test the device and validate a fresh archive. No upload performed.")
