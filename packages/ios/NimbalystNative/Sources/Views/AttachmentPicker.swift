import SwiftUI
#if canImport(UIKit)
import PhotosUI
#endif

/// An image or a large pasted text waiting in the composer.
public struct PendingAttachment: Identifiable {
    enum Content {
        #if canImport(UIKit)
        case image(UIImage)
        #endif
        case text(PastedText)
    }

    public let id: String
    let content: Content
    public let filename: String

    var pastedText: PastedText? {
        if case .text(let text) = content { return text }
        return nil
    }

    init(pastedText: PastedText) {
        id = UUID().uuidString
        content = .text(pastedText)
        filename = PastedText.filename()
    }

    #if canImport(UIKit)
    /// Holds the image at the size it can be sent at: several full-resolution
    /// photos decoded for their thumbnails can exhaust the phone's memory.
    public init(image: UIImage, filename: String = "photo.jpg") {
        self.id = UUID().uuidString
        self.content = .image(ImageCompressor.fitted(image, maxPixels: ImageCompressor.maxDimension))
        self.filename = filename
    }
    #endif
}

#if canImport(UIKit)
/// The system photo picker, accepting several photos in one visit. It has its
/// own Cancel and Add because the system's bar is missing at half height.
struct AttachmentPicker: View {
    static let selectionLimit = 10

    /// The picked photos in the order they were tapped, and how many of the
    /// selection could not be read.
    let onPick: ([UIImage], Int) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var selection: [NSItemProvider] = []

    var body: some View {
        NavigationStack {
            PhotoGrid(selection: $selection)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(selection.isEmpty ? "Photos" : "\(selection.count) selected")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Add") {
                            let providers = selection
                            dismiss()
                            Task {
                                let images = await ImageCompressor.load(providers)
                                onPick(images, providers.count - images.count)
                            }
                        }
                        .disabled(selection.isEmpty)
                        .accessibilityIdentifier("photo-picker-add")
                    }
                }
        }
    }
}

private struct PhotoGrid: UIViewControllerRepresentable {
    @Binding var selection: [NSItemProvider]

    func makeUIViewController(context: Context) -> PHPickerViewController {
        var config = PHPickerConfiguration()
        config.selectionLimit = AttachmentPicker.selectionLimit
        // Continuous: reports every tap instead of waiting for the system's Add.
        config.selection = .continuousAndOrdered
        config.disabledCapabilities = .selectionActions
        config.filter = .images
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ picker: PHPickerViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(selection: $selection) }

    @MainActor
    final class Coordinator: NSObject, PHPickerViewControllerDelegate {
        @Binding var selection: [NSItemProvider]

        init(selection: Binding<[NSItemProvider]>) { _selection = selection }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            selection = results.map(\.itemProvider)
        }
    }
}
#endif
