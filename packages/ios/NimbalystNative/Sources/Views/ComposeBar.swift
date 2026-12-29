import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Native input bar for sending prompts to a session.
/// An add button beside a rounded field that holds the pending images, the
/// growing text and the send button, plus slash command typeahead. Images come
/// from the photo library, the camera, or the text field's own Paste.
public struct ComposeBar: View {
    @Binding var text: String
    @Binding var pendingAttachments: [PendingAttachment]
    let isExecuting: Bool
    let commands: [SyncedSlashCommand]
    /// Action prompts synced from the desktop workspace's ai-actions.md.
    /// Empty when the desktop predates action sync or has no actions file.
    var actions: [SyncedActionPrompt] = []
    let onSend: (String, [PendingAttachment]) -> Void
    let onCancel: () -> Void
    /// Optional queue callback -- when provided and session is executing, shows queue button instead of stop when user has typed text.
    var onQueue: ((String, [PendingAttachment]) -> Void)? = nil
    /// Opens a new session from a `launch: new-session` action. When absent,
    /// launcher actions fall back to prefilling the composer, so the action
    /// still does something useful rather than silently doing nothing.
    var onLaunchAction: ((SyncedActionPrompt) -> Void)? = nil
    /// Focus state owned by the parent so it can gate remote-draft application
    /// on whether the user is actively typing. Setting it to false ends editing.
    @Binding var isFocused: Bool
    @State private var focusRequest = 0
    @State private var showPhotoPicker = false
    @State private var showCamera = false
    @State private var showActionPicker = false
    @State private var unreadableImageCount = 0
    @State private var isPastedTextTooLarge = false

