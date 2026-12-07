import Foundation

/// Text the fleet card renders, kept out of the views so it can be tested.
///
/// This file has **target membership in both** the app (through
/// `NimbalystNative`) and the `NimbalystWidgets` extension — the same pattern
/// Apple's own samples use for `ActivityAttributes`. The widget deliberately
/// does not link `NimbalystNative`: the package pulls in GRDB and PostHog, and a
/// widget extension runs under a memory limit that has no business paying for a
/// database engine it will never open.
public enum FleetActivityFormatting {
    /// `14:32`, or `1:04:07` once it has been going for an hour.
    ///
    /// Only ever rendered when the card is stale — a live card uses
    /// `Text(_:style:.timer)`, which ticks on-device for free and never spends a
    /// push. This is the frozen form, for when the desktop has stopped talking
    /// and a still-counting timer would be a lie told once a second.
    public static func elapsedLabel(seconds: Int) -> String {
        let clamped = max(0, seconds)
        let hours = clamped / 3600
        let minutes = (clamped % 3600) / 60
        let secs = clamped % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, secs)
        }
        return String(format: "%d:%02d", minutes, secs)
    }

    /// How long ago, in words, for the stale badge.
    public static func agoLabel(seconds: Int) -> String {
        let clamped = max(0, seconds)
        if clamped < 60 { return "just now" }
        let minutes = clamped / 60
        if minutes < 60 { return "\(minutes)m ago" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h ago" }
        return "\(hours / 24)d ago"
    }

    public enum HeaderTone: Equatable, Sendable {
        case urgent
        case failed
        case stalled
        case running
        case finished
    }

    public struct HeaderStat: Equatable, Sendable {
        public let text: String
        public let tone: HeaderTone

        public init(text: String, tone: HeaderTone) {
            self.text = text
            self.tone = tone
        }
    }

    /// Compact header stats: the highest-priority fleet count plus at most one
    /// secondary count (e.g. `1 needs you · 2 running`, `1 running · 1 done`).
    public static func headerStats(
        needsYou: Int,
        failed: Int,
        stalled: Int,
        running: Int,
        unread: Int
    ) -> [HeaderStat] {
        let primary: HeaderStat
        if needsYou > 0 {
            primary = HeaderStat(text: "\(needsYou) need\(needsYou == 1 ? "s" : "") you", tone: .urgent)
        } else if failed > 0 {
            primary = HeaderStat(text: "\(failed) failed", tone: .failed)
        } else if stalled > 0 {
            primary = HeaderStat(text: "\(stalled) gone quiet", tone: .stalled)
        } else if running > 0 {
            primary = HeaderStat(text: "\(running) running", tone: .running)
        } else if unread > 0 {
            primary = HeaderStat(text: "\(unread) finished", tone: .finished)
        } else {
            return [HeaderStat(text: "All clear", tone: .finished)]
        }

        var stats = [primary]
        switch primary.tone {
        case .urgent, .failed, .stalled:
            if running > 0 {
                stats.append(HeaderStat(text: "\(running) running", tone: .running))
            }
        case .running:
            if unread > 0 {
                stats.append(HeaderStat(text: "\(unread) done", tone: .finished))
            }
        case .finished:
            break
        }
        return stats
    }

    /// The primary phrase in the card header.
    public static func headline(
        needsYou: Int,
        failed: Int,
        stalled: Int,
        running: Int,
        unread: Int
    ) -> String {
        headerStats(
            needsYou: needsYou,
            failed: failed,
            stalled: stalled,
            running: running,
            unread: unread
        ).first?.text ?? "All clear"
    }

    /// What the card says in the row area when nothing is waiting.
    ///
    /// The mockup's "all clear" state: the final update before the activity
    /// ends. It is a sentence, not an empty list, because this is the one moment
    /// the card is worth a glance precisely for saying nothing is wrong.
    public static func allClearSubtitle(running: Int, unread: Int) -> String {
        var parts: [String] = []
        if running > 0 { parts.append("\(running) still running") }
        if unread > 0 { parts.append("\(unread) finished while you were away") }
        return parts.isEmpty ? "Nothing running" : parts.joined(separator: " · ")
    }
}
