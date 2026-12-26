import SwiftUI

/// The numbers behind the drawer's swipes, apart from the recognizers so they
/// can be tested. Travel and velocity point toward the trailing side.
enum DrawerSwipe {
    static func panelWidth(in container: CGFloat) -> CGFloat {
        min(container * 0.84, 340)
    }

    /// How far out the drawer is while a finger moves it: 0 closed, 1 open.
    static func progress(isOpen: Bool, travel: CGFloat, panelWidth: CGFloat) -> CGFloat {
        guard panelWidth > 0 else { return isOpen ? 1 : 0 }
        return min(max((isOpen ? 1 : 0) + travel / panelWidth, 0), 1)
    }

    /// Whether the drawer is open after the finger lifts. It changes state on a
    /// long enough drag or a quick flick, and not when flicked back at the end.
    static func settlesOpen(wasOpen: Bool, travel: CGFloat, velocity: CGFloat) -> Bool {
        let direction: CGFloat = wasOpen ? -1 : 1
        let distance = travel * direction
        let speed = velocity * direction
        let changes = speed > -500 && (distance > 80 || (distance > 20 && speed > 500))
        return changes != wasOpen
    }
}

/// The swipe under the finger. Only the drawer observes it, so following the
/// finger does not re-render the lists underneath.
///
/// Navigation can end a swipe before the finger does. The recognizer keeps
/// reporting that swipe, and everything it reports until the next one is ignored.
@MainActor
final class ProjectDrawerDrag: ObservableObject {
    enum End {
        case released(travel: CGFloat, velocity: CGFloat)
        case cancelled
    }

    @Published private(set) var travel: CGFloat?
    private var isActive = false

    func begin() {
        isActive = true
    }

    func move(to travel: CGFloat) {
        guard isActive else { return }
        self.travel = travel
    }

    /// Whether the swipe that ended still counts.
    func finish() -> Bool {
        defer { invalidate() }
        return isActive
    }

    func invalidate() {
        isActive = false
        if travel != nil { travel = nil }
    }
}

/// The project list sliding over the current project in the compact layout.
struct ProjectDrawer<Content: View>: View {
    let isOpen: Bool
    @ObservedObject var drag: ProjectDrawerDrag
    let onClose: () -> Void
    let onDragEnd: (ProjectDrawerDrag.End) -> Void
    @ViewBuilder let content: () -> Content
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        GeometryReader { geometry in
            let width = DrawerSwipe.panelWidth(in: geometry.size.width)
            let progress = DrawerSwipe.progress(isOpen: isOpen, travel: drag.travel ?? 0, panelWidth: width)
            if isOpen || drag.travel != nil {
                ZStack(alignment: .leading) {
                    Color.black.opacity(0.6 * progress)
                        .ignoresSafeArea()
                        .contentShape(Rectangle())
                        .onTapGesture(perform: onClose)
                        .accessibilityHidden(true)
                        .transition(.opacity)
                    content()
                        .frame(width: width)
                        .frame(maxHeight: .infinity)
                        .background {
                            NimbalystColors.backgroundSecondary
                                .ignoresSafeArea()
                                .shadow(color: .black.opacity(0.6), radius: 24)
                        }
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("project-drawer")
                        .offset(x: (progress - 1) * width * (layoutDirection == .rightToLeft ? -1 : 1))
                        .transition(.move(edge: .leading))
                    // Only the part beside the panel is an element: a full-screen
                    // one would cover the rows for touch exploration.
                    if isOpen {
                        Color.clear
                            .allowsHitTesting(false)
                            .accessibilityElement()
                            .accessibilityLabel("Close projects")
                            .accessibilityAddTraits(.isButton)
                            .accessibilityAction(.default, onClose)
                            .accessibilityIdentifier("project-drawer-scrim")
                            .padding(.leading, width)
                    }
                }
                .accessibilityAddTraits(.isModal)
                .accessibilityAction(.escape, onClose)
                #if os(iOS)
                .gesture(DrawerCloseGesture(layoutDirection: layoutDirection, handlers: closeHandlers))
                #endif
            }
        }
    }

    #if os(iOS)
    private var closeHandlers: DrawerSwipeHandlers {
        DrawerSwipeHandlers(
            began: { drag.begin() },
            changed: { drag.move(to: min($0, 0)) },
            ended: onDragEnd
        )
    }
    #endif
}
