import SwiftUI

/// The open project's name, as the button for the project list. Its icon says
/// whether the phone can reach the computer.
struct ProjectCapsule: View {
    let name: String
    let status: ProjectCapsuleStatus
    let maxWidth: CGFloat
    /// A sidebar column has less room for the name, so the dot sits on the icon there.
    let isInSidebar: Bool
    let action: () -> Void

    /// What a list column leaves for the name beside its toolbar controls. Asking
    /// for more sends the controls, or the capsule itself, to the overflow menu.
    static func maxWidth(column: CGFloat, controls: Int, hasSidebarToggle: Bool) -> CGFloat {
        let margins: CGFloat = 54
        let toggle: CGFloat = hasSidebarToggle ? 52 : 0
        return max(72, column - margins - toggle - CGFloat(controls) * 48)
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: status.connection.symbol)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(status.connection.tint)
                    .overlay(alignment: .topTrailing) {
                        if isInSidebar && status.otherProjectWaiting { AttentionDot().offset(x: 4, y: -4) }
                    }
                Text(name)
                    .font(.headline)
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if !isInSidebar && status.otherProjectWaiting { AttentionDot() }
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.secondary)
            }
            // The bar's height is fixed, so larger text stops growing here and
            // the large content viewer takes over.
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .frame(minHeight: 36)
            .modifier(CapsuleSurface())
            .modifier(IdealWidth(max: maxWidth))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(status.accessibilityLabel)
        .accessibilityHint("Shows your projects")
        .accessibilityIdentifier("Choose Project")
        .accessibilityShowsLargeContentViewer { Label(name, systemImage: status.connection.symbol) }
    }
}

/// A toolbar proposes a leading item far less width than it has, which would
/// truncate the name to nothing. Take what the content wants, up to a limit.
private struct IdealWidth: ViewModifier {
    let max: CGFloat
    func body(content: Content) -> some View { CappedLayout(maxWidth: max) { content } }

    private struct CappedLayout: Layout {
        let maxWidth: CGFloat

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            guard let content = subviews.first else { return .zero }
            let ideal = content.sizeThatFits(.unspecified)
            return CGSize(width: min(ideal.width, maxWidth), height: ideal.height)
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
        }
    }
}

/// Toolbars draw their own glass from iOS 26 on; before that the capsule needs a surface.
private struct CapsuleSurface: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, macOS 26.0, *) {
            content
        } else {
            content.padding(.horizontal, 12).floatingGlass(in: Capsule())
        }
    }
}

private extension CapsuleConnection {
    var symbol: String {
        switch self {
        case .connected: return "folder.fill"
        case .desktopOffline: return "desktopcomputer.trianglebadge.exclamationmark"
        case .phoneOffline: return "wifi.slash"
        }
    }

    var tint: Color {
        switch self {
        case .connected: return NimbalystColors.primary
        case .desktopOffline: return .orange
        case .phoneOffline: return NimbalystColors.textMuted
        }
    }
}
