import AppKit
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveRegionClipboardTests: XCTestCase {
    private let args: [String: Any] = ["kind": "image", "imageRegion": true]
    private func makeSelection(_ input: [String: Any]? = nil) throws -> SideDiveClipboard {
        let selection = try SideDiveClipboard(input ?? args, key: "cmd+c", durationMS: 0, live: true)
        var op = try XCTUnwrap(selection)
        try op.check(count: { 41 }, types: { XCTFail(); return [] })
        return op
    }

    func testOnlyExplicitRegionImageCopyCanInspectFormats() throws {
        for invalid: Any in [0, 1, false, "true", NSNull()] as [Any] {
            XCTAssertThrowsError(try makeSelection(["kind": "image", "imageRegion": invalid]))
        }
        for change: [String: Any] in [["generation": 12], ["kind": "file"], ["kind": "text"],
                                       ["kind": "content"], ["extra": true]] {
            XCTAssertThrowsError(try makeSelection(args.merging(change) { _, x in x }))
        }
        XCTAssertThrowsError(try SideDiveClipboard(args, key: "cmd+v", durationMS: 0, live: true))
        XCTAssertThrowsError(try SideDiveClipboard(args, key: "cmd+c", durationMS: 1, live: true))
        XCTAssertThrowsError(try SideDiveClipboard(args, key: "cmd+c", durationMS: 0, live: false))
        for (op, value) in [(try makeSelection(["kind": "image"]), 42), (try makeSelection(), 41), (try makeSelection(), 43)] {
            XCTAssertNil(op.selectionGeneration(value, count: { XCTFail(); return 42 }, formats: { XCTFail(); return [] },
                read: { _ in XCTFail(); return nil }, authorized: { XCTFail(); return true },
                replace: { _, _ in XCTFail(); return nil }))
        }
    }

    func testNoByteReadForOtherFormatsOrExtraItems() throws {
        let op = try makeSelection()
        for list: [[NSPasteboard.PasteboardType]] in [
            [], [[.string]], [[.fileURL, .pdf, .tiff]], [[.pdf, .tiff, .string]], [[.tiff, .pdf], [.tiff]],
            [[.pdf, .tiff, .init("org.nspasteboard.ConcealedType")]], [[.png]], [[.tiff]],
        ] {
            let actual = op.selectionGeneration(42, count: { 42 }, formats: { list },
                read: { _ in XCTFail(); return nil }, authorized: { true }, replace: { _, _ in XCTFail(); return nil })
            XCTAssertEqual(actual, list == [[.png]] || list == [[.tiff]] ? 42 : nil)
        }
    }

    func testWithholdsReceiptOnTakeoverOrOwnershipLossAtEveryStage() throws {
        let op = try makeSelection()
        for step in ["initial", "formats", "tiff", "pdf", "compare", "publish", "success", "valid"] {
            for user in [false, true] {
                var gen = 42, present = true, reads = 0, writes = 0
                func trigger(_ event: String) {
                    guard step == event else { return }
                    if user { present = false } else { gen += 1 }
                }
                trigger("initial")
                let actual = op.selectionGeneration(42, count: { gen }, formats: {
                    trigger("formats")
                    return [[.pdf, .tiff]]
                }, read: { type in
                    XCTAssertTrue(present)
                    XCTAssertEqual(gen, 42)
                    reads += 1
                    trigger(type == .tiff ? "tiff" : "pdf")
                    return Data([UInt8(reads)])
                }, compare: { pdf, tiff in
                    XCTAssertTrue(present)
                    XCTAssertEqual(gen, 42)
                    XCTAssertEqual(pdf, Data([2]))
                    XCTAssertEqual(tiff, Data([1]))
                    trigger("compare")
                    return step == "valid" ? nil : Data([3])
                }, authorized: { present }, replace: { data, previous in
                    XCTAssertTrue(present)
                    XCTAssertEqual(gen, previous)
                    XCTAssertEqual(data, Data([3]))
                    writes += 1
                    gen = 43
                    trigger("publish")
                    return present ? 43 : nil
                })
                XCTAssertEqual(actual, step == "success" ? 43 : step == "valid" ? 42 : nil)
                XCTAssertEqual(writes, ["success", "publish"].contains(step) ? 1 : 0)
            }
        }
    }

    func testMissingPayloadOrUnconfirmedWriteNeverAdvances() throws {
        let op = try makeSelection()
        for missing in ["pdf", "tiff", "publish", "sameCount"] {
            XCTAssertNil(op.selectionGeneration(42, count: { 42 }, formats: { [[.tiff, .pdf]] },
                read: { t in missing == (t == .tiff ? "tiff" : "pdf") ? nil : Data([1]) },
                compare: { _, _ in Data([2]) }, authorized: { true }, replace: { _, _ in
                    XCTAssertTrue(["publish", "sameCount"].contains(missing))
                    return missing == "sameCount" ? 42 : nil
                }))
        }
    }
}
