import SwiftUI

/// The surface of the floating controls: system glass where the OS has it, a
/// material before that, and an opaque fill with Reduce Transparency.
struct FloatingGlass<S: InsettableShape>: ViewModifier {
    let shape: S
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        if reduceTransparency {
            content
                .background(NimbalystColors.backgroundTertiary, in: shape)
                .overlay { shape.strokeBorder(NimbalystColors.textFaint, lineWidth: 1).allowsHitTesting(false) }
        } else if #available(iOS 26.0, macOS 26.0, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            content
                .background(.regularMaterial, in: shape)
                .overlay { shape.strokeBorder(.white.opacity(0.15), lineWidth: 1).allowsHitTesting(false) }
                .shadow(color: .black.opacity(0.35), radius: 10, y: 4)
        }
    }
}

extension View {
    func floatingGlass<S: InsettableShape>(in shape: S) -> some View {
        modifier(FloatingGlass(shape: shape))
    }
}
