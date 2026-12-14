// Scout CarPlay: the car screen itself. CarPlay draws the buttons, lists and turn card from the templates here;
// the map underneath is CarPlayMapViewController.
//
// Two kinds of trip:
//  • started on the iPhone (Scout's Drive mode): the car follows the phone's route and the phone stays in charge.
//    End / Add stop / Go here instead are sent to the page (window.scoutNativeCommand).
//  • started on the car screen: the app finds the route itself (same OSRM server as the page) and guides on its own.

import UIKit
import CarPlay
import MapKit
import CoreLocation

final class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate, CPMapTemplateDelegate, CPSearchTemplateDelegate {

    static weak var current: CarPlaySceneDelegate?
    /// A trip asked for before the main car screen was ready (e.g. from a dashboard button).
    static var pendingDestination: ScoutPlace?
    static let navChanged = Notification.Name("ScoutCarPlayNavChanged")
    /// The route being driven right now, for the dashboard map.
    static private(set) var activeRoute: ScoutRoute?

    private var ic: CPInterfaceController?
    private var carWindow: CPWindow?
    private var mapVC: CarPlayMapViewController!
    private var mapTemplate: CPMapTemplate!

    private enum Owner { case car, phone }
    private var owner: Owner?
    private var trip: CPTrip?
    private var session: CPNavigationSession?
    private var navigator: ScoutNavigator?
    private var adoptedPhoneVersion = -1
    private var shownStep: Int?
    private var shownManeuvers: [CPManeuver] = []

    private var previewRoutes: [ScoutRoute] = []
    private var previewDest: ScoutPlace?

    private var locId: UUID?
    private var lastFix: CLLocation?
    private var lastTripEstimate = Date.distantPast
    private var lastAlertCheck = Date.distantPast
    private var lastReroute = Date.distantPast
    private var rerouting = false
    private var alerted = Set<String>()
    private var alertedAt: [String: Date] = [:]
    private var panning = false

    private var searchWork: DispatchWorkItem?

    // MARK: - connect / disconnect

