import XCTest
@testable import NimbalystNative

final class ComposeAttachmentTests: XCTestCase {
    func testPastePrefersImagesUnlessTheClipboardHoldsWords() {
        XCTAssertTrue(PastePolicy.prefersImages(over: nil))
        XCTAssertTrue(PastePolicy.prefersImages(over: " \n"))
        XCTAssertTrue(PastePolicy.prefersImages(over: "https://example.com/cat.png"))
        XCTAssertFalse(PastePolicy.prefersImages(over: "A copied paragraph"))
        XCTAssertFalse(PastePolicy.prefersImages(over: "word"))
        XCTAssertFalse(PastePolicy.prefersImages(over: "See https://example.com"))
    }

    /// The server keeps a prompt and all its images in one 2MB row.
    func testImagesOfOnePromptFitTheServerRowTogether() {
        for count in 1...40 {
            let base64 = ImageCompressor.byteLimit(imageCount: count) * count * 4 / 3
            XCTAssertLessThan(base64, 1_800_000, "\(count) images")
        }
        XCTAssertEqual(ImageCompressor.byteLimit(imageCount: 1), ImageCompressor.maxBytes)
    }

    #if canImport(UIKit)
    /// Noise is the worst case for JPEG: quality alone cannot get it under the limit.
    func testCompressionMeetsTheLimitForAnImageThatCompressesBadly() throws {
        let size = 1500
        var pixels = [UInt8](repeating: 0, count: size * size * 4)
        for i in pixels.indices { pixels[i] = UInt8.random(in: 0...255) }
        let context = try XCTUnwrap(CGContext(data: &pixels, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let image = UIImage(cgImage: try XCTUnwrap(context.makeImage()))
        let result = try XCTUnwrap(ImageCompressor.compress(image, limit: 120 * 1024))
        XCTAssertLessThanOrEqual(result.data.count, 120 * 1024)
        XCTAssertEqual(UIImage(data: result.data)?.size.width, CGFloat(result.width))
    }

    func testLargeImageIsSentAtTheMaximumPixelSize() throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 1000, height: 2000), format: {
            let format = UIGraphicsImageRendererFormat(); format.scale = 3; return format
        }()).image { $0.fill(CGRect(x: 0, y: 0, width: 1000, height: 2000)) }
        let result = try XCTUnwrap(ImageCompressor.compress(image))
        XCTAssertEqual(result.width, 1024)
        XCTAssertEqual(result.height, 2048)
    }
    #endif
}
