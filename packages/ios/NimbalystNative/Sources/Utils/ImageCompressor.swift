import Foundation
#if canImport(UIKit)
import ImageIO
import UIKit
import UniformTypeIdentifiers
#endif

/// Compresses images for sync via the queued prompt wire protocol.
/// Uses aggressive JPEG compression to keep payloads small for WebSocket transport.
public enum ImageCompressor {
    /// Maximum width or height of a sent image, in pixels.
    static let maxDimension: CGFloat = 2048

    /// Target JPEG quality (0.0 - 1.0). Lower = smaller file.
    static let jpegQuality: CGFloat = 0.6

    /// Maximum compressed size of one image in bytes (500KB).
    static let maxBytes = 500 * 1024

    /// Maximum for all images of one prompt. The server stores a prompt with its
    /// images in a single row, which cannot exceed 2MB, and base64 adds a third.
    static let maxPromptBytes = 1200 * 1024

    /// What each image of a prompt may use so that together they fit beside
    /// `reserved` bytes of pasted text.
    static func byteLimit(imageCount: Int, reserved: Int = 0) -> Int {
        min(maxBytes, max(0, maxPromptBytes - reserved) / max(imageCount, 1))
    }

    #if canImport(UIKit)
    /// Compress a UIImage for transport. Returns JPEG data and pixel dimensions.
    /// Lowers the quality first, then the dimensions, until it fits `limit`.
    static func compress(_ image: UIImage, limit: Int = maxBytes) -> (data: Data, width: Int, height: Int)? {
        var pixels = maxDimension
        while true {
            let resized = fitted(image, maxPixels: pixels)
            for quality in [jpegQuality, 0.45, 0.3] {
                guard let data = resized.jpegData(compressionQuality: quality) else { return nil }
                if data.count <= limit || (quality == 0.3 && pixels < 128) {
                    return (data, Int(resized.size.width * resized.scale), Int(resized.size.height * resized.scale))
                }
            }
            pixels = min(pixels, max(resized.size.width, resized.size.height) * resized.scale) * 0.75
        }
    }

    /// The image itself when it is small enough, else a copy scaled down to fit.
    static func fitted(_ image: UIImage, maxPixels: CGFloat) -> UIImage {
        let width = image.size.width * image.scale
        let height = image.size.height * image.scale
        let longest = max(width, height)
        guard longest > maxPixels else { return image }

        let ratio = maxPixels / longest
        let newSize = CGSize(width: max(1, (width * ratio).rounded()), height: max(1, (height * ratio).rounded()))
        // The default format renders at the screen's scale, three times the size asked for.
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: newSize, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: newSize))
        }
    }

    /// Reads picked or pasted images in order, leaving out any that cannot be
    /// read. One at a time, so only one full-size photo is ever in memory.
    @MainActor
    static func load(_ providers: [NSItemProvider]) async -> [UIImage] {
        var images: [UIImage] = []
        for provider in providers {
            let image: UIImage? = await withCheckedContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
                    // The file is deleted when this closure returns.
                    continuation.resume(returning: url.flatMap(downsampled(at:)))
                }
            }
            if let image { images.append(image) }
        }
        return images
    }

    /// Reads an image file at sending size without decoding it in full.
    static func downsampled(at url: URL) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxDimension,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
    }
    #endif
}
