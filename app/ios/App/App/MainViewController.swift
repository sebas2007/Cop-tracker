// The web view that loads Scout, with Scout's own native plugins registered.
import UIKit
import Capacitor

class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(ScoutFlightPlugin())
        bridge?.registerPluginInstance(ScoutTransitPlugin())
    }
}