    func templateApplicationScene(_ scene: CPTemplateApplicationScene, didConnect interfaceController: CPInterfaceController, to window: CPWindow) {
        Self.current = self
        ic = interfaceController
        carWindow = window
        mapVC = CarPlayMapViewController()
        window.rootViewController = mapVC

        mapTemplate = CPMapTemplate()
        mapTemplate.mapDelegate = self
        mapTemplate.automaticallyHidesNavigationBar = true
        mapTemplate.hidesButtonsWithNavigationBar = false
        mapTemplate.guidanceBackgroundColor = UIColor(red: 0.07, green: 0.09, blue: 0.12, alpha: 1)
        mapTemplate.tripEstimateStyle = .dark
        mapTemplate.mapButtons = makeMapButtons()
        setBarButtons()
        interfaceController.setRootTemplate(mapTemplate, animated: false, completion: nil)

        locId = ScoutLocation.shared.start { [weak self] l in self?.onFix(l) }
        NotificationCenter.default.addObserver(self, selector: #selector(storeChanged), name: ScoutCarPlayStore.didChange, object: nil)
        storeChanged()
        if let d = Self.pendingDestination { Self.pendingDestination = nil; startDirect(to: d) }
    }

    func templateApplicationScene(_ scene: CPTemplateApplicationScene, didDisconnect interfaceController: CPInterfaceController, from window: CPWindow) {
        NotificationCenter.default.removeObserver(self)
        if let id = locId { ScoutLocation.shared.stop(id) }
        if session != nil { session?.cancelTrip() }
        clearTrip(speak: false)
        ic = nil; carWindow = nil
        if Self.current === self { Self.current = nil }
    }

    // MARK: - buttons

    private func setBarButtons() {
        guard let t = mapTemplate else { return }
        if panning {
            let done = CPBarButton(title: "Done") { [weak self] _ in self?.mapTemplate.dismissPanningInterface(animated: true) }
            t.leadingNavigationBarButtons = []
            t.trailingNavigationBarButtons = [done]
            return
        }
        let places = CPBarButton(title: "Places") { [weak self] _ in self?.showPlaces() }
        let report = CPBarButton(title: "Report") { [weak self] _ in self?.askReport() }
        if session != nil {
            let voice = CPBarButton(image: ManeuverArt.image(ScoutVoice.shared.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", size: 20, color: .white)) { [weak self] _ in
                ScoutVoice.shared.muted.toggle()
                if ScoutVoice.shared.muted { ScoutVoice.shared.stop() }
                self?.setBarButtons()
            }
            let end = CPBarButton(title: "End") { [weak self] _ in self?.endTrip() }
            t.leadingNavigationBarButtons = [places, voice]
            t.trailingNavigationBarButtons = [report, end]
        } else {
            let search = CPBarButton(image: ManeuverArt.image("magnifyingglass", size: 20, color: .white)) { [weak self] _ in self?.showSearch() }
            t.leadingNavigationBarButtons = [places, search]
            t.trailingNavigationBarButtons = [report]
        }
    }

    private func makeMapButtons() -> [CPMapButton] {
        func button(_ symbol: String, _ action: @escaping () -> Void) -> CPMapButton {
            let b = CPMapButton { _ in action() }
            b.image = ManeuverArt.image(symbol, size: 22, color: .white)
            return b
        }
        return [
            button("arrow.up.and.down.and.arrow.left.and.right") { [weak self] in self?.mapTemplate.showPanningInterface(animated: true) },
            button("plus.magnifyingglass") { [weak self] in self?.mapVC.zoom(in: true) },
            button("minus.magnifyingglass") { [weak self] in self?.mapVC.zoom(in: false) },
            button("location.fill") { [weak self] in
                guard let self = self else { return }
                if self.mapVC.following && self.session != nil { self.mapVC.showOverview() } else { self.mapVC.following = true }
            },
        ]
    }

    // MARK: - places, search

    private func showPlaces() {
        let store = ScoutCarPlayStore.shared
        var saved: [CPListItem] = []
        if let h = store.places.home { saved.append(placeItem(h, title: "Home", symbol: "house.fill")) }
        if let w = store.places.work { saved.append(placeItem(w, title: "Work", symbol: "briefcase.fill")) }
        for f in store.places.favs { saved.append(placeItem(f, title: f.name, symbol: "star.fill")) }
        let recent = store.places.recent.prefix(8).map { placeItem($0, title: $0.name, symbol: "clock") }
        let nearby: [CPListItem] = [("Gas", "fuelpump.fill", "gas station"), ("Food", "fork.knife", "restaurant"),
                                    ("Coffee", "cup.and.saucer.fill", "coffee"), ("Parking", "parkingsign", "parking"),
                                    ("EV charging", "bolt.car.fill", "ev charging station")].map { (title, symbol, query) in
            let item = CPListItem(text: title, detailText: nil, image: ManeuverArt.image(symbol, size: 22, color: .white))
            item.handler = { [weak self] _, done in self?.showNearby(title: title, query: query); done() }
            return item
        }
        var sections: [CPListSection] = []
        if !saved.isEmpty { sections.append(CPListSection(items: saved, header: "Saved", sectionIndexTitle: nil)) }
        if !recent.isEmpty { sections.append(CPListSection(items: Array(recent), header: "Recent", sectionIndexTitle: nil)) }
        sections.append(CPListSection(items: nearby, header: "Nearby", sectionIndexTitle: nil))
        let list = CPListTemplate(title: "Places", sections: sections)
        if saved.isEmpty && recent.isEmpty {
            list.emptyViewSubtitleVariants = ["Save Home, Work and favorites in Scout on your iPhone."]
        }
        ic?.pushTemplate(list, animated: true, completion: nil)
    }

    private func placeItem(_ p: ScoutPlace, title: String, symbol: String) -> CPListItem {
        var detail = p.addr
        if let here = lastFix?.coordinate {
            let d = ScoutGeo.short(ScoutGeo.meters(here, p.coordinate))
            detail = detail.isEmpty ? d : "\(d) · \(detail)"
        }
        let item = CPListItem(text: title, detailText: detail, image: ManeuverArt.image(symbol, size: 22, color: .white))
        item.handler = { [weak self] _, done in self?.chose(p); done() }
        return item
    }

    private func showNearby(title: String, query: String) {
        let loading = CPListTemplate(title: title, sections: [])
        loading.emptyViewTitleVariants = ["Searching…"]
        ic?.pushTemplate(loading, animated: true, completion: nil)
        search(query) { [weak self] places in
            guard let self = self else { return }
            if places.isEmpty { loading.emptyViewTitleVariants = ["Nothing found nearby"]; return }
            let items = places.map { self.placeItem($0, title: $0.name, symbol: "mappin") }
            loading.updateSections([CPListSection(items: items)])
        }
    }

    private func showSearch() {
        let t = CPSearchTemplate()
        t.delegate = self
        ic?.pushTemplate(t, animated: true, completion: nil)
    }

    /// Apple Maps place search near the car (free, no key).
    private func search(_ text: String, done: @escaping ([ScoutPlace]) -> Void) {
        let req = MKLocalSearch.Request()
        req.naturalLanguageQuery = text
        if let c = lastFix?.coordinate { req.region = MKCoordinateRegion(center: c, latitudinalMeters: 30_000, longitudinalMeters: 30_000) }
        MKLocalSearch(request: req).start { resp, _ in
            let here = self.lastFix?.coordinate
            var out: [ScoutPlace] = (resp?.mapItems ?? []).compactMap { m in
                let c = m.placemark.coordinate
                let addr = [m.placemark.subThoroughfare, m.placemark.thoroughfare, m.placemark.locality].compactMap { $0 }.joined(separator: " ")
                return ScoutPlace(name: m.name ?? "Place", addr: addr, lat: c.latitude, lon: c.longitude)
            }
            if let h = here { out.sort { ScoutGeo.meters(h, $0.coordinate) < ScoutGeo.meters(h, $1.coordinate) } }
            DispatchQueue.main.async { done(Array(out.prefix(12))) }
        }
    }

    func searchTemplate(_ searchTemplate: CPSearchTemplate, updatedSearchText searchText: String, completionHandler: @escaping ([CPListItem]) -> Void) {
        searchWork?.cancel()
        let text = searchText.trimmingCharacters(in: .whitespaces)
        guard text.count >= 2 else { completionHandler([]); return }
        let store = ScoutCarPlayStore.shared
        let mine = ([store.places.home, store.places.work].compactMap { $0 } + store.places.favs + store.places.recent)
            .filter { $0.name.localizedCaseInsensitiveContains(text) || $0.addr.localizedCaseInsensitiveContains(text) }
        let work = DispatchWorkItem { [weak self] in
            self?.search(text) { found in
                let list = (mine + found).prefix(12)
                completionHandler(list.map { p in
                    let item = CPListItem(text: p.name, detailText: p.addr)
                    item.userInfo = p.json
                    return item
                })
            }
        }
        searchWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
    }

    func searchTemplate(_ searchTemplate: CPSearchTemplate, selectedResult item: CPListItem, completionHandler: @escaping () -> Void) {
        if let p = ScoutPlace(item.userInfo) { chose(p) }
        completionHandler()
    }

    func searchTemplateSearchButtonPressed(_ searchTemplate: CPSearchTemplate) { }

    /// A place was picked from a list. With no trip: show route choices. During a trip: ask what to do with it.
    private func chose(_ p: ScoutPlace) {
        guard session != nil else { preview(to: p); return }
        let add = CPAlertAction(title: "Add as next stop", style: .default) { [weak self] _ in
            self?.ic?.dismissTemplate(animated: true, completion: nil); self?.addStop(p)
        }
        let go = CPAlertAction(title: "Go here instead", style: .default) { [weak self] _ in
            self?.ic?.dismissTemplate(animated: true, completion: nil); self?.goInstead(p)
        }
        let cancel = CPAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in self?.ic?.dismissTemplate(animated: true, completion: nil) }
        ic?.presentTemplate(CPActionSheetTemplate(title: p.name, message: p.addr.isEmpty ? nil : p.addr, actions: [add, go, cancel]), animated: true, completion: nil)
    }

    // MARK: - route choices (trip preview)

    private func preview(to dest: ScoutPlace) {
        ic?.popToRootTemplate(animated: true, completion: nil)
        guard let here = lastFix?.coordinate ?? ScoutLocation.shared.last?.coordinate else {
            showMessage("Waiting for your location"); return
        }
        ScoutRouter.routes(from: here, to: dest) { [weak self] result in
            guard let self = self, self.session == nil else { return }
            switch result {
            case .failure(let e): self.showMessage(e.localizedDescription)
            case .success(let routes):
                self.previewRoutes = routes
                self.previewDest = dest
                let trip = self.makeTrip(to: dest, routes: routes)
                self.mapTemplate.showTripPreviews([trip], textConfiguration: CPTripPreviewTextConfiguration(startButtonTitle: "Go", additionalRoutesButtonTitle: "Routes", overviewButtonTitle: "Overview"))
                self.mapTemplate.updateEstimates(self.estimates(routes[0].distance, routes[0].duration), for: trip)
                self.mapVC.showPreviews(routes, selected: 0)
            }
        }
    }

    private func makeTrip(to dest: ScoutPlace, routes: [ScoutRoute]) -> CPTrip {
        let cops = ScoutCarPlayStore.shared.cops
        let choices = routes.enumerated().map { (i, r) -> CPRouteChoice in
            let n = r.policeCount(cops)
            let police = n == 0 ? "No police reported" : (n == 1 ? "1 police report" : "\(n) police reports")
            let name = i == 0 ? "Fastest" : "Route \(i + 1)"
            let c = CPRouteChoice(summaryVariants: ["\(name) · \(ScoutGeo.minutes(r.duration))", name],
                                  additionalInformationVariants: ["\(ScoutGeo.short(r.distance)) · \(police)"],
                                  selectionSummaryVariants: [police])
            c.userInfo = i
            return c
        }
        let t = CPTrip(origin: MKMapItem.forCurrentLocation(), destination: dest.mapItem, routeChoices: choices)
        t.userInfo = dest.json
        return t
    }

    private func estimates(_ meters: Double, _ seconds: Double) -> CPTravelEstimates {
        let miles = meters / 1609.34
        let m = miles < 0.1 ? Measurement(value: (meters * 3.28084 / 50).rounded() * 50, unit: UnitLength.feet)
                            : Measurement(value: (miles * 10).rounded() / 10, unit: UnitLength.miles)
        return CPTravelEstimates(distanceRemaining: m, timeRemaining: max(0, seconds))
    }

    func mapTemplate(_ mapTemplate: CPMapTemplate, selectedPreviewFor trip: CPTrip, using routeChoice: CPRouteChoice) {
        let i = routeChoice.userInfo as? Int ?? 0
        mapVC.selectPreview(i)
        if previewRoutes.indices.contains(i) {
            mapTemplate.updateEstimates(estimates(previewRoutes[i].distance, previewRoutes[i].duration), for: trip)
        }
    }

    func mapTemplate(_ mapTemplate: CPMapTemplate, startedTrip trip: CPTrip, using routeChoice: CPRouteChoice) {
        let i = routeChoice.userInfo as? Int ?? 0
        guard previewRoutes.indices.contains(i), let dest = previewDest else { return }
        mapTemplate.hideTripPreviews()
        begin(trip: trip, route: previewRoutes[i], stops: [], dest: dest, owner: .car)
    }

    func mapTemplateDidCancelNavigation(_ mapTemplate: CPMapTemplate) {
        // CarPlay ended it (for example another navigation app started)
        session = nil
        clearTrip(speak: false)
    }

    /// Start right away with the fastest route (dashboard buttons).
    func startDirect(to dest: ScoutPlace) {
        guard session == nil else { goInstead(dest); return }
        guard let here = lastFix?.coordinate ?? ScoutLocation.shared.last?.coordinate else { preview(to: dest); return }
        ScoutRouter.routes(from: here, to: dest) { [weak self] result in
            guard let self = self, self.session == nil else { return }
            guard case .success(let routes) = result, let r = routes.first else { self.showMessage("Couldn't find a route"); return }
            self.mapTemplate.hideTripPreviews()
            self.begin(trip: self.makeTrip(to: dest, routes: [r]), route: r, stops: [], dest: dest, owner: .car)
        }
    }

    // MARK: - guidance

    private func begin(trip: CPTrip, route: ScoutRoute, stops: [ScoutPlace], dest: ScoutPlace, owner: Owner) {
        self.trip = trip
        self.owner = owner
        session = mapTemplate.startNavigationSession(for: trip)
        alerted = []
        previewRoutes = []; previewDest = nil
        setRoute(route, stops: stops, dest: dest)
        setBarButtons()
        if let n = navigator { ScoutVoice.shared.say(n.openingLine()) }
    }

    private func setRoute(_ route: ScoutRoute, stops: [ScoutPlace], dest: ScoutPlace) {
        navigator = ScoutNavigator(route: route, stops: stops, destination: dest)
        shownStep = nil
        rerouting = false
        mapVC.showNavigation(route)
        Self.activeRoute = route
        NotificationCenter.default.post(name: Self.navChanged, object: route)
        if let l = lastFix { onFix(l) }
    }

    private func onFix(_ l: CLLocation) {
        lastFix = l
        mapVC?.update(location: l)
        if Date().timeIntervalSince(lastAlertCheck) > 1 { lastAlertCheck = Date(); checkHazards(l) }
        guard let nav = navigator, let session = session, !rerouting else { return }
        let p = nav.update(l)

        if p.arrived {
            ScoutVoice.shared.say("You have arrived at \(nav.destination.name).")
            session.finishTrip()
            clearTrip(speak: false)
            return
        }
        if let stop = p.reachedStop { ScoutVoice.shared.say("You've reached \(stop.name).") }

        if p.offRoute && Date().timeIntervalSince(lastReroute) > 10 { reroute(from: l); return }

        // turn card
        if p.stepIndex != shownStep { showManeuvers(nav, from: p.stepIndex) }
        if let current = shownManeuvers.first {
            session.updateEstimates(estimates(p.toManeuver, p.timeToManeuver), for: current)
        }
        if let trip = trip, Date().timeIntervalSince(lastTripEstimate) > 2 {
            lastTripEstimate = Date()
            mapTemplate.updateEstimates(estimates(p.remaining, p.timeRemaining), for: trip)
        }
        if let line = nav.prompt(for: p, speed: max(0, l.speed)) { ScoutVoice.shared.say(line) }
    }

    private func showManeuvers(_ nav: ScoutNavigator, from index: Int?) {
        shownStep = index
        guard let i = index else { session?.upcomingManeuvers = []; shownManeuvers = []; return }
        var list: [CPManeuver] = [maneuver(nav, i)]
        // show the turn after this one too when it comes right after (under 300 m)
        if i + 1 < nav.route.steps.count, nav.route.steps[i + 1].start - nav.route.steps[i].start < 300 {
            list.append(maneuver(nav, i + 1))
        }
        shownManeuvers = list
        session?.upcomingManeuvers = list
    }

    private func maneuver(_ nav: ScoutNavigator, _ i: Int) -> CPManeuver {
        let step = nav.route.steps[i]
        let m = CPManeuver()
        m.instructionVariants = ScoutWords.variants(step, destination: nav.destination, isFinal: nav.isFinal(i))
        m.symbolImage = ManeuverArt.symbol(for: step)
        if let lanes = ManeuverArt.lanes(step.lanes) { m.junctionImage = lanes }
        let dist = max(0, step.start - (nav.last?.along ?? 0))
        m.initialTravelEstimates = estimates(dist, dist / 15)
        m.userInfo = i
        return m
    }

    private func reroute(from l: CLLocation) {
        guard let nav = navigator else { return }
        lastReroute = Date()
        rerouting = true
        session?.pauseTrip(for: .rerouting, description: "Finding a new route")
        let leg = nav.last?.leg ?? 0
        let remainingStops = Array(nav.stops.dropFirst(leg))
        ScoutRouter.routes(from: l.coordinate, via: remainingStops, to: nav.destination) { [weak self] result in
            guard let self = self, self.session != nil else { return }
            if case .success(let routes) = result, let r = routes.first {
                self.setRoute(r, stops: remainingStops, dest: nav.destination)
            } else {
                self.rerouting = false        // try again in 10 s
            }
        }
    }

    private func addStop(_ p: ScoutPlace) {
        guard let nav = navigator else { return }
        if owner == .phone { ScoutCarPlayStore.shared.sendToPhone(["type": "stop", "place": p.json]); showMessage("Adding \(p.name)…"); return }
        let leg = nav.last?.leg ?? 0
        let stops = [p] + nav.stops.dropFirst(leg)
        guard let here = lastFix?.coordinate else { return }
        session?.pauseTrip(for: .loading, description: "Adding \(p.name)")
        rerouting = true
        ScoutRouter.routes(from: here, via: stops, to: nav.destination) { [weak self] result in
            guard let self = self, self.session != nil else { return }
            if case .success(let routes) = result, let r = routes.first { self.setRoute(r, stops: stops, dest: nav.destination) }
            else { self.rerouting = false; self.showMessage("Couldn't add that stop") }
        }
    }

    private func goInstead(_ p: ScoutPlace) {
        if owner == .phone { ScoutCarPlayStore.shared.sendToPhone(["type": "go", "dest": p.json]); showMessage("Going to \(p.name)…"); return }
        guard let here = lastFix?.coordinate else { return }
        session?.pauseTrip(for: .loading, description: "Going to \(p.name)")
        rerouting = true
        ScoutRouter.routes(from: here, to: p) { [weak self] result in
            guard let self = self, self.session != nil else { return }
            if case .success(let routes) = result, let r = routes.first { self.setRoute(r, stops: [], dest: p) }
            else { self.rerouting = false; self.showMessage("Couldn't find a route") }
        }
    }

    private func endTrip() {
        if owner == .phone { ScoutCarPlayStore.shared.sendToPhone(["type": "end"]) }
        session?.cancelTrip()
        clearTrip(speak: false)
    }

    private func clearTrip(speak: Bool) {
        session = nil; trip = nil; navigator = nil; owner = nil
        shownStep = nil; shownManeuvers = []; rerouting = false
        ScoutVoice.shared.stop()
        mapVC?.showNavigation(nil)
        Self.activeRoute = nil
        NotificationCenter.default.post(name: Self.navChanged, object: nil)
        setBarButtons()
    }

    // MARK: - following a trip started on the iPhone

    @objc private func storeChanged() {
        let store = ScoutCarPlayStore.shared
        if store.phoneNavActive, let route = store.phoneRoute, let dest = store.phoneDest {
            if session == nil {
                mapTemplate.hideTripPreviews()
                previewRoutes = []; previewDest = nil
                adoptedPhoneVersion = store.phoneRouteVersion
                begin(trip: makeTrip(to: dest, routes: [route]), route: route, stops: store.phoneStops, dest: dest, owner: .phone)
            } else if owner == .phone, store.phoneRouteVersion != adoptedPhoneVersion {
                adoptedPhoneVersion = store.phoneRouteVersion
                setRoute(route, stops: store.phoneStops, dest: dest)
            }
        } else if !store.phoneNavActive, owner == .phone {
            session?.finishTrip()
            clearTrip(speak: false)
        }
    }

    // MARK: - police and cameras

    private func checkHazards(_ l: CLLocation) {
        let store = ScoutCarPlayStore.shared
        guard mapTemplate.currentNavigationAlert == nil else { return }
        let p = navigator?.last
        let moving = l.speed > 3 && l.course >= 0

        /// meters ahead of us, or nil if behind / off the route / not in our direction
        func ahead(_ c: CLLocationCoordinate2D, within limit: Double) -> Double? {
            let straight = ScoutGeo.meters(l.coordinate, c)
            guard straight < limit + 200 else { return nil }
            if let nav = navigator, let p = p {
                guard let s = nav.route.snap(c), s.offset < 60 else { return nil }
                let d = s.along - p.along
                return d > 0 && d < limit ? d : nil
            }
            guard moving, straight < limit else { return nil }
            var diff = abs(Self.bearing(l.coordinate, c) - l.course)
            if diff > 180 { diff = 360 - diff }
            return diff < 40 ? straight : nil
        }

        if store.settings.alertCops {
            let limit = min(max(store.settings.radius, 0.3) * 1609.34, navigator == nil ? 1200 : 3200)
            for cop in store.cops where !seen("cop:" + cop.id) {
                guard let d = ahead(cop.coordinate, within: limit) else { continue }
                mark("cop:" + cop.id)
                alertPolice(cop, distance: d)
                return
            }
        }
        if store.settings.alertCams {
            let limit = max(store.settings.camDist, 0.1) * 1609.34
            for cam in store.cams {
                let key = String(format: "cam:%.5f,%.5f", cam.lat, cam.lon)
                guard !seen(key), let d = ahead(cam.coordinate, within: limit) else { continue }
                mark(key)
                let sub = cam.max.isEmpty ? "In \(ScoutGeo.short(d))" : "Limit \(cam.max) · in \(ScoutGeo.short(d))"
                let ok = CPAlertAction(title: "OK", style: .cancel) { _ in }
                mapTemplate.present(navigationAlert: CPNavigationAlert(titleVariants: ["Speed camera ahead"], subtitleVariants: [sub], image: ManeuverArt.image("camera.fill", size: 26, color: .systemOrange), primaryAction: ok, secondaryAction: nil, duration: 8), animated: true)
                ScoutVoice.shared.say("Speed camera ahead.", kind: .alert)
                return
            }
        }
    }

    // During a trip each report alerts once; with no trip, again after 30 minutes.
    private func seen(_ key: String) -> Bool {
        if session != nil { return alerted.contains(key) }
        if let t = alertedAt[key] { return Date().timeIntervalSince(t) < 1800 }
        return false
    }
    private func mark(_ key: String) { alerted.insert(key); alertedAt[key] = Date() }

    private func alertPolice(_ cop: ScoutCop, distance: Double) {
        var bits = ["In \(ScoutGeo.short(distance))"]
        if !cop.street.isEmpty { bits.insert(cop.street, at: 0) }
        let ago = ScoutGeo.ago(cop.reportedAt); if !ago.isEmpty { bits.append(ago) }
        let primary: CPAlertAction, secondary: CPAlertAction?
        if let rid = cop.rid {
            primary = CPAlertAction(title: "Still there", style: .default) { _ in ScoutCarPlayStore.shared.vote(reportId: rid, stillThere: true) }
            secondary = CPAlertAction(title: "Gone", style: .cancel) { _ in ScoutCarPlayStore.shared.vote(reportId: rid, stillThere: false) }
        } else {
            primary = CPAlertAction(title: "OK", style: .cancel) { _ in }
            secondary = nil
        }
        let alert = CPNavigationAlert(titleVariants: [cop.friend ? "Police reported by a friend" : "Police reported ahead", "Police ahead"],
                                      subtitleVariants: [bits.joined(separator: " · ")],
                                      image: ManeuverArt.image("exclamationmark.shield.fill", size: 26, color: .systemRed),
                                      primaryAction: primary, secondaryAction: secondary, duration: 12)
        mapTemplate.present(navigationAlert: alert, animated: true)
        ScoutVoice.shared.say("Police reported ahead, in \(ScoutGeo.spoken(distance)).", kind: .alert)
    }

    // MARK: - report police

    private func askReport() {
        let report = CPAlertAction(title: "Report police", style: .default) { [weak self] _ in
            self?.ic?.dismissTemplate(animated: true, completion: nil); self?.sendReport()
        }
        let cancel = CPAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in self?.ic?.dismissTemplate(animated: true, completion: nil) }
        ic?.presentTemplate(CPAlertTemplate(titleVariants: ["Report police here?"], actions: [report, cancel]), animated: true, completion: nil)
    }

