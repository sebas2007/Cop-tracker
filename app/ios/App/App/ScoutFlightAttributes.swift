// What the Lock Screen flight card shows. This file belongs to BOTH targets: App and ScoutFlightWidget
// (in Xcode: select the file, File inspector, Target Membership, tick both).
import Foundation
#if canImport(ActivityKit)
import ActivityKit

@available(iOS 16.1, *)
public struct ScoutFlightAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        public var phase: String        // "Cruising", "On final, runway 31R"
        public var alt: String          // "36,000 ft" or "FL360"
        public var agl: String          // "1,200 ft AGL" (low only)
        public var gs: String           // "452 kt"
        public var togo: String         // "318 nm"
        public var eta: Date?           // landing time
        public var progress: Double     // 0...1 along the route
    }
    public var from: String             // "KIND"
    public var to: String               // "KJFK"
}
#endif
