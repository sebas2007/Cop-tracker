import Foundation
import ActivityKit

@available(iOS 16.2, *)
struct ScoutTransitAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let action: String
        let service: String
        let time: Date
    }
    let journey: String
}
