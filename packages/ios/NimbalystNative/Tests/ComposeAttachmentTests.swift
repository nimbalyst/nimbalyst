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

    func testLargePastesAreAttachedAtTheDesktopThresholds() {
        XCTAssertFalse(PastedText.shouldAttach(String(repeating: "a", count: 1_999)))
        XCTAssertTrue(PastedText.shouldAttach(String(repeating: "a", count: 2_000)))
        XCTAssertFalse(PastedText.shouldAttach(String(repeating: "a\n", count: 23)))
        XCTAssertTrue(PastedText.shouldAttach(String(repeating: "a\r\n", count: 24)))
    }

    /// 4.7MB of log-like text must reach the desktop whole, in a row the server accepts.
    @MainActor
    func testLargePastedTextFitsOnePromptAndSurvivesTheTrip() async throws {
        let crypto = CryptoManager(seed: "seed", userId: "user")
        var log = ""
        var line = 0
        while log.utf8.count < 4_700_000 {
            line += 1
            log += "[2026-12-28 12:36:\(line % 60)] request \(line &* 2_654_435_761 % 1_000_003) took \(line % 977)ms é\n"
        }
        let small = "short\n" + String(repeating: "x", count: 3_000)
        let attachments = try [log, small].map { PendingAttachment(pastedText: try XCTUnwrap(PastedText($0))) }
        let encrypted = try await OutgoingAttachments.encrypt(attachments, crypto: crypto)
        let wire = try XCTUnwrap(encrypted)
        XCTAssertLessThan(wire.reduce(0) { $0 + $1.encryptedData.count }, 1_800_000)
        XCTAssertEqual(wire.map(\.compression), ["deflate", nil], "Small text must stay readable by an older desktop")
        XCTAssertEqual(wire.map(\.mimeType), ["text/plain", "text/plain"])
        XCTAssertEqual(wire[0].size, log.utf8.count)
        let payload = try XCTUnwrap(attachments[0].pastedText?.payload)
        XCTAssertEqual(try (payload as NSData).decompressed(using: .zlib) as Data, Data(log.utf8))
    }

    func testTextThatCannotFitIsRefusedInsteadOfFailingOnTheServer() {
        XCTAssertNil(PastedText(String(repeating: "a", count: PastedText.maxBytes + 1)))
        var random = SystemRandomNumberGenerator()
        let noise = Data((0..<1_500_000).map { _ in UInt8.random(in: 0...255, using: &random) }).base64EncodedString()
        XCTAssertNil(PastedText(noise))
        let text = String(repeating: "a", count: 200 * 1024)
        XCTAssertNotNil(PastedText(text))
        XCTAssertNil(PastedText(text, usedBytes: PastedText.maxPromptBytes - 1))
        let images = 10
        let left = ImageCompressor.byteLimit(imageCount: images, reserved: PastedText.maxPromptBytes) * images
        XCTAssertLessThan((left + PastedText.maxPromptBytes) * 4 / 3, 1_800_000)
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
