// Scout CarPlay: the map the car screen shows. Apple's rules for navigation apps: this window may only ever
// show a map (no video, no other screens). Buttons, lists and the turn card are drawn by CarPlay itself.

import UIKit
import MapKit
import CoreLocation

final class CarPlayMapViewController: UIViewController, MKMapViewDelegate {
    let mapView = MKMapView()
    let isDashboard: Bool

    /// While true the map keeps the car in view, pointing the way you're driving when a route is on.
    var following = true { didSet { if following { recenter(animated: true) } } }
    private var navigating = false
    private var routeOverlay: MKPolyline?
    private var previewOverlays: [MKPolyline] = []
    private var selectedPreview: MKPolyline?
    private var hazards: [String: MKPointAnnotation] = [:]
    private var lastLocation: CLLocation?
    private var zoomDistance: CLLocationDistance = 900

    init(dashboard: Bool = false) {
        isDashboard = dashboard
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.clipsToBounds = true
        mapView.delegate = self
        mapView.showsUserLocation = true
        mapView.pointOfInterestFilter = .excludingAll
        mapView.showsCompass = false
        mapView.showsScale = false
        mapView.isRotateEnabled = false
        mapView.overrideUserInterfaceStyle = .dark
        view.addSubview(mapView)
        NotificationCenter.default.addObserver(self, selector: #selector(storeChanged), name: ScoutCarPlayStore.didChange, object: nil)
        storeChanged()
    }

    // Keep the car in the middle of the part of the screen CarPlay leaves free (not under the turn card).
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let b = view.bounds, i = view.safeAreaInsets
        let cx = i.left + (b.width - i.left - i.right) / 2
        let cy = i.top + (b.height - i.top - i.bottom) / 2
        let hw = max(cx, b.width - cx), hh = max(cy, b.height - cy)
        mapView.frame = CGRect(x: cx - hw, y: cy - hh, width: hw * 2, height: hh * 2)
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        view.setNeedsLayout()
    }

    // MARK: following the car

    func update(location: CLLocation) {
        lastLocation = location
        if following { recenter(animated: true) }
    }

    func recenter(animated: Bool) {
        guard let l = lastLocation ?? mapView.userLocation.location else { return }
        let course = l.course >= 0 && l.speed > 1.5 ? l.course : mapView.camera.heading
        let speed = max(0, l.speed)
        let cam: MKMapCamera
        if navigating {
            // look a little ahead of the car, tilted, turned the way you're going
            let ahead = min(250, 60 + speed * 6)
            let center = Self.offset(l.coordinate, meters: ahead, bearing: course)
            cam = MKMapCamera(lookingAtCenter: center, fromDistance: zoomDistance * (speed > 25 ? 1.6 : 1), pitch: 45, heading: course)
        } else {
            cam = MKMapCamera(lookingAtCenter: l.coordinate, fromDistance: zoomDistance * 2.5, pitch: 0, heading: 0)
        }
        if animated {
            UIView.animate(withDuration: 0.9, delay: 0, options: [.curveLinear, .beginFromCurrentState, .allowUserInteraction]) {
                self.mapView.camera = cam
            }
        } else {
            mapView.camera = cam
        }
    }

    func zoom(in zoomIn: Bool) {
        if following {
            zoomDistance = min(20_000, max(250, zoomDistance * (zoomIn ? 0.6 : 1.6)))
            recenter(animated: true)
        } else {
            let c = mapView.camera.copy() as! MKMapCamera
            c.centerCoordinateDistance = min(2_000_000, max(250, c.centerCoordinateDistance * (zoomIn ? 0.6 : 1.6)))
            mapView.setCamera(c, animated: true)
        }
    }

    /// Move the map when the driver uses CarPlay's pan arrows.
    func pan(dx: CGFloat, dy: CGFloat) {
        following = false
        let size = mapView.bounds.size
        let p = CGPoint(x: size.width / 2 + dx * size.width * 0.3, y: size.height / 2 + dy * size.height * 0.3)
        mapView.setCenter(mapView.convert(p, toCoordinateFrom: mapView), animated: true)
    }

    // MARK: routes

    func showNavigation(_ route: ScoutRoute?) {
        clearPreviews()
        if let o = routeOverlay { mapView.removeOverlay(o); routeOverlay = nil }
        navigating = route != nil
        if let r = route {
            routeOverlay = r.polyline
            mapView.addOverlay(r.polyline, level: .aboveRoads)
            following = true
        }
        recenter(animated: true)
    }

