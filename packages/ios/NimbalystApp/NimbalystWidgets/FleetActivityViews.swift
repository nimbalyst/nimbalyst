import SwiftUI
import WidgetKit

// MARK: - Shared pieces

/// The state dot. Does work the name cannot: a session title does not tell you
/// whether responding costs three seconds or ten minutes, and this does, at zero
/// width. Same palette as the macOS menu bar strip.
struct FleetStateDot: View {
    let state: FleetActivityRow.State
    var size: CGFloat = 6

    var body: some View {
        Circle()
            .fill(state.color)
            .frame(width: size, height: size)
    }
}

/// One session on the card.
///
/// A `Link`, so a tap goes straight to that session rather than to the app's
/// last screen. Rows are the whole reason the card has more value than a badge.
struct FleetRowView: View {
    let row: FleetActivityRow
    /// Frozen elapsed seconds. Non-nil only when the card is stale, where a
    /// ticking timer would be a lie told once a second.
    let frozenElapsed: Int?
    var showsProject: Bool = true
    var isTop: Bool = false

    var body: some View {
        if let url = row.url {
            Link(destination: url) { content }
        } else {
            content
        }
    }

    private var content: some View {
        HStack(spacing: 10) {
            FleetStateDot(state: row.state)
            VStack(alignment: .leading, spacing: 2) {
                // Middle truncation: sibling sessions share a prefix
                // ("Effort 3: mobile onboarding - ...") and differ at the end,
                // so the end is the part worth keeping.
                Text(row.title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .truncationMode(.middle)
                HStack(spacing: 5) {
                    Text(row.reason)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(row.state.color)
                    if showsProject && !row.project.isEmpty {
                        Text("·").foregroundStyle(.white.opacity(0.28))
                        Text(row.project)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.white.opacity(0.38))
                            .lineLimit(1)
                    }
                }
            }
            // The title takes every point the timer and chevron do not need.
            // A `Spacer` here split the leftover width with the title and cut
            // it off with empty space still showing beside it.
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)
            timer
            Image(systemName: "chevron.right")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(.white.opacity(0.32))
        }
        .padding(.vertical, 5)
        .padding(.horizontal, isTop ? 8 : 2)
        .background(
            RoundedRectangle(cornerRadius: 10).fill(rowBackground)
        )
    }

    private var rowBackground: Color {
        guard isTop else { return .clear }
        return row.state.isUrgent ? row.state.color.opacity(0.09) : Color.white.opacity(0.05)
    }

    @ViewBuilder
    private var timer: some View {
        if let frozen = frozenElapsed {
            Text(FleetActivityFormatting.elapsedLabel(seconds: frozen))
                .font(.system(size: 13, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(.white.opacity(0.5))
                .fixedSize()
        } else if row.state.usesRelativeTime {
            // Failures and completions read as "when", not a duration anyone is
            // waiting out. The clock time, not a relative label: `.relative`
            // renders "9 min, 20 sec" and the one-field form "42 seconds ago",
            // both wide enough to cut the title to a dozen characters. A clock
            // time stays short and stays true without another push.
            Text(row.sinceDate, style: .time)
                .font(.system(size: 12))
                .monospacedDigit()
                .foregroundStyle(.white.opacity(0.55))
                .lineLimit(1)
                .fixedSize()
        } else {
            // On-device and free: this is the only element allowed to change
            // without a push, which is exactly why the card can afford it.
            Text(row.sinceDate, style: .timer)
                .font(.system(size: 13, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(.white.opacity(0.85))
                .lineLimit(1)
                .frame(width: 58, alignment: .trailing)
        }
    }
}

/// The "nothing is waiting on you" row.
struct FleetAllClearRow: View {
    let state: FleetActivityAttributes.ContentState

    var body: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(Color(hex: 0x4ADE80))
                .frame(width: 6, height: 6)
            VStack(alignment: .leading, spacing: 2) {
                Text("Nothing waiting on you")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                Text(FleetActivityFormatting.allClearSubtitle(
                    running: state.running,
                    unread: state.unread
                ))
                .font(.system(size: 11.5))
                .foregroundStyle(.white.opacity(0.45))
                .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 7)
        .padding(.horizontal, 2)
    }
}

// MARK: - Lock screen

/// The lock screen / banner presentation.
///
/// At most `lockScreenRowLimit` rows and no rotation. The system clips this
/// presentation at 160pt, so everything else (running counts, overflow)
/// collapses into the footer.
struct FleetLockScreenView: View {
    let state: FleetActivityAttributes.ContentState
    let isStale: Bool

    private var frozenElapsed: ((FleetActivityRow) -> Int?) {
        guard isStale else { return { _ in nil } }
        return { row in (state.updatedAt - row.since) / 1000 }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if state.rows.isEmpty {
                FleetAllClearRow(state: state)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(state.lockScreenRows.enumerated()), id: \.element.sessionId) { index, row in
                        if index > 0 {
                            Divider().overlay(Color.white.opacity(0.07))
                        }
                        FleetRowView(
                            row: row,
                            frozenElapsed: frozenElapsed(row),
                            isTop: index == 0
                        )
                    }
                }
            }
            footer
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .opacity(isStale ? 0.62 : 1)
    }

    private var header: some View {
        HStack(spacing: 7) {
            FleetAppMark()
            Text("NIMBALYST")
                .font(.system(size: 12, weight: .semibold))
                .kerning(0.3)
                .foregroundStyle(.white.opacity(0.55))
            Spacer(minLength: 6)
            if isStale {
                Text("Updated \(FleetActivityFormatting.agoLabel(seconds: staleSeconds))")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.45))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(RoundedRectangle(cornerRadius: 6).fill(.white.opacity(0.08)))
            } else {
                let stats = FleetActivityFormatting.headerStats(
                    needsYou: state.needsYou,
                    failed: state.failed,
                    stalled: state.stalled,
                    running: state.running,
                    unread: state.unread
                )
                HStack(spacing: 5) {
                    ForEach(Array(stats.enumerated()), id: \.offset) { index, stat in
                        if index > 0 {
                            Text("·")
                                .font(.system(size: 12))
                                .foregroundStyle(.white.opacity(0.24))
                        }
                        HStack(spacing: 4.5) {
                            if index == 0 {
                                Circle().fill(toneColor(stat.tone)).frame(width: 6, height: 6)
                            }
                            Text(stat.text)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(toneColor(stat.tone))
                                .lineLimit(1)
                        }
                    }
                }
            }
        }
        .padding(.bottom, 7)
    }

    @ViewBuilder
    private var footer: some View {
        let summary = state.footerSummary(shown: state.lockScreenRows)
        if !summary.isEmpty {
            HStack(spacing: 6) {
                Circle().fill(footerDotColor).frame(width: 6, height: 6)
                Text(summary)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.white.opacity(0.42))
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.top, 7)
            .overlay(alignment: .top) {
                Rectangle().fill(.white.opacity(0.07)).frame(height: 0.5)
            }
        } else if isStale {
            HStack(spacing: 6) {
                Circle().fill(Color(hex: 0x808080)).frame(width: 6, height: 6)
                Text("Your Mac is asleep — counts may be out of date")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.white.opacity(0.42))
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.top, 8)
        }
    }

    /// Seconds since the desktop last spoke, for the stale badge. Computed
    /// against the stale date rather than `Date()` so the string is stable for
    /// the life of a render pass.
    private var staleSeconds: Int {
        max(0, Int(Date().timeIntervalSince(state.updatedAtDate)))
    }

    private var footerDotColor: Color {
        let shown = state.lockScreenRows
        let shownWaiting = shown.filter { $0.state == .approval || $0.state == .decision }.count
        let shownFailed = shown.filter { $0.state == .failed }.count
        let shownStalled = shown.filter { $0.state == .stalled }.count
        let shownRunning = shown.filter { $0.state == .running }.count
        if state.needsYou > shownWaiting { return FleetActivityPalette.approval }
        if state.failed > shownFailed { return FleetActivityPalette.failed }
        if state.stalled > shownStalled { return FleetActivityPalette.stalled }
        if state.running > shownRunning { return FleetActivityPalette.running }
        return FleetActivityPalette.completed
    }

    private func toneColor(_ tone: FleetActivityFormatting.HeaderTone) -> Color {
        switch tone {
        case .urgent: return FleetActivityPalette.approval
        case .failed: return FleetActivityPalette.failed
        case .stalled: return FleetActivityPalette.stalled
        case .running: return FleetActivityPalette.running
        case .finished: return FleetActivityPalette.completed
        }
    }
}

/// The little app mark in the card header.
struct FleetAppMark: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 5)
            .fill(LinearGradient(
                colors: [Color(hex: 0x60A5FA), Color(hex: 0x3B82F6)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            ))
            .frame(width: 17, height: 17)
            .overlay(
                Text("N")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(Color(hex: 0x0B1220))
            )
    }
}

// MARK: - Dynamic Island

/// The count badge used in the compact and minimal presentations.
struct FleetIslandBadge: View {
    let count: Int
    let color: Color
    var showsDot: Bool = true

    var body: some View {
        HStack(spacing: 4) {
            if showsDot {
                Circle().fill(color).frame(width: 6, height: 6)
            }
            Text("\(count)")
                .font(.system(size: 13, weight: .bold))
                .monospacedDigit()
                .foregroundStyle(color)
        }
    }
}
