import CoreGraphics
import Foundation
import ImageIO
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveImageRegionTests: XCTestCase {
    private let origin = "12 8 32 40 re f"
    private let target = "48 16 38 42 re f"
    private let marker = "fixture-metadata-to-discard"

    // A minimal vector document with two unrelated marks. Writing the boxes
    // verbatim lets the negative cases retain malformed or reversed edges.
    private func pdf(media: String = "0 0 320 240", box: String? = "164 24 260 88",
                     offset: String = "164 24", first: String? = nil, second: String? = nil,
                     pages: Int = 1, options: String = "") -> Data {
        let selection = box.map { "/CropBox [\($0)]" } ?? ""
        let drawing = "0 g \(first ?? origin) q 1 0 0 1 \(offset) cm \(second ?? target) Q\n"
        let kids = (0..<pages).map { "\($0 + 4) 0 R" }.joined(separator: " ")
        let page = "<< /Type /Page /Parent 2 0 R /MediaBox [\(media)] \(selection) \(options) /Resources <<>> /Contents 3 0 R >>"
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [\(kids)] /Count \(pages) >>",
            "<< /Length \(drawing.utf8.count) >>\nstream\n\(drawing)endstream",
        ] + Array(repeating: page, count: pages)
        var text = "%PDF-1.5\n", index = "0000000000 65535 f \n"
        for (i, object) in objects.enumerated() {
            index += String(format: "%010d 00000 n \n", text.utf8.count)
            text += "\(i + 1) 0 obj\n\(object)\nendobj\n"
        }
        let size = objects.count + 1, start = text.utf8.count
        text += "xref\n0 \(size)\n\(index)trailer\n<< /Size \(size) /Root 1 0 R >>\nstartxref\n\(start)\n%%EOF\n"
        return Data(text.utf8)
    }

    private func image(correct: Bool = false, width: Int = 96, height: Int = 64,
                       count: Int = 1, angle: Int = 1, red: CGFloat = 0,
                       transparent: Bool = false, png: Bool = false) throws -> Data {
        let data = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(
            data, (png ? "public.png" : "public.tiff") as CFString, count, nil))
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height,
            bitsPerComponent: 8, bytesPerRow: width * 4, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.setFillColor(red: red, green: 0, blue: 0, alpha: 1)
        context.fill(correct ? CGRect(x: 48, y: 16, width: 38, height: 42)
                             : CGRect(x: 12, y: 8, width: 32, height: 40))
        if transparent { context.clear(CGRect(x: 0, y: 0, width: 1, height: 1)) }
        let raster = try XCTUnwrap(context.makeImage())
        let tags: [CFString: Any] = [
            kCGImagePropertyOrientation: angle,
            kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFImageDescription: marker],
        ]
        for _ in 0..<count { CGImageDestinationAddImage(destination, raster, tags as CFDictionary) }
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return data as Data
    }

    func testExactReplacementContainsOnlyOneRGBStrip() throws {
        let input = try image()
        XCTAssertNotNil(input.range(of: Data(marker.utf8)))
        let result = try XCTUnwrap(SideDiveImageRegion.correctedTIFF(pdf: pdf(), tiff: input))
        XCTAssertNil(result.range(of: Data(marker.utf8)))
        let source = try XCTUnwrap(CGImageSourceCreateWithData(result as CFData, nil))
        XCTAssertEqual(CGImageSourceGetCount(source), 1)
        let bitmap = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        XCTAssertEqual(bitmap.width, 96)
        XCTAssertEqual(bitmap.height, 64)
        XCTAssertEqual(result.count, 140 + 96 * 64 * 3)
        func short(_ i: Int) -> Int { Int(result[i]) + 256 * Int(result[i + 1]) }
        let tags = (0..<short(8)).map { short(10 + 12 * $0) }
        XCTAssertEqual(tags, [256, 257, 258, 259, 262, 273, 277, 278, 279, 284])
        var expected = [UInt8]()
        for y in (0..<64).reversed() {
            for x in 0..<96 {
                let black = (48..<86).contains(x) && (16..<58).contains(y)
                expected += [UInt8](repeating: black ? 0 : 255, count: 3)
            }
        }
        XCTAssertTrue(result.dropFirst(140).elementsEqual(expected))
        XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: pdf(), tiff: result))
    }

    func testTranslatesEitherAxisAndKeepsTruncatedDimensions() throws {
        let input = try image()
        for sample in [
            pdf(box: "0 120 96 184", offset: "0 120"),
            pdf(box: "180 0 276 64", offset: "180 0"),
            pdf(box: "164.25 24.75 261.125 89.625", offset: "164.25 24.75"),
        ] {
            let result = try XCTUnwrap(SideDiveImageRegion.correctedTIFF(pdf: sample, tiff: input))
            XCTAssertEqual(result.count, 140 + 96 * 64 * 3)
        }
    }

    func testRejectsCorrectTaintedTransparentOrUnrelatedTIFF() throws {
        for input in [
            try image(correct: true), try image(red: 1), try image(red: 4.0 / 255),
            try image(transparent: true), try image(angle: 6), try image(count: 2),
            try image(width: 95), try image(height: 65), try image(png: true),
            Data(), Data([73, 73, 42, 0]), Data(try image().prefix(128)),
        ] {
            XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: pdf(), tiff: input))
        }
    }

    func testRejectsMalformedFullOutOfBoundsAndAmbiguousPages() throws {
        let input = try image()
        for doc in [
            Data(), Data("%PDF-1.5\n%%EOF".utf8), Data(pdf().dropLast(10)),
            pdf(pages: 2), pdf(box: nil), pdf(box: "0 0 96 64"),
            pdf(media: "0 0 96 64", box: "0 0 96 64"),
            pdf(media: "5 0 320 240"), pdf(box: "-1 24 95 88"),
            pdf(box: "300 24 396 88"), pdf(box: "164 180 260 244"),
            pdf(box: "260 88 164 24"), pdf(box: "164 24 164 24"),
            pdf(options: "/Rotate 90"), pdf(options: "/UserUnit 2"),
            pdf(second: ""), pdf(second: origin), pdf(second: origin + " 60 30 2 2 re f"),
            pdf(second: "0 0 96 64 re f"), pdf(first: ""),
        ] {
            XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: doc, tiff: input))
        }
    }

    func testRejectsInvalidBudgets() throws {
        let input = try image()
        XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: pdf(media: "0 0 6000 6000"), tiff: input))
        XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: pdf(media: "0 0 10000 600"), tiff: input))
        let large = pdf(media: "0 0 3000 1800", box: "164 24 2264 1024")
        XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: large, tiff: try image(width: 2100, height: 1000)))
        XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: pdf(), tiff: input + Data(count: 16 * 1_048_576)))
        XCTAssertNil(SideDiveImageRegion.correctedTIFF(pdf: Data(count: 32 * 1_048_576 + 1), tiff: input))
    }
}
