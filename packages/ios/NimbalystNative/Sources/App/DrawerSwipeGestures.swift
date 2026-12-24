#if os(iOS)
import SwiftUI
import UIKit

/// Travel and velocity point toward the trailing side in either layout direction.
struct DrawerSwipeHandlers {
    let began: () -> Void
    let changed: (_ travel: CGFloat) -> Void
    let ended: (ProjectDrawerDrag.End) -> Void

    @MainActor
    func handle(_ recognizer: UIPanGestureRecognizer, layoutDirection: LayoutDirection) {
        guard let view = recognizer.view else { return }
        let sign: CGFloat = layoutDirection == .rightToLeft ? -1 : 1
        // The window does not move with the panel the gesture is attached to.
        let travel = recognizer.translation(in: view.window).x * sign
        switch recognizer.state {
        case .began:
            began()
            changed(travel)
        case .changed: changed(travel)
        case .ended: ended(.released(travel: travel, velocity: recognizer.velocity(in: view.window).x * sign))
        case .cancelled, .failed: ended(.cancelled)
        default: break
        }
    }
}

/// A leading-edge swipe on a project's first screen, where the navigation
/// controller's own back swipe has nothing to pop.
struct DrawerEdgeGesture: UIGestureRecognizerRepresentable {
    var layoutDirection: LayoutDirection
    let handlers: DrawerSwipeHandlers

    private var edge: UIRectEdge { layoutDirection == .rightToLeft ? .right : .left }

    func makeUIGestureRecognizer(context: Context) -> UIScreenEdgePanGestureRecognizer {
        let recognizer = UIScreenEdgePanGestureRecognizer()
        recognizer.edges = edge
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: UIScreenEdgePanGestureRecognizer, context: Context) {
        recognizer.edges = edge
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIScreenEdgePanGestureRecognizer, context: Context) {
        handlers.handle(recognizer, layoutDirection: layoutDirection)
    }
}

/// A swipe back toward the leading edge anywhere on the open drawer or the
/// dimmed area. It claims only sideways movement, so the list still scrolls,
/// and once it starts the row under the finger is not tapped.
struct DrawerCloseGesture: UIGestureRecognizerRepresentable {
    var layoutDirection: LayoutDirection
    let handlers: DrawerSwipeHandlers

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var layoutDirection: LayoutDirection = .leftToRight

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return true }
            let velocity = pan.velocity(in: pan.view)
            let leading = layoutDirection == .rightToLeft ? velocity.x : -velocity.x
            return leading > abs(velocity.y)
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let recognizer = UIPanGestureRecognizer()
        recognizer.maximumNumberOfTouches = 1
        recognizer.delegate = context.coordinator
        context.coordinator.layoutDirection = layoutDirection
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.layoutDirection = layoutDirection
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        handlers.handle(recognizer, layoutDirection: layoutDirection)
    }
}
#endif