    func showPreviews(_ routes: [ScoutRoute], selected: Int) {
        clearPreviews()
        if let o = routeOverlay { mapView.removeOverlay(o); routeOverlay = nil }
        navigating = false
        previewOverlays = routes.map { $0.polyline }
        selectPreview(selected)
    }

    func selectPreview(_ index: Int) {
        mapView.removeOverlays(previewOverlays)
        guard previewOverlays.indices.contains(index) else { return }
        selectedPreview = previewOverlays[index]
        for (i, o) in previewOverlays.enumerated() where i != index { mapView.addOverlay(o, level: .aboveRoads) }
        mapView.addOverlay(previewOverlays[index], level: .aboveRoads)       // on top
        following = false
        let i = view.safeAreaInsets
        mapView.setVisibleMapRect(previewOverlays[index].boundingMapRect,
                                  edgePadding: UIEdgeInsets(top: i.top + 40, left: i.left + 40, bottom: i.bottom + 40, right: i.right + 40),
                                  animated: true)
    }

    func clearPreviews() {
        mapView.removeOverlays(previewOverlays)
        previewOverlays = []; selectedPreview = nil
    }

    func showOverview() {
        guard let o = routeOverlay else { return }
        following = false
        let i = view.safeAreaInsets
        mapView.setVisibleMapRect(o.boundingMapRect, edgePadding: UIEdgeInsets(top: i.top + 40, left: i.left + 40, bottom: i.bottom + 40, right: i.right + 40), animated: true)
    }

    func mapView(_ mapView: MKMapView, rendererFor overlay: MKOverlay) -> MKOverlayRenderer {
        let r = MKPolylineRenderer(overlay: overlay)
        r.lineCap = .round; r.lineJoin = .round
        if overlay === routeOverlay || overlay === selectedPreview {
            r.strokeColor = UIColor(red: 0.16, green: 0.55, blue: 1, alpha: 1); r.lineWidth = 8
        } else {
            r.strokeColor = UIColor(white: 0.6, alpha: 0.8); r.lineWidth = 6
        }
        return r
    }

    // MARK: police and cameras

    @objc private func storeChanged() {
        let store = ScoutCarPlayStore.shared
        let here = lastLocation?.coordinate ?? mapView.centerCoordinate
        var want: [String: (CLLocationCoordinate2D, String)] = [:]
        for c in store.cops where ScoutGeo.meters(here, c.coordinate) < 30_000 { want["cop:" + c.id] = (c.coordinate, "Police") }
        let cams = store.cams.filter { ScoutGeo.meters(here, $0.coordinate) < 15_000 }.prefix(200)
        for c in cams { want[String(format: "cam:%.5f,%.5f", c.lat, c.lon)] = (c.coordinate, c.max.isEmpty ? "Camera" : "Camera \(c.max)") }
        for (k, a) in hazards where want[k] == nil { mapView.removeAnnotation(a); hazards[k] = nil }
        for (k, v) in want where hazards[k] == nil {
            let a = MKPointAnnotation(); a.coordinate = v.0; a.title = v.1; a.subtitle = k
            hazards[k] = a; mapView.addAnnotation(a)
        }
    }

    func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
        guard let a = annotation as? MKPointAnnotation, let key = a.subtitle else { return nil }
        let isCop = key.hasPrefix("cop:")
        let id = isCop ? "cop" : "cam"
        let v = (mapView.dequeueReusableAnnotationView(withIdentifier: id) as? MKMarkerAnnotationView) ?? MKMarkerAnnotationView(annotation: a, reuseIdentifier: id)
        v.annotation = a
        v.markerTintColor = isCop ? .systemRed : .systemOrange
        v.glyphImage = UIImage(systemName: isCop ? "exclamationmark.shield.fill" : "camera.fill")
        v.titleVisibility = .hidden
        v.subtitleVisibility = .hidden
        v.displayPriority = isCop ? .required : .defaultHigh
        v.canShowCallout = false
        return v
    }

    // MARK: helpers

    static func offset(_ c: CLLocationCoordinate2D, meters: Double, bearing: Double) -> CLLocationCoordinate2D {
        let r = 6_371_000.0, br = bearing * .pi / 180, la = c.latitude * .pi / 180, lo = c.longitude * .pi / 180, d = meters / r
        let la2 = asin(sin(la) * cos(d) + cos(la) * sin(d) * cos(br))
        let lo2 = lo + atan2(sin(br) * sin(d) * cos(la), cos(d) - sin(la) * sin(la2))
        return CLLocationCoordinate2D(latitude: la2 * 180 / .pi, longitude: lo2 * 180 / .pi)
    }
}
