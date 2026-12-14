// The Lock Screen and Dynamic Island card for a flight Scout is tracking.
// Goes in the ScoutFlightWidget extension target (see app/README.md, "Lock Screen flight card").
import ActivityKit
import SwiftUI
import WidgetKit

@main
struct ScoutFlightWidgetBundle: WidgetBundle {
    var body: some Widget { ScoutFlightLiveActivity() }
}

private let ink = Color(red: 0.03, green: 0.06, blue: 0.12)
private let mint = Color(red: 0.20, green: 0.83, blue: 0.60)
private let sky = Color(red: 0.13, green: 0.83, blue: 0.93)

struct ScoutFlightLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ScoutFlightAttributes.self) { ctx in
            LockCard(a: ctx.attributes, s: ctx.state, stale: ctx.isStale)
                .activityBackgroundTint(ink)
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { ctx in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Text(ctx.attributes.from).font(.system(.headline, design: .monospaced)).foregroundStyle(.white)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(ctx.attributes.to).font(.system(.headline, design: .monospaced)).foregroundStyle(.white)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(ctx.state.phase).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(spacing: 6) {
                        RouteBar(progress: ctx.state.progress)
                        HStack {
                            Text(ctx.state.alt).font(.system(.subheadline, design: .rounded).weight(.semibold))
                            Spacer()
                            Text(ctx.state.togo).font(.subheadline)
                            Spacer()
                            if let eta = ctx.state.eta { Text(eta, style: .time).font(.subheadline.weight(.semibold)).foregroundStyle(mint) }
                        }.foregroundStyle(.white)
                    }
                }
            } compactLeading: {
                Image(systemName: "airplane").foregroundStyle(sky)
            } compactTrailing: {
                if let eta = ctx.state.eta { Text(eta, style: .time).font(.caption2.weight(.semibold)).foregroundStyle(mint) }
                else { Text(ctx.state.togo).font(.caption2) }
            } minimal: {
                Image(systemName: "airplane").foregroundStyle(sky)
            }
        }
    }
}

struct LockCard: View {
    let a: ScoutFlightAttributes
    let s: ScoutFlightAttributes.ContentState
    let stale: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(a.from).font(.system(.title3, design: .monospaced).weight(.bold))
                Spacer()
                Text(s.phase).font(.footnote.weight(.medium)).foregroundStyle(stale ? .secondary : sky).lineLimit(1)
                Spacer()
                Text(a.to).font(.system(.title3, design: .monospaced).weight(.bold))
            }
            RouteBar(progress: s.progress)
            HStack(alignment: .bottom) {
                Stat(label: "ALTITUDE", value: s.alt.isEmpty ? "–" : s.alt, sub: s.agl)
                Spacer()
                Stat(label: "SPEED", value: s.gs.isEmpty ? "–" : s.gs, sub: "")
                Spacer()
                Stat(label: "TO GO", value: s.togo.isEmpty ? "–" : s.togo, sub: "")
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text("LANDS").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    if let eta = s.eta {
                        Text(eta, style: .time).font(.system(.headline, design: .rounded).weight(.bold)).foregroundStyle(mint)
                        Text(timerInterval: Date()...max(Date(), eta), countsDown: true).font(.caption2).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
                    } else { Text("–").font(.headline) }
                }
            }
            if stale { Text("Open Scout to refresh").font(.caption2).foregroundStyle(.secondary) }
        }
        .foregroundStyle(.white)
        .padding(16)
    }
}

struct Stat: View {
    let label: String, value: String, sub: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            Text(value).font(.system(.headline, design: .rounded).weight(.bold)).lineLimit(1).minimumScaleFactor(0.7)
            if !sub.isEmpty { Text(sub).font(.caption2).foregroundStyle(sky).lineLimit(1) }
        }
    }
}

struct RouteBar: View {
    let progress: Double
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.15)).frame(height: 4)
                Capsule().fill(LinearGradient(colors: [sky, mint], startPoint: .leading, endPoint: .trailing))
                    .frame(width: max(4, g.size.width * progress), height: 4)
                Image(systemName: "airplane").font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    .offset(x: max(0, min(g.size.width - 14, g.size.width * progress - 7)))
            }.frame(maxHeight: .infinity)
        }.frame(height: 16)
    }
}
