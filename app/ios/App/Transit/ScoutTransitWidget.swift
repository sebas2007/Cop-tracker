import ActivityKit
import WidgetKit
import SwiftUI

@main
struct ScoutTransitWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for:ScoutTransitAttributes.self) { context in
            HStack(spacing:12) {
                Image(systemName:"tram.fill").foregroundStyle(.cyan).font(.title)
                VStack(alignment:.leading,spacing:4) {
                    Text(context.isStale ? "Check current service" : context.state.action).font(.headline)
                    Text(context.state.service).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer()
                Text(context.state.time,style:.time).font(.headline.monospacedDigit())
            }.foregroundStyle(.white).padding().activityBackgroundTint(Color(red:0.07,green:0.1,blue:0.16))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Label("Scout",systemImage:"tram.fill").foregroundStyle(.cyan) }
                DynamicIslandExpandedRegion(.trailing) { Text(context.state.time,style:.time) }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack {
                        Text(context.isStale ? "Check current service" : context.state.action).font(.headline)
                        Text(context.state.service).font(.caption)
                    }
                }
            } compactLeading: {
                Image(systemName:"tram.fill").foregroundStyle(.cyan)
            } compactTrailing: {
                if !context.isStale && context.state.time > Date() {
                    Text(timerInterval:Date()...max(Date(),context.state.time),countsDown:true).monospacedDigit().frame(width:55)
                } else { Image(systemName:"clock") }
            } minimal: { Image(systemName:"tram.fill") }
        }
    }
}
