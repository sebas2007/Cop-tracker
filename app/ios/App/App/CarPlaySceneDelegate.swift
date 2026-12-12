import UIKit
import CarPlay

/// A simple CarPlay test screen (Roadmap step 4, test only).
///
/// CarPlay can't show the website: it only draws Apple's own screens. This one is a list that shows whether
/// the app sees you driving, your speed, and whether your drives are shared with friends, using the same
/// numbers as the background location code (LocationTracker). It updates every 2 seconds while CarPlay is open.
///
/// It only appears in Xcode's CarPlay simulator for now. In a real car, iOS shows an app in CarPlay only if
/// Apple has given it a CarPlay permission (entitlement), which needs the paid developer account. The
/// simulator build gets a test entitlement from CarPlaySimulator.entitlements; iPhone builds get none, so
/// they keep signing with a free Apple ID.
final class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {

    private var interfaceController: CPInterfaceController?
    private var connected = false

    private let driveItem = CPListItem(text: "Drive", detailText: "Not driving")
    private let speedItem = CPListItem(text: "Speed", detailText: "–")
    private let shareItem = CPListItem(text: "Share my drives", detailText: "On")
    private let noteItem = CPListItem(text: "Alerts and the map", detailText: "Open the app on your iPhone")

    func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene,
                                  didConnect interfaceController: CPInterfaceController) {
        self.interfaceController = interfaceController
        connected = true
        for item in [driveItem, speedItem, shareItem, noteItem] {
            item.handler = { _, completion in completion() }    // tapping a row does nothing yet
        }
        let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "LI Heat"
        let list = CPListTemplate(title: name, sections: [
            CPListSection(items: [driveItem, speedItem, shareItem], header: "Right now", sectionIndexTitle: nil),
            CPListSection(items: [noteItem], header: "Test screen", sectionIndexTitle: nil),
        ])
        refresh()
        interfaceController.setRootTemplate(list, animated: false, completion: nil)
    }

    func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene,
                                  didDisconnectInterfaceController interfaceController: CPInterfaceController) {
        connected = false
        self.interfaceController = nil
    }

    /// Reads the drive from LocationTracker and updates the rows, then again in 2 seconds while CarPlay is open.
    private func refresh() {
        guard connected else { return }
        let s = LocationTracker.shared.carPlayStatus
        driveItem.setDetailText(s.driving ? "Driving" : "Not driving")
        speedItem.setDetailText(s.mph > 0 ? "\(s.mph) mph" : "–")
        shareItem.setDetailText(s.sharing ? "On" : "Off")
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.refresh() }
    }
}
