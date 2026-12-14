// Scout CarPlay: CarPlay needs the app to use "scenes". This is the iPhone screen's scene. It loads the same
// Main storyboard as before (Capacitor's web view) and passes links and Universal Links on to Capacitor,
// which the old AppDelegate used to receive directly.

import UIKit
import Capacitor

final class PhoneSceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        // The window and Main storyboard come from the Info.plist scene settings (UISceneStoryboardFile = Main).
        if let ctx = connectionOptions.urlContexts.first { open(ctx.url) }
        if let activity = connectionOptions.userActivities.first { continueActivity(activity) }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        if let ctx = URLContexts.first { open(ctx.url) }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        continueActivity(userActivity)
    }

    private func open(_ url: URL) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: [:])
    }

    private func continueActivity(_ activity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: activity, restorationHandler: { _ in })
    }
}
