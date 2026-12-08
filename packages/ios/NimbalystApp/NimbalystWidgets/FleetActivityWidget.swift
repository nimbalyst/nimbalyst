import ActivityKit
import SwiftUI
import WidgetKit

/// The ambient session fleet, on the lock screen and in the Dynamic Island.
///
/// Entirely server-driven: the desktop derives one `FleetSnapshot`, the sync
/// server starts this activity through a push-to-start token and updates it
/// through the token the activity hands back. Nothing here reads local state,
/// which is why the extension links no database.
///
/// Two behaviours are load-bearing and easy to break:
///
/// - **Every elapsed value is `Text(_:style:)`.** They tick on-device at zero
///   push cost. Rendering a pre-formatted duration from the payload would need a
///   push per second and would be throttled into uselessness within the hour.
/// - **`context.isStale` freezes them.** When the Mac sleeps the desktop stops
///   sending, the stale date passes, and the card dims and says so. A timer that
///   keeps counting past that point is a confident lie, which is worse than no
///   card at all.
struct FleetActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FleetActivityAttributes.self) { context in
            FleetLockScreenView(state: context.state, isStale: context.isStale)
                // Rows are their own `Link`s; this is the fallback for a tap
                // that lands on the card but not on a row. It goes to the
                // top-ranked session rather than to the app's last screen,
                // which is almost never what you were reaching for.
                .widgetURL(context.state.headline?.url)
                .activityBackgroundTint(Color.black.opacity(0.55))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 8) {
                        FleetAppMark()
                        Text("Nimbalyst")
                            .font(.system(size: 13))
                            .foregroundStyle(.white.opacity(0.6))
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    HStack(spacing: 9) {
                        if context.state.needsYou > 0 {
                            FleetIslandBadge(count: context.state.needsYou, color: FleetActivityPalette.approval)
                        }
                        if context.state.running > 0 {
                            FleetIslandBadge(count: context.state.running, color: FleetActivityPalette.running)
                        }
                        if context.state.failed > 0 {
                            FleetIslandBadge(count: context.state.failed, color: FleetActivityPalette.failed)
                        }
                        if context.state.unread > 0 && (context.state.needsYou == 0 || context.state.failed == 0) {
                            FleetIslandBadge(count: context.state.unread, color: FleetActivityPalette.completed)
                        }
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    // The same ranked rows as the lock screen, each its own deep
                    // link. Project names are dropped: the island is the tighter
                    // of the two presentations and the title has to win.
                    if context.state.rows.isEmpty {
                        FleetAllClearRow(state: context.state)
                    } else {
                        VStack(spacing: 1) {
                            ForEach(Array(context.state.rows.enumerated()), id: \.element.sessionId) { index, row in
                                FleetRowView(
                                    row: row,
                                    frozenElapsed: context.isStale
                                        ? (context.state.updatedAt - row.since) / 1000
                                        : nil,
                                    showsProject: false,
                                    isTop: index == 0
                                )
                            }
                        }
                        .opacity(context.isStale ? 0.62 : 1)
                    }
                }
            } compactLeading: {
                // Leading is the highest-priority state; trailing is secondary ambient work.
                if context.state.needsYou > 0 {
                    FleetIslandBadge(count: context.state.needsYou, color: FleetActivityPalette.approval)
                } else if context.state.failed > 0 {
                    FleetIslandBadge(count: context.state.failed, color: FleetActivityPalette.failed)
                } else if context.state.running > 0 {
                    FleetIslandBadge(count: context.state.running, color: FleetActivityPalette.running)
                } else if context.state.unread > 0 {
                    FleetIslandBadge(count: context.state.unread, color: FleetActivityPalette.completed)
                } else {
                    FleetIslandBadge(count: 0, color: FleetActivityPalette.running)
                }
            } compactTrailing: {
                if context.state.needsYou > 0 && context.state.running > 0 {
                    FleetIslandBadge(
                        count: context.state.running,
                        color: FleetActivityPalette.running,
                        showsDot: false
                    )
                } else if context.state.needsYou == 0 && context.state.failed == 0 && context.state.running > 0 && context.state.unread > 0 {
                    FleetIslandBadge(
                        count: context.state.unread,
                        color: FleetActivityPalette.completed,
                        showsDot: false
                    )
                }
            } minimal: {
                // One number, and it is always the most urgent one: another app
                // owns the island, so there is room for exactly one fact.
                FleetIslandBadge(
                    count: minimalCount(context.state),
                    color: minimalColor(context.state),
                    showsDot: false
                )
            }
            .widgetURL(context.state.headline?.url)
            .keylineTint(minimalColor(context.state))
        }
    }

    private func minimalCount(_ state: FleetActivityAttributes.ContentState) -> Int {
        if state.needsYou > 0 { return state.needsYou }
        if state.failed > 0 { return state.failed }
        if state.stalled > 0 { return state.stalled }
        if state.running > 0 { return state.running }
        return state.unread
    }

    private func minimalColor(_ state: FleetActivityAttributes.ContentState) -> Color {
        if state.needsYou > 0 { return FleetActivityPalette.approval }
        if state.failed > 0 { return FleetActivityPalette.failed }
        if state.stalled > 0 { return FleetActivityPalette.stalled }
        if state.running > 0 { return FleetActivityPalette.running }
        return FleetActivityPalette.completed
    }
}
