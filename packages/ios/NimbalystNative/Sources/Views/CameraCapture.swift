import SwiftUI

#if canImport(UIKit)
@preconcurrency import AVFoundation
import UIKit

/// Takes one photo. Custom because the system camera controller only lays out
/// correctly over the whole screen, and this opens as a half-height sheet.
struct CameraCapture: View {
    /// Shows the screen on a simulator, which has no camera (UI tests).
    static let isFixture = CommandLine.arguments.contains("--camera-fixture")
    static var isAvailable: Bool {
        isFixture || UIImagePickerController.isSourceTypeAvailable(.camera)
    }

    let onCapture: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @StateObject private var camera = CameraModel()

    var body: some View {
        ZStack {
            Color.black
            if let photo = camera.photo {
                Image(uiImage: photo).resizable().scaledToFit()
            } else if let problem = camera.problem {
                problemView(problem)
            } else {
                CameraPreview(session: camera.session, device: camera.device, camera: camera)
            }
        }
        .ignoresSafeArea()
        .overlay(alignment: .topTrailing) {
            circleButton("xmark", label: "Close") { dismiss() }
                .padding(16)
        }
        .overlay(alignment: .bottom) { controls.padding(.horizontal, 24).padding(.bottom, 16) }
        .task { await camera.start() }
        .onDisappear { camera.stop() }
    }

    @ViewBuilder
    private var controls: some View {
        if let photo = camera.photo {
            HStack {
                Button("Retake") { camera.photo = nil }
                    .padding(.horizontal, 18).frame(height: 44)
                    .floatingGlass(in: Capsule())
                Spacer()
                Button("Use Photo") {
                    onCapture(photo)
                    dismiss()
                }
                .fontWeight(.semibold)
                .padding(.horizontal, 18).frame(height: 44)
                .floatingGlass(in: Capsule())
            }
            .foregroundStyle(.white)
        } else {
            ZStack {
                Button { camera.capture() } label: {
                    Circle().fill(.white).frame(width: 58, height: 58)
                        .padding(5)
                        .overlay { Circle().strokeBorder(.white, lineWidth: 3) }
                }
                .accessibilityLabel("Take Photo")
                .disabled(!camera.isReady)
                .opacity(camera.isReady ? 1 : 0.4)
                HStack {
                    Spacer()
                    if camera.canFlip {
                        circleButton("arrow.triangle.2.circlepath", label: "Switch Camera") { camera.flip() }
                    }
                }
            }
        }
    }

    private func circleButton(_ icon: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 44, height: 44)
                .floatingGlass(in: Circle())
        }
        .accessibilityLabel(label)
    }

    private func problemView(_ problem: CameraModel.Problem) -> some View {
        VStack(spacing: 12) {
            Text(problem == .denied ? "Nimbalyst does not have access to the camera." : "The camera is not available.")
                .foregroundStyle(NimbalystColors.textMuted)
            if problem == .denied, let settings = URL(string: UIApplication.openSettingsURLString) {
                Button("Open Settings") { openURL(settings) }
            }
        }
        .padding(.horizontal, 32)
    }
}

/// UI state on the main actor; the capture session itself is only touched on `queue`,
/// because starting it blocks.
@MainActor
final class CameraModel: NSObject, ObservableObject {
    enum Problem { case denied, unavailable }

    @Published var photo: UIImage?
    @Published private(set) var problem: Problem?
    @Published private(set) var isReady = false
    @Published private(set) var device: AVCaptureDevice?

    let session = AVCaptureSession()
    private let output = AVCapturePhotoOutput()
    private let queue = DispatchQueue(label: "com.nimbalyst.camera")
    /// Turns a photo upright for how the phone was held; set by the preview.
    var captureAngle: () -> CGFloat? = { nil }

    var canFlip: Bool { isReady && Self.camera(.front) != nil && Self.camera(.back) != nil }

    private static func camera(_ position: AVCaptureDevice.Position) -> AVCaptureDevice? {
        AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position)
    }

    func start() async {
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            problem = .denied
            return
        }
        // The sheet may have closed while the permission question was up.
        guard !Task.isCancelled else { return }
        guard let camera = Self.camera(.back) ?? Self.camera(.front) else {
            problem = .unavailable
            return
        }
        use(camera)
    }

    func stop() {
        isReady = false
        queue.async { [session] in session.stopRunning() }
    }

    func flip() {
        guard let next = Self.camera(device?.position == .back ? .front : .back) else { return }
        use(next)
    }

    func capture() {
        guard isReady else { return }
        isReady = false
        let angle = captureAngle()
        queue.async { [output, weak self] in
            guard let self else { return }
            if let connection = output.connection(with: .video) {
                if let angle, connection.isVideoRotationAngleSupported(angle) {
                    connection.videoRotationAngle = angle
                }
            }
            output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
        }
    }

    private func use(_ camera: AVCaptureDevice) {
        isReady = false
        queue.async { [session, output, weak self] in
            session.beginConfiguration()
            session.sessionPreset = .photo
            session.inputs.forEach(session.removeInput)
            var ok = false
            if let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input) {
                session.addInput(input)
                if session.outputs.isEmpty, session.canAddOutput(output) { session.addOutput(output) }
                ok = !session.outputs.isEmpty
            }
            session.commitConfiguration()
            if ok, !session.isRunning { session.startRunning() }
            let succeeded = ok
            Task { @MainActor in self?.didConfigure(camera, succeeded: succeeded) }
        }
    }

    private func didConfigure(_ camera: AVCaptureDevice, succeeded: Bool) {
        guard succeeded else {
            problem = .unavailable
            return
        }
        device = camera
        isReady = true
    }
}

extension CameraModel: AVCapturePhotoCaptureDelegate {
    nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        let image = photo.fileDataRepresentation().flatMap(UIImage.init(data:))
        Task { @MainActor in
            self.photo = image
            self.isReady = true
        }
    }
}

private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    let device: AVCaptureDevice?
    let camera: CameraModel

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer.session = session
        // Fit, not fill: the preview shows exactly what the photo will contain.
        view.previewLayer.videoGravity = .resizeAspect
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) {
        guard let device, view.device !== device else { return }
        view.follow(device)
        camera.captureAngle = { [weak view] in view?.rotation?.videoRotationAngleForHorizonLevelCapture }
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
        private(set) var device: AVCaptureDevice?
        private(set) var rotation: AVCaptureDevice.RotationCoordinator?
        private var observation: NSKeyValueObservation?

        func follow(_ device: AVCaptureDevice) {
            self.device = device
            let rotation = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: previewLayer)
            self.rotation = rotation
            observation = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.applyRotation() }
            }
        }

        private func applyRotation() {
            guard let angle = rotation?.videoRotationAngleForHorizonLevelPreview,
                  let connection = previewLayer.connection, connection.isVideoRotationAngleSupported(angle) else { return }
            connection.videoRotationAngle = angle
        }
    }
}
#endif
