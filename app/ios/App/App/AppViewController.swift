import UIKit
import WebKit
import Capacitor

/// The screen that shows the live LI Heat site (Main.storyboard uses this class).
///
/// It is Capacitor's normal web view, plus one extra: `liheat-bridge.js` (bundled in the app) is run in the page
/// before the site's own code. The site itself (index.html on GitHub Pages) doesn't change for this: the web
/// version keeps working on its own, and the bridge only adds app features on top of it.
class AppViewController: CAPBridgeViewController {

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(LiHeatNativePlugin())   // Capacitor.Plugins.LiHeatNative (step 2); must come before the bridge script
        injectBridgeScript()
    }

    /// Runs liheat-bridge.js at the very start of every page load in the main frame (live site and offline page).
    private func injectBridgeScript() {
        guard let url = Bundle.main.url(forResource: "liheat-bridge", withExtension: "js"),
              let source = try? String(contentsOf: url, encoding: .utf8) else {
            CAPLog.print("⚡️  LI Heat: liheat-bridge.js is missing from the app bundle")
            return
        }
        let script = WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        webView?.configuration.userContentController.addUserScript(script)
    }
}