    private var canSend: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty
    }

    /// The filter text after '/' when typing a slash command, or nil if not in slash mode.
    private var slashFilter: String? {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("/") else { return nil }
        let afterSlash = String(trimmed.dropFirst())
        guard !afterSlash.contains(" ") else { return nil }
        return afterSlash
    }

    public var body: some View {
        VStack(spacing: 0) {
            // Slash command suggestions overlay
            if let filter = slashFilter, !commands.isEmpty {
                CommandSuggestionView(
                    commands: commands,
                    filter: filter,
                    onSelect: { command in
                        text = "/\(command.name) "
                    }
                )
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .padding(.bottom, 4)
            }

            Divider()

            // Every control is as tall as a one-line field, so the row stays
            // level; as the text grows they keep to its last line.
            HStack(alignment: .bottom, spacing: 8) {
                addMenu
                inputField
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.ultraThinMaterial)
        }
        .animation(.easeOut(duration: 0.15), value: slashFilter != nil)
        .animation(.easeOut(duration: 0.15), value: canSend)
        #if canImport(UIKit)
        .sheet(isPresented: $showPhotoPicker) {
            AttachmentPicker { images, unreadable in
                pendingAttachments += images.map { PendingAttachment(image: $0) }
                unreadableImageCount = unreadable
            }
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showCamera) {
            CameraCapture { image in
                pendingAttachments.append(PendingAttachment(image: image, filename: "camera.jpg"))
            }
            .presentationDetents([.medium, .large])
            .presentationBackground(.black)
        }
        .alert("Some images could not be added", isPresented: Binding(
            get: { unreadableImageCount > 0 },
            set: { if !$0 { unreadableImageCount = 0 } }
        )) {
            Button("OK") {}
        } message: {
            Text("\(unreadableImageCount) could not be read.")
        }
        .alert("Pasted text is too large", isPresented: $isPastedTextTooLarge) {
            Button("OK") {}
        } message: {
            Text("It does not fit in one prompt from the phone. Paste a smaller part, or save it as a file on your computer.")
        }
        #endif
        .sheet(isPresented: $showActionPicker) {
            ActionPromptPickerView(actions: actions) { action in
                insert(action)
            }
        }
    }

    @ViewBuilder
    private var addMenu: some View {
        #if canImport(UIKit)
        Menu {
            Button("Photos", systemImage: "photo.on.rectangle") { showPhotoPicker = true }
            if CameraCapture.isAvailable {
                Button("Camera", systemImage: "camera") { showCamera = true }
            }
            if !actions.isEmpty {
                Button("Actions", systemImage: "bolt") { showActionPicker = true }
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(NimbalystColors.textMuted)
                .frame(width: Self.controlHeight, height: Self.controlHeight)
                .background(NimbalystColors.backgroundTertiary, in: Circle())
                .contentShape(Circle().inset(by: -4))
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Add")
        .accessibilityIdentifier("session-compose-add")
        #endif
    }

    private static let controlHeight: CGFloat = 36

    private var inputField: some View {
        VStack(alignment: .leading, spacing: 0) {
            #if canImport(UIKit)
            AttachmentPreviewBar(
                attachments: pendingAttachments,
                onRemove: { id in
                    pendingAttachments.removeAll { $0.id == id }
                }
            )
            #endif
            HStack(alignment: .bottom, spacing: 0) {
                textInput
                    .overlay(alignment: .leading) {
                        if text.isEmpty {
                            Text("Message")
                                .foregroundStyle(NimbalystColors.textFaint)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                    .padding(.leading, 14)
                    .padding(.trailing, 6)
                trailingButton
            }
        }
        .frame(minHeight: Self.controlHeight)
        .background(NimbalystColors.backgroundTertiary)
        .clipShape(RoundedRectangle(cornerRadius: Self.controlHeight / 2, style: .continuous))
    }

    @ViewBuilder
    private var textInput: some View {
        #if canImport(UIKit)
        ComposeTextInput(text: $text, isFocused: $isFocused, focusRequest: focusRequest, onPasteImages: { images, unreadable in
            pendingAttachments += images.map { PendingAttachment(image: $0, filename: "pasted.jpg") }
            unreadableImageCount = unreadable
        }, onPasteLargeText: { pasted in
            let used = pendingAttachments.reduce(0) { $0 + ($1.pastedText?.payload.count ?? 0) }
            if let text = PastedText(pasted, usedBytes: used) {
                pendingAttachments.append(PendingAttachment(pastedText: text))
            } else {
                isPastedTextTooLarge = true
            }
        })
        #else
        TextField("", text: $text, axis: .vertical)
            .accessibilityIdentifier("session-compose-input")
            .lineLimit(1...6)
            .textFieldStyle(.plain)
            .padding(.vertical, 8)
        #endif
    }

    /// Send or queue once there is something to send; Stop while a session runs
    /// and the field is empty; otherwise nothing, leaving the width to the text.
    @ViewBuilder
    private var trailingButton: some View {
        if canSend && isExecuting, let onQueue {
            fieldButton("text.badge.plus", tint: NimbalystColors.warning, iconColor: .black, label: "Queue") {
                submit(onQueue)
            }
        } else if isExecuting {
            fieldButton("stop.fill", tint: NimbalystColors.error, label: "Stop", action: onCancel)
        } else if canSend {
            fieldButton("arrow.up", tint: NimbalystColors.primary, label: "Send") { submit(onSend) }
                .accessibilityIdentifier("session-compose-send")
        }
    }

    private func fieldButton(
        _ icon: String, tint: Color, iconColor: Color = .white, label: String, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(iconColor)
                .frame(width: 32, height: 28)
                .background(tint, in: Capsule())
                .padding(4)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .transition(.scale.combined(with: .opacity))
    }

    private func submit(_ deliver: (String, [PendingAttachment]) -> Void) {
        // End editing before reading the text, so any in-flight keyboard
        // dictation commits to the binding first; otherwise the pending
        // dictated text gets re-inserted after the clear.
        #if canImport(UIKit)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
        isFocused = false
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = pendingAttachments
        text = ""
        pendingAttachments = []
        deliver(prompt, attachments)
    }

    /// Apply a picked action.
    ///
    /// A launcher action opens a new session; everything else prefills the
    /// composer. Worktree launchers are treated as same-session because the
    /// phone cannot create the worktree they need -- prefilling is a useful
    /// fallback, silently doing nothing is not.
    ///
    /// Insertion deliberately never sends, whatever the action's `autoSubmit`
    /// says. That flag was written for the desktop, where the whole prompt is on
    /// screen before it fires; on a phone the user would be committing text they
    /// have not read.
    private func insert(_ action: SyncedActionPrompt) {
        showActionPicker = false

        if action.launchesNewSession, action.isSupportedOnMobile, let onLaunchAction {
            onLaunchAction(action)
            return
        }

        text = action.body
        focusRequest += 1
    }
}
