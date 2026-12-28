import SwiftUI

/// Prompts the desktop agent has not started yet, shown between the transcript
/// and the compose bar. A prompt reads "Sending" until the desktop has it, then
/// "Queued" until its turn starts and the transcript shows it with "Thinking".
struct QueuedPromptsList: View {
    let prompts: [QueuedPrompt]

    static func title(for prompts: [QueuedPrompt]) -> String {
        let sending = prompts.filter(\.isSending).count
        let queued = prompts.count - sending
        return [queued > 0 ? "\(queued) queued" : nil, sending > 0 ? "Sending…" : nil]
            .compactMap { $0 }
            .joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(Self.title(for: prompts))
                .font(.caption2)
                .fontWeight(.semibold)
                .foregroundStyle(NimbalystColors.textMuted)
                .padding(.horizontal, 12)
                .padding(.top, 6)
                .accessibilityIdentifier("queued-prompts-title")

            ForEach(prompts) { prompt in
                HStack(spacing: 8) {
                    Group {
                        if prompt.isSending {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(NimbalystColors.primary)
                                .accessibilityLabel("Sending")
                        } else {
                            Image(systemName: "clock")
                                .font(.caption2)
                                .foregroundStyle(NimbalystColors.warning)
                                .accessibilityLabel("Queued")
                        }
                    }
                    .frame(width: 18, height: 18)

                    Text(prompt.promptTextDecrypted ?? "...")
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .lineLimit(1)

                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(NimbalystColors.backgroundTertiary)
                .cornerRadius(8)
                .padding(.horizontal, 8)
            }
        }
        .padding(.bottom, 6)
        .background(.ultraThinMaterial)
    }
}
