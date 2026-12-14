// Scout CarPlay: spoken directions and alerts on the car's speakers.
// Stays quiet when the iPhone page is open and already speaking its own directions, so you never hear both.

import Foundation
import AVFoundation

final class ScoutVoice: NSObject, AVSpeechSynthesizerDelegate {
    static let shared = ScoutVoice()

    var muted = false
    private let synth = AVSpeechSynthesizer()

    private override init() {
        super.init()
        synth.delegate = self
    }

    /// `kind` lets the caller respect the user's settings: directions use navVoice, alerts use voice.
    enum Kind { case directions, alert }

    func say(_ text: String, kind: Kind = .directions) {
        let store = ScoutCarPlayStore.shared
        guard !muted, !text.isEmpty else { return }
        if store.phoneIsSpeaking { return }
        switch kind {
        case .directions: if !store.settings.navVoice { return }
        case .alert: if !store.settings.navVoice && !store.settings.voice { return }
        }
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .voicePrompt, options: [.duckOthers, .interruptSpokenAudioAndMixWithOthers])
        try? session.setActive(true)
        let u = AVSpeechUtterance(string: text)
        u.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier.replacingOccurrences(of: "_", with: "-"))
            ?? AVSpeechSynthesisVoice(language: "en-US")
        u.rate = AVSpeechUtteranceDefaultSpeechRate
        if synth.isSpeaking, kind == .directions { synth.stopSpeaking(at: .word) }
        synth.speak(u)
    }

    func stop() { synth.stopSpeaking(at: .immediate) }

    func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) {
        guard !s.isSpeaking else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
