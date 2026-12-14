// Scout CarPlay: turn arrows (built-in SF Symbols) and the lane picture under the turn card.

import UIKit
import CarPlay

enum ManeuverArt {
    static func symbolName(type: String, modifier: String) -> String {
        if type == "arrive" { return "mappin.circle.fill" }
        if type == "depart" { return "arrow.up" }
        if modifier == "uturn" { return "arrow.uturn.left" }
        if type == "roundabout" || type == "rotary" || type == "roundabout turn" { return "arrow.counterclockwise" }
        if type == "merge" { return "arrow.merge" }
        if type == "fork" { return modifier.contains("left") ? "arrow.up.left" : "arrow.up.right" }
        switch modifier {
        case "left", "sharp left": return "arrow.turn.up.left"
        case "right", "sharp right": return "arrow.turn.up.right"
        case "slight left": return "arrow.up.left"
        case "slight right": return "arrow.up.right"
        default: return "arrow.up"
        }
    }

    static func image(_ name: String, size: CGFloat, color: UIColor) -> UIImage {
        let cfg = UIImage.SymbolConfiguration(pointSize: size, weight: .bold)
        let img = UIImage(systemName: name, withConfiguration: cfg) ?? UIImage(systemName: "arrow.up", withConfiguration: cfg)!
        return img.withTintColor(color, renderingMode: .alwaysOriginal)
    }

    /// White arrow for the turn card (Scout keeps the card dark, see CarPlaySceneDelegate).
    static func symbol(for step: ScoutStep) -> UIImage {
        image(symbolName(type: step.type, modifier: step.modifier), size: 40, color: .white)
    }

    private static func laneSymbol(_ indication: String) -> String {
        switch indication {
        case "left", "sharp left": return "arrow.turn.up.left"
        case "right", "sharp right": return "arrow.turn.up.right"
        case "slight left": return "arrow.up.left"
        case "slight right": return "arrow.up.right"
        case "uturn": return "arrow.uturn.left"
        default: return "arrow.up"
        }
    }

    /// A row of lane arrows: lanes you can use are white, the rest gray. Nil when lanes don't help.
    static func lanes(_ lanes: [ScoutLane]) -> UIImage? {
        guard lanes.count >= 2, lanes.contains(where: { $0.valid }), lanes.contains(where: { !$0.valid }) else { return nil }
        let cell: CGFloat = 26, height: CGFloat = 30
        let size = CGSize(width: cell * CGFloat(lanes.count), height: height)
        let r = UIGraphicsImageRenderer(size: size)
        return r.image { _ in
            for (i, lane) in lanes.enumerated() {
                let img = image(laneSymbol(lane.indication), size: 18, color: lane.valid ? .white : UIColor(white: 1, alpha: 0.35))
                let x = CGFloat(i) * cell + (cell - img.size.width) / 2
                img.draw(at: CGPoint(x: x, y: (height - img.size.height) / 2))
                if i > 0 {
                    UIColor(white: 1, alpha: 0.25).setFill()
                    UIRectFill(CGRect(x: CGFloat(i) * cell, y: 4, width: 1, height: height - 8))
                }
            }
        }
    }
}
