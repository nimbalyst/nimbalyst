import SwiftUI

#if canImport(UIKit)
/// Horizontal bar of pending image thumbnails and pasted text, with remove buttons.
public struct AttachmentPreviewBar: View {
    let attachments: [PendingAttachment]
    let onRemove: (String) -> Void

    public var body: some View {
        if !attachments.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(attachments) { attachment in
                        ZStack(alignment: .topTrailing) {
                            preview(of: attachment)

                            Button {
                                onRemove(attachment.id)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 18))
                                    .foregroundStyle(.white)
                                    .background(Circle().fill(.black.opacity(0.5)))
                            }
                            .accessibilityLabel("Remove attachment")
                            .offset(x: 4, y: -4)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 10)
                .padding(.bottom, 4)
            }
        }
    }

    @ViewBuilder
    private func preview(of attachment: PendingAttachment) -> some View {
        switch attachment.content {
        case .image(let image):
            Image(uiImage: image)
                .resizable()
                .aspectRatio(contentMode: .fill)
                .frame(width: 56, height: 56)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        case .text(let text):
            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .foregroundStyle(NimbalystColors.primary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Pasted text")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NimbalystColors.text)
                    Text("\(text.lineCount.formatted()) lines, \(text.size.formatted(.byteCount(style: .file)))")
                        .font(.caption2)
                        .foregroundStyle(NimbalystColors.textMuted)
                }
            }
            .padding(.leading, 10)
            .padding(.trailing, 24)
            .frame(height: 56)
            .background(NimbalystColors.backgroundSecondary, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("pasted-text-attachment")
        }
    }
}
#endif
