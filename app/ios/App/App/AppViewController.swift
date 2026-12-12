import UIKit
import WebKit
import Network
import Capacitor

/// The screen that shows the live LI Heat site (Main.storyboard uses this class).
///
/// It is Capacitor's normal web view, plus one extra: `liheat-bridge.js` (bundled in the app) is run in the page
/// before the site's own code. The site itself (index.html on GitHub Pages) doesn't change for this: the web
/// version keeps working on its own, and the bridge only adds app features on top of it.
class AppViewController: CAPBridgeViewController, WKScriptMessageHandler {

    /// Is there internet right now? (nil until iOS has told us once, a moment after launch)
    private let pathMonitor = NWPathMonitor()
    private var online: Bool?

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(LiHeatNativePlugin())   // Capacitor.Plugins.LiHeatNative (step 2); must come before the bridge script
        injectBridgeScript()
        startOfflineCheck()
    }

    // MARK: no signal → the app's own "No connection" screen

    /// With no signal, the site's offline helper (sw.js) can open an old saved copy of the page, which then has no data
    /// (it shows demo data). In the app we show the "No connection" screen (www/offline.html) instead, and that screen
    /// opens the live site again by itself once you're back online. liheat-bridge.js tells us at the start of every
    /// page load whether the phone is online.
    private func startOfflineCheck() {
        webView?.configuration.userContentController.add(WeakScriptHandler(self), name: "liheatPage")
        pathMonitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async { self?.online = path.status == .satisfied }
        }
        pathMonitor.start(queue: DispatchQueue(label: "liheat.network"))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "liheatPage", message.frameInfo.isMainFrame,
              let body = message.body as? [String: Any],
              webView?.url?.scheme == "https" else { return }       // only the live site, never the offline screen itself
        let pageOnline = body["online"] as? Bool ?? true
        if !pageOnline || online == false { showOfflineScreen() }
    }

    private func showOfflineScreen() {
        guard let url = bridge?.config.errorPathURL else { return }
        CAPLog.print("⚡️  LI Heat: no connection, showing the offline screen")
        webView?.load(URLRequest(url: url))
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

/// Lets the web view call AppViewController without keeping it alive forever (WebKit holds its message handlers strongly).
private final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
