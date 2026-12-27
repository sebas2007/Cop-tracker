#!/usr/bin/env python3
"""Scout Build 13. Default mode validates only. Run from Cop-tracker."""
import difflib, pathlib, subprocess, sys, tempfile, shutil
from pathlib import Path
if sys.argv[1:] not in ([],["--install"]): sys.exit("Usage: python3 build13.py [--install]")
paths = [Path("app/ios/App/App/"+n+".swift") for n in ("CarPlaySceneDelegate","ScoutCarPresentation")]
project = Path("app/ios/App/App.xcodeproj/project.pbxproj")
if not all(f.is_file() and not f.is_symlink() for f in paths+[project]): sys.exit("Run from the Build 12 Cop-tracker root")
original=project.read_text()
if original.count('CURRENT_PROJECT_VERSION = 12;')!=4: sys.exit("Expected four Build 12 configurations. No changes made.")
patch=r'''--- a/app/ios/App/App/CarPlaySceneDelegate.swift
+++ b/app/ios/App/App/CarPlaySceneDelegate.swift
@@ -514,4 +514,6 @@
         let spot = CPListItem(text: "Save my spot", detailText: "Where you parked: the P on your phone's map walks you back", image: ScoutCarStyle.badge("mappin.and.ellipse", .systemTeal, 32))
         spot.handler = { [weak self] _, done in self?.interfaceController?.popToRootTemplate(animated: true, completion: nil); self?.saveSpot(); done() }
+        var tools = [parking, ahead, cops, friends, layers, spot, key]
+        #if DEBUG
         let cl = CPListItem(text: "Behind-the-wheel map", detailText: ScoutClusterLog.text.isEmpty ? "The car hasn't asked Scout for it yet" : ScoutClusterLog.text,
                             image: ScoutCarStyle.badge("gauge.with.dots.needle.33percent", .systemGray, 32))
@@ -519,5 +521,6 @@
         let dl = CPListItem(text: "Map drag test", detailText: ScoutDragLog.text, image: ScoutCarStyle.badge("hand.draw", .systemGray, 32))
         dl.handler = { _, done in done() }
-        var tools = [parking, ahead, cops, friends, layers, spot, key, cl, dl]
+        tools.append(contentsOf: [cl, dl])
+        #endif
         if !core.isNavigating && ScoutCarExtras.shared.driveMode {
             let end = CPListItem(text:"End Drive", detailText:nil, image:img("stop.circle.fill"))
@@ -2226,6 +2229,6 @@
         puckView.contentMode = .scaleAspectFit
         puckView.isUserInteractionEnabled = false
-        puckView.layer.shadowColor = UIColor.black.cgColor; puckView.layer.shadowOpacity = 0.35
-        puckView.layer.shadowRadius = 2.5; puckView.layer.shadowOffset = CGSize(width: 0, height: 2)
+        puckView.layer.shadowColor = UIColor.black.cgColor; puckView.layer.shadowOpacity = 0.24
+        puckView.layer.shadowRadius = 2; puckView.layer.shadowOffset = CGSize(width: 0, height: 1)
         puckView.isHidden = true
         view.addSubview(puckView)
@@ -2236,7 +2239,13 @@
         view.addSubview(aheadCard)
         let g = view.safeAreaLayoutGuide
+        let preferredWidth = aheadCard.widthAnchor.constraint(equalTo: view.widthAnchor, multiplier: compact ? 0.58 : 0.34)
+        preferredWidth.priority = .defaultHigh
+        let minimumWidth = aheadCard.widthAnchor.constraint(greaterThanOrEqualToConstant: compact ? 146 : 202)
+        minimumWidth.priority = UILayoutPriority(900)
         NSLayoutConstraint.activate([aheadCard.topAnchor.constraint(equalTo: g.topAnchor, constant: 8),
                                      cardLead,
-                                     aheadCard.widthAnchor.constraint(equalTo: view.widthAnchor, multiplier: compact ? 0.6 : 0.37)])
+                                     preferredWidth, minimumWidth,
+                                     aheadCard.widthAnchor.constraint(lessThanOrEqualToConstant: compact ? 222 : 284),
+                                     aheadCard.widthAnchor.constraint(lessThanOrEqualTo: g.widthAnchor, constant: -16)])
         scanPill.compact = compact
         scanPill.translatesAutoresizingMaskIntoConstraints = false
@@ -2251,4 +2260,5 @@
         carObs = NotificationCenter.default.addObserver(forName: ScoutCarExtras.carChanged, object: nil, queue: .main) { [weak self] _ in self?.setPuckImage() }
         addSpeedBadge()
+        #if DEBUG
         if !compact {
             versionLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
@@ -2269,4 +2279,5 @@
             refreshVersionLabel()
         }
+        #endif
         applyLayers()
         follow()
@@ -2697,8 +2708,10 @@
     private let nativeVersion = "CP v\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"))"
     private func refreshVersionLabel() {
+        #if DEBUG
         guard !compact else { return }
         let text = "  \(nativeVersion) · Web \(ScoutCore.shared.pageVersion ?? "—")  "
         if versionLabel.text != text { versionLabel.text = text }
         versionLabel.isHidden = scanPill.alpha > 0.05
+        #endif
     }
 
@@ -2728,5 +2741,5 @@
 
         speedView.backgroundColor = ScoutCarStyle.card.withAlphaComponent(0.92)
-        speedView.layer.cornerRadius = 22
+        speedView.layer.cornerRadius = 20
         speedView.layer.borderWidth = 2
         speedView.layer.borderColor = UIColor.white.withAlphaComponent(0.25).cgColor
@@ -2746,7 +2759,7 @@
             badgeBottom!,
             badgeLead!,                                                                // against the left wall, clear of CarPlay's app bar
-            limitSign.widthAnchor.constraint(equalToConstant: 44), limitSign.heightAnchor.constraint(equalToConstant: 52),
+            limitSign.widthAnchor.constraint(equalToConstant: 40), limitSign.heightAnchor.constraint(equalToConstant: 48),
             ls.centerXAnchor.constraint(equalTo: limitSign.centerXAnchor), ls.centerYAnchor.constraint(equalTo: limitSign.centerYAnchor),
-            speedView.widthAnchor.constraint(equalToConstant: 44), speedView.heightAnchor.constraint(equalToConstant: 44),
+            speedView.widthAnchor.constraint(equalToConstant: 40), speedView.heightAnchor.constraint(equalToConstant: 40),
             ss.centerXAnchor.constraint(equalTo: speedView.centerXAnchor), ss.centerYAnchor.constraint(equalTo: speedView.centerYAnchor)])
         limitSign.isHidden = true; speedView.isHidden = true
@@ -2922,5 +2935,5 @@
         if showCard && (all || Date().timeIntervalSince(aheadAt) > 1) {
             aheadAt = Date()
-            let items = ScoutAhead.items(limit: compact || core.speed > 13 ? 1 : 3)
+            let items = ScoutAhead.items(limit: compact || core.speed > 13 ? 1 : 2)
             aheadCard.isHidden = items.isEmpty
             if !items.isEmpty { aheadCard.show(items) }
@@ -3232,5 +3245,5 @@
     private func setPuckImage() {
         let style = UserDefaults.standard.string(forKey:"scout.marker")
-        let side: CGFloat = compact ? 31 : 44
+        let side: CGFloat = compact ? 28 : 37
         let custom = style == "profile" ? ScoutCarExtras.shared.carImage : nil
         customMarker = custom != nil
@@ -3343,7 +3356,7 @@
     private var routeK: CGFloat { thin ? 0.45 : wideRoute ? 0.8 : 1 }
     private func styleRoute() {
-        routeRenderer.restyle(casing: (compact ? 6.4 : 8.8) * routeK, width: (compact ? 4.4 : 6.3) * routeK)
+        routeRenderer.restyle(casing: (compact ? 5.8 : 7.4) * routeK, width: (compact ? 4.0 : 5.4) * routeK)
         for line in trafficLines where line.onRoute {
-            (map.renderer(for: line) as? MKPolylineRenderer)?.lineWidth = (compact ? 4.4 : 6.3) * routeK
+            (map.renderer(for: line) as? MKPolylineRenderer)?.lineWidth = (compact ? 4.0 : 5.4) * routeK
         }
     }
@@ -3637,5 +3650,5 @@
                                      UIColor(red: 0.62, green: 0.07, blue: 0.10, alpha: 1), UIColor(red: 0.45, green: 0.05, blue: 0.08, alpha: 1)]
             r.strokeColor = colors[min(3, max(0, t.level - 1))].withAlphaComponent(t.onRoute ? 1 : 0.85)
-            r.lineWidth = (t.onRoute ? (compact ? 4.4 : 6.3) * routeK : (compact ? 2.5 : 3.5))
+            r.lineWidth = (t.onRoute ? (compact ? 4.0 : 5.4) * routeK : (compact ? 2.5 : 3.5))
             r.lineCap = .round; r.lineJoin = .round
             if t.level >= 4 { r.lineDashPattern = [6, 5] }
@@ -3666,12 +3679,12 @@
         switch line.role {
         // slimmer (it was 11 pt wide and covered the street names): a 5.5 pt line with a 1 pt edge, like Apple Maps
-        case .casing: r.strokeColor = UIColor(red: 0.05, green: 0.32, blue: 0.80, alpha: 1); r.lineWidth = (compact ? 6.4 : 8.8) * routeK
-        case .main: r.strokeColor = UIColor(red: 0.20, green: 0.58, blue: 1, alpha: 1); r.lineWidth = (compact ? 4.4 : 6.3) * routeK
-        case .done: r.strokeColor = UIColor(white: 0.6, alpha: 0.52); r.lineWidth = (compact ? 4.4 : 6.3) * routeK          // already driven: gray
+        case .casing: r.strokeColor = UIColor(red: 0.05, green: 0.32, blue: 0.80, alpha: 1); r.lineWidth = (compact ? 5.8 : 7.4) * routeK
+        case .main: r.strokeColor = UIColor(red: 0.20, green: 0.58, blue: 1, alpha: 1); r.lineWidth = (compact ? 4.0 : 5.4) * routeK
+        case .done: r.strokeColor = UIColor(white: 0.6, alpha: 0.52); r.lineWidth = (compact ? 4.0 : 5.4) * routeK          // already driven: gray
         case .altCasing: r.strokeColor = UIColor(white: 0.25, alpha: 0.5); r.lineWidth = compact ? 5 : 7
         case .alt: r.strokeColor = UIColor(red: 0.55, green: 0.72, blue: 0.95, alpha: 0.85); r.lineWidth = compact ? 3 : 4.5
         // the turn arrow on the road: white with a thin dark edge, the same width as the route (Apple / Waze style)
         case .arrowCasing: r.strokeColor = UIColor(red: 0.03, green: 0.16, blue: 0.40, alpha: 1); r.lineWidth = (compact ? 6 : 8) * routeK; r.lineCap = .butt
-        case .arrow: r.strokeColor = .white; r.lineWidth = (compact ? 4.4 : 6.3) * routeK; r.lineCap = .butt
+        case .arrow: r.strokeColor = .white; r.lineWidth = (compact ? 4.0 : 5.4) * routeK; r.lineCap = .butt
         }
         return r
@@ -4010,11 +4023,11 @@
         super.init(frame: frame)
         backgroundColor = ScoutCarStyle.card.withAlphaComponent(0.94)
-        layer.cornerRadius = 14
-        layer.borderWidth = 1; layer.borderColor = UIColor.white.withAlphaComponent(0.12).cgColor
+        layer.cornerRadius = 11; layer.cornerCurve = .continuous
+        layer.borderWidth = 0.5; layer.borderColor = UIColor.white.withAlphaComponent(0.12).cgColor
         isUserInteractionEnabled = false
-        stack.axis = .vertical; stack.spacing = 5
+        stack.axis = .vertical; stack.spacing = 4
         stack.translatesAutoresizingMaskIntoConstraints = false
         addSubview(stack)
-        NSLayoutConstraint.activate([stack.topAnchor.constraint(equalTo: topAnchor, constant: 9), stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -9),
+        NSLayoutConstraint.activate([stack.topAnchor.constraint(equalTo: topAnchor, constant: 7), stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -7),
                                      stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10), stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10)])
     }
@@ -4041,5 +4054,5 @@
         t.adjustsFontSizeToFitWidth = true; t.minimumScaleFactor = 0.8
         t.lineBreakMode = .byTruncatingTail; t.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
-        let r = UIStackView(arrangedSubviews: [icon, t]); r.axis = .horizontal; r.spacing = 8; r.alignment = .center
+        let r = UIStackView(arrangedSubviews: [icon, t]); r.axis = .horizontal; r.spacing = 6; r.alignment = .center
         if let dist = dist {
             let d = UILabel(); d.text = dist; d.font = .monospacedDigitSystemFont(ofSize: compact ? 12 : 14, weight: .semibold); d.textColor = UIColor.white.withAlphaComponent(0.85)
--- a/app/ios/App/App/ScoutCarPresentation.swift
+++ b/app/ios/App/App/ScoutCarPresentation.swift
@@ -334,6 +334,6 @@
     init(_ map: MKMapView, compact: Bool) {
         self.map = map
-        casing = compact ? 6.4 : 8.8
-        width = compact ? 4.4 : 6.3
+        casing = compact ? 5.8 : 7.4
+        width = compact ? 4.0 : 5.4
     }
 
'''
patch+="".join(difflib.unified_diff(original.splitlines(True),original.replace("CURRENT_PROJECT_VERSION = 12;","CURRENT_PROJECT_VERSION = 13;").splitlines(True),"a/"+str(project),"b/"+str(project)))
def apply(*args):
    subprocess.run(["git","apply",*args,"-"],input=patch,text=True,check=True)
