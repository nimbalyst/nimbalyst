import SwiftUI
#if canImport(UIKit)
import UIKit
import UniformTypeIdentifiers

/// The composer's text field. A `UITextView` because SwiftUI's `TextField`
/// offers Paste for a copied image and then ignores it.
struct ComposeTextInput: UIViewRepresentable {
    static let minHeight: CGFloat = 36
    static let maxLines: CGFloat = 6

    @Binding var text: String
    /// Reports editing; writing false ends it. Writing true does nothing: a
    /// rotation can keep two copies of this field alive for a moment, and both
    /// answering the same `true` would take focus from each other forever.
    @Binding var isFocused: Bool
    /// Changing it moves the keyboard here.
    let focusRequest: Int
    /// Read so that a new text size updates the field.
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// The pasted images, and how many more could not be read.
    let onPasteImages: ([UIImage], Int) -> Void
    /// Text too long to belong in the prompt.
    let onPasteLargeText: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> ImagePastingTextView {
        let view = ImagePastingTextView()
        view.delegate = context.coordinator
        view.accessibilityIdentifier = "session-compose-input"
        view.accessibilityLabel = "Message"
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(NimbalystColors.text)
        view.tintColor = UIColor(NimbalystColors.primary)
        view.backgroundColor = .clear
        view.alwaysBounceVertical = false
        view.textContainer.lineFragmentPadding = 0
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.onPasteImages = { context.coordinator.parent.onPasteImages($0, $1) }
        view.onPasteLargeText = { context.coordinator.parent.onPasteLargeText($0) }
        view.text = text
        updateInsets(of: view)
        return view
    }

    func updateUIView(_ view: ImagePastingTextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        updateInsets(of: view)
        // Typing writes the binding synchronously, so a difference here is
        // always an outside write: a send, a picked command, a synced draft.
        if view.text != text {
            view.text = text
        }
        // Both calls reach the delegate, which writes state, so neither can run
        // inside this update.
        if coordinator.focusRequest != focusRequest {
            coordinator.focusRequest = focusRequest
            DispatchQueue.main.async { view.becomeFirstResponder() }
        } else if coordinator.wasFocused, !isFocused, view.isFirstResponder {
            DispatchQueue.main.async { view.resignFirstResponder() }
        }
        coordinator.wasFocused = isFocused
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: ImagePastingTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0, width.isFinite else { return nil }
        // Only measure: SwiftUI asks for several widths per pass, and changing
        // the view here would schedule another pass every time.
        let fitting = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let maxHeight = Self.lineHeight(of: view) * Self.maxLines + view.textContainerInset.top * 2
        return CGSize(width: width, height: max(Self.minHeight, min(fitting, maxHeight)))
    }

    private static func lineHeight(of view: UITextView) -> CGFloat { view.font?.lineHeight ?? 20 }

    /// Centers a single line in the minimum height, at any text size.
    private func updateInsets(of view: UITextView) {
        let inset = max(6, (Self.minHeight - Self.lineHeight(of: view)) / 2)
        guard view.textContainerInset.top != inset else { return }
        view.textContainerInset = UIEdgeInsets(top: inset, left: 0, bottom: inset, right: 0)
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposeTextInput
        var wasFocused = false
        var focusRequest: Int

        init(_ parent: ComposeTextInput) {
            self.parent = parent
            focusRequest = parent.focusRequest
        }

        func textViewDidChange(_ textView: UITextView) {
            parent.text = textView.text
        }

        func textViewDidBeginEditing(_ textView: UITextView) { report(true) }
        func textViewDidEndEditing(_ textView: UITextView) { report(false) }

        private func report(_ focused: Bool) {
            if parent.isFocused != focused { parent.isFocused = focused }
        }
    }
}

final class ImagePastingTextView: UITextView {
    var onPasteImages: (([UIImage], Int) -> Void)?
    var onPasteLargeText: ((String) -> Void)?

    override func layoutSubviews() {
        super.layoutSubviews()
        // A new line scrolls the text up before the field has grown to hold it.
        if contentSize.height <= bounds.height + 1, contentOffset.y != 0 { contentOffset.y = 0 }
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        // `hasImages` does not read the content, so it never prompts.
        if action == #selector(paste(_:)), UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        let pasteboard = UIPasteboard.general
        let string = pasteboard.hasStrings ? pasteboard.string : nil
        guard pasteboard.hasImages, PastePolicy.prefersImages(over: string) else {
            if let string, let onPasteLargeText, PastedText.shouldAttach(string) {
                onPasteLargeText(string)
            } else {
                super.paste(sender)
            }
            return
        }
        // Not `pasteboard.images`: it can be empty while `hasImages` is true.
        let providers = pasteboard.itemProviders.filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
        Task {
            let images = await ImageCompressor.load(providers)
            onPasteImages?(images, providers.count - images.count)
        }
    }
}
#endif

enum PastePolicy {
    /// Whether a clipboard holding images should attach them. Copying a picture
    /// in a browser also copies its address; copying a passage or table cells
    /// can also copy a rendering of it, and there the words are what was meant.
    static func prefersImages(over text: String?) -> Bool {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return true }
        guard !text.contains(where: \.isWhitespace), let scheme = URL(string: text)?.scheme?.lowercased() else { return false }
        return ["http", "https", "file", "data"].contains(scheme)
    }
}
