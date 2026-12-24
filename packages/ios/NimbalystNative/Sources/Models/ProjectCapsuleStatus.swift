import Foundation

enum CapsuleConnection: Equatable {
    case connected, desktopOffline, phoneOffline
}

/// What the project capsule shows.
struct ProjectCapsuleStatus: Equatable {
    var connection: CapsuleConnection
    /// Amber dot: a project other than the open one has a session waiting on the user.
    var otherProjectWaiting: Bool
    var accessibilityLabel: String

    static func derive(
        projectName: String, currentProjectId: String?,
        activity: [String: ProjectActivity],
        phoneConnected: Bool, desktopConnected: Bool
    ) -> ProjectCapsuleStatus {
        // Without its own connection the phone cannot know whether the computer is there,
        // and the roster may still hold the last answer.
        let connection: CapsuleConnection = !phoneConnected ? .phoneOffline
            : desktopConnected ? .connected : .desktopOffline
        let otherProjectWaiting = activity.contains { $0.key != currentProjectId && $0.value.waiting > 0 }

        let state = switch connection {
        case .connected: "Computer connected"
        case .desktopOffline: "Computer offline"
        case .phoneOffline: "Phone not connected"
        }
        var label = [projectName, state].filter { !$0.isEmpty }
        if otherProjectWaiting { label.append("Another project is waiting for you") }
        return ProjectCapsuleStatus(connection: connection, otherProjectWaiting: otherProjectWaiting,
                                    accessibilityLabel: label.joined(separator: ", "))
    }
}