apply("--check")
print("Build 13 patch check passed.")
if "--install" not in sys.argv: sys.exit(0)
out=Path(tempfile.mkdtemp(prefix="Scout-before-13-",dir=Path.home()))
for f in paths+[project]: shutil.copy2(f,out/f.name)
(out/"changes.patch").write_text(patch)
print("Backup:",out,flush=True)
apply()
subprocess.run(["plutil","-lint",str(project)],check=True)
for name in ["CameraPolicy","NavigationProtocol","NavigationReplay"]:
    app=paths[0].parent
    executable=out/name
    subprocess.run(["xcrun","swiftc",*[str(app/(s+".swift")) for s in ("ScoutCameraPolicy","ScoutNavigationProtocol","ScoutActivityAttributes")],"app/ios/Tests/"+name+"/main.swift","-o",str(executable)],check=True)
    subprocess.run([str(executable)],check=True)
for f in ["NavigationProtocol/test.js","NavigationReplay/test.js","NavigationReplay/free-drive.cjs","NavigationReplay/watch.cjs"]:
    subprocess.run(["node","app/ios/Tests/"+f],check=True)
for config,dest in [("Debug","generic/platform=iOS Simulator"),("Release","generic/platform=iOS")]:
    subprocess.run(["xcodebuild","-quiet","-project","app/ios/App/App.xcodeproj","-scheme","App","-configuration",config,"-destination",dest,"build"],check=True)
print("Build checks passed. Verify the signed archive and test actual CarPlay before distribution.")