    private func sendReport() {
        guard let here = lastFix?.coordinate ?? ScoutLocation.shared.last?.coordinate else { showMessage("Waiting for your location"); return }
        var street = ""
        if let nav = navigator, let i = nav.last?.stepIndex, i > 0 { street = nav.route.steps[i - 1].name }
        ScoutCarPlayStore.shared.reportPolice(at: here, street: street) { [weak self] err in
            self?.showMessage(err == nil ? "Thanks, police reported" : (err?.localizedDescription ?? "Couldn't report"))
        }
    }

    // MARK: - panning

    func mapTemplateDidShowPanningInterface(_ mapTemplate: CPMapTemplate) {
        panning = true; mapVC.following = false; setBarButtons()
    }
    func mapTemplateDidDismissPanningInterface(_ mapTemplate: CPMapTemplate) {
        panning = false; setBarButtons()
    }
    func mapTemplate(_ mapTemplate: CPMapTemplate, panWith direction: CPMapTemplate.PanDirection) {
        var dx: CGFloat = 0, dy: CGFloat = 0
        if direction.contains(.left) { dx = -1 }
        if direction.contains(.right) { dx = 1 }
        if direction.contains(.up) { dy = -1 }
        if direction.contains(.down) { dy = 1 }
        mapVC.pan(dx: dx, dy: dy)
    }

    // MARK: - helpers

    /// A short banner on the map (CarPlay shows it over the map and hides it by itself).
    private func showMessage(_ text: String) {
        guard let t = mapTemplate else { return }
        if t.currentNavigationAlert != nil { t.dismissNavigationAlert(animated: false) { _ in } }
        let ok = CPAlertAction(title: "OK", style: .cancel) { _ in }
        t.present(navigationAlert: CPNavigationAlert(titleVariants: [text], subtitleVariants: [], image: nil, primaryAction: ok, secondaryAction: nil, duration: 5), animated: true)
    }

    private static func bearing(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        let la1 = a.latitude * .pi / 180, la2 = b.latitude * .pi / 180, dLo = (b.longitude - a.longitude) * .pi / 180
        let y = sin(dLo) * cos(la2), x = cos(la1) * sin(la2) - sin(la1) * cos(la2) * cos(dLo)
        return (atan2(y, x) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
    }
}
