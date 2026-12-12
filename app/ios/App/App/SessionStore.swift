import Foundation
import UIKit
import Security

/// The Supabase login the app shares with the web page.
///
/// Supabase refresh tokens can be used only once. If the page and the app both renewed the same login,
/// Supabase would log you out and the page would make a new anonymous account (new name, groups lost).
/// So the app is the only one that ever renews it: liheat-bridge.js hands the page's renew requests to
/// `refreshForPage`, and the page saves whatever comes back as usual.
///
/// Nothing secret is built into the app. The project address and its public (publishable) key are read
/// from the page's own requests at run time, and the login lives in this phone's Keychain only.
final class SessionStore {
    static let shared = SessionStore()

    struct Session: Codable {
        var tok: String     // access token
        var ref: String     // refresh token
        var exp: Double     // when the access token runs out, ms since 1970 (same as the page)
        var uid: String?
    }

    private(set) var session: Session?
    private var waiters: [(Int, String) -> Void] = []
    private var refreshing = false
    private let keychainService = "liheat.supabase"
    private let keychainAccount = "session"
    private let defaults = UserDefaults.standard

    private init() { session = loadFromKeychain() }

    // MARK: project address + public key (read from the page's own requests)

    var baseURL: String? { defaults.string(forKey: "liheat.sbURL") }
    var apiKey: String? { defaults.string(forKey: "liheat.sbKey") }

    func configure(url: String?, key: String?) {
        if let url = url, url.hasPrefix("https://"), url.hasSuffix(".supabase.co") { defaults.set(url, forKey: "liheat.sbURL") }
        if let key = key, !key.isEmpty { defaults.set(key, forKey: "liheat.sbKey") }
    }

    private var nowMs: Double { Date().timeIntervalSince1970 * 1000 }

    // MARK: the page saved a login

    /// Called whenever the page saves `liheat.sb.sess`. Taken if the app has none, if it's another account
    /// (the page made a new one), or if it's newer than the app's copy.
    func pageSaved(_ s: Session) {
        guard !s.tok.isEmpty, !s.ref.isEmpty else { return }
        if let cur = session {
            if cur.ref == s.ref { return }
            let otherAccount = s.uid != nil && cur.uid != nil && s.uid != cur.uid
            guard otherAccount || s.exp > cur.exp else { return }   // an older copy: keep the app's newer one
        }
        save(s)
    }

    // MARK: renewing

    /// The page wants to renew its login with `ref`. Answers with an HTTP status and a JSON body shaped like
    /// Supabase's own answer, so the page's code needs no changes.
    func refreshForPage(ref: String, completion: @escaping (Int, String) -> Void) {
        if let cur = session, cur.ref != ref, cur.exp > nowMs + 60_000 {
            completion(200, body(for: cur))       // the app already renewed it (maybe in the background): hand that one over
            return
        }
        // the app's own copy is the newest one we know of; if it has none, use the page's
        let useRef = session?.ref ?? ref
        refresh(using: useRef, completion: completion)
    }

    /// A valid access token for the app's own requests, renewing first if it's about to run out.
    func withToken(_ done: @escaping (String?) -> Void) {
        guard let cur = session else { done(nil); return }
        if cur.exp > nowMs + 60_000 { done(cur.tok); return }
        refresh(using: cur.ref) { [weak self] status, _ in done(status == 200 ? self?.session?.tok : nil) }
    }

    /// Renew now, even if the token looks fine (the server said 401).
    func forceRefresh(_ done: @escaping (String?) -> Void) {
        guard let cur = session else { done(nil); return }
        refresh(using: cur.ref) { [weak self] status, _ in done(status == 200 ? self?.session?.tok : nil) }
    }

    /// One renew at a time: everyone who asks while one is running gets its answer.
    private func refresh(using ref: String, completion: @escaping (Int, String) -> Void) {
        waiters.append(completion)
        if refreshing { return }
        guard let base = baseURL, let key = apiKey, let url = URL(string: base + "/auth/v1/token?grant_type=refresh_token") else {
            finish(503, "{\"error\":\"not set up yet\"}")
            return
        }
        refreshing = true
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue(key, forHTTPHeaderField: "apikey")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["refresh_token": ref])
        let bg = BackgroundTask.begin("liheat.refresh")
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            DispatchQueue.main.async {
                defer { BackgroundTask.end(bg) }
                let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
                if status == 200, let data = data,
                   let j = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                   let tok = j["access_token"] as? String, let newRef = j["refresh_token"] as? String {
                    let secs = (j["expires_in"] as? Double) ?? 3600
                    let uid = ((j["user"] as? [String: Any])?["id"] as? String) ?? self.session?.uid
                    self.save(Session(tok: tok, ref: newRef, exp: self.nowMs + secs * 1000, uid: uid))
                    self.finish(200, text)
                } else if status == 400 || status == 401 || status == 403 {
                    if self.session?.ref == ref { self.clear() }   // this login no longer works
                    self.finish(status, text)
                } else {
                    self.finish(503, "{\"error\":\"no signal\"}")   // offline / server busy: the page waits and tries again
                }
            }
        }.resume()
    }

    private func finish(_ status: Int, _ body: String) {
        refreshing = false
        let w = waiters
        waiters = []
        w.forEach { $0(status, body) }
    }

    private func body(for s: Session) -> String {
        let obj: [String: Any] = [
            "access_token": s.tok, "refresh_token": s.ref, "token_type": "bearer",
            "expires_in": max(60, Int((s.exp - nowMs) / 1000)),
            "user": ["id": s.uid ?? ""],
        ]
        guard let d = try? JSONSerialization.data(withJSONObject: obj), let t = String(data: d, encoding: .utf8) else { return "{}" }
        return t
    }

    // MARK: Keychain (readable while the phone is locked, after the first unlock, so background drives work)

    private func save(_ s: Session) {
        session = s
        guard let data = try? JSONEncoder().encode(s) else { return }
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: keychainService,
                                kSecAttrAccount as String: keychainAccount]
        let attrs: [String: Any] = [kSecValueData as String: data,
                                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        if SecItemUpdate(q as CFDictionary, attrs as CFDictionary) == errSecItemNotFound {
            var add = q
            attrs.forEach { add[$0.key] = $0.value }
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    private func clear() {
        session = nil
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: keychainService,
                                kSecAttrAccount as String: keychainAccount]
        SecItemDelete(q as CFDictionary)
    }

    private func loadFromKeychain() -> Session? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: keychainService,
                                kSecAttrAccount as String: keychainAccount,
                                kSecReturnData as String: true,
                                kSecMatchLimit as String: kSecMatchLimitOne]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(Session.self, from: data)
    }
}
