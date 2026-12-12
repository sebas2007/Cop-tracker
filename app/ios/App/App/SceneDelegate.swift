import UIKit
import Capacitor

/// The app's window (UIKit scene life cycle).
///
/// Apps built with the newest iOS SDK must use scenes, or iOS refuses to launch them. Info.plist
/// (UIApplicationSceneManifest) names this class and Main.storyboard, so UIKit makes the window and puts
/// AppViewController (the live LI Heat site) in it. Links that open the app are passed on to Capacitor,
/// the same way AppDelegate does it for older iOS behavior.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        // The window and AppViewController come from Main.storyboard (UISceneStoryboardFile in Info.plist).
        // A link or Universal Link that launched the app arrives here instead of in AppDelegate.
        if let context = connectionOptions.urlContexts.first {
            open(context)
        }
        if let activity = connectionOptions.userActivities.first {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: activity, restorationHandler: { _ in })
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts { open(context) }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
    }

    private func open(_ context: UIOpenURLContext) {
        var options: [UIApplication.OpenURLOptionsKey: Any] = [:]
        if let source = context.options.sourceApplication { options[.sourceApplication] = source }
        if let annotation = context.options.annotation { options[.annotation] = annotation }
        options[.openInPlace] = context.options.openInPlace
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: context.url, options: options)
    }
}
