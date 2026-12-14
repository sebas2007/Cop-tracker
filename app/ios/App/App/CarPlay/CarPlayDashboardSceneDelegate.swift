// Scout CarPlay: the small map in CarPlay's Dashboard (the split screen next to music and calendar),
// with Home and Work buttons that start a trip right away.

import UIKit
import CarPlay
import CoreLocation

final class CarPlayDashboardSceneDelegate: UIResponder, CPTemplateApplicationDashboardSceneDelegate {
    private var mapVC: CarPlayMapViewController?
    private var controller: CPDashboardController?
    private var locId: UUID?

    func templateApplicationDashboardScene(_ scene: CPTemplateApplicationDashboardScene, didConnect dashboardController: CPDashboardController, to window: UIWindow) {
        let vc = CarPlayMapViewController(dashboard: true)
        window.rootViewController = vc
        mapVC = vc
        controller = dashboardController
        locId = ScoutLocation.shared.start { [weak self] l in self?.mapVC?.update(location: l) }
        NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: ScoutCarPlayStore.didChange, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(navChanged), name: CarPlaySceneDelegate.navChanged, object: nil)
        refresh()
        navChanged()
    }

    func templateApplicationDashboardScene(_ scene: CPTemplateApplicationDashboardScene, didDisconnect dashboardController: CPDashboardController, from window: UIWindow) {
        NotificationCenter.default.removeObserver(self)
        if let id = locId { ScoutLocation.shared.stop(id) }
        mapVC = nil; controller = nil
    }

    @objc private func navChanged() {
        mapVC?.showNavigation(CarPlaySceneDelegate.activeRoute)
    }

    @objc private func refresh() {
        let places = ScoutCarPlayStore.shared.places
        var buttons: [CPDashboardButton] = []
        func add(_ p: ScoutPlace?, _ title: String, _ symbol: String) {
            guard let p = p else { return }
            buttons.append(CPDashboardButton(titleVariants: [title], subtitleVariants: [p.addr.isEmpty ? p.name : p.addr],
                                             image: ManeuverArt.image(symbol, size: 24, color: .white)) { _ in
                if let main = CarPlaySceneDelegate.current { main.startDirect(to: p) }
                else { CarPlaySceneDelegate.pendingDestination = p }
            })
        }
        add(places.home, "Home", "house.fill")
        add(places.work, "Work", "briefcase.fill")
        if controller?.shortcutButtons.map({ $0.titleVariants }) != buttons.map({ $0.titleVariants }) {
            controller?.shortcutButtons = buttons
        }
    }
}
