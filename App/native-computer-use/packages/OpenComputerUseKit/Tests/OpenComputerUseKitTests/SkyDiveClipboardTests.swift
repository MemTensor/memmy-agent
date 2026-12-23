import AppKit
import XCTest
@testable import MemmyComputerUseKit

final class SkyDiveClipboardTests: XCTestCase {
    // Only generation numbers and declared type constants. No pasteboard access.
    func testNewCopyNeedsChangedStableGenerationAndExpectedType() throws {
        var op = try XCTUnwrap(SkyDiveClipboard(["kind": "image"], key: "cmd+c", durationMS: 0, live: true))
        XCTAssertNil(op.confirmed(count: { 12 }, types: { [.png] }))
        try op.check(count: { 12 }, types: { XCTFail("old types"); return [] })
        XCTAssertNil(op.confirmed(count: { 12 }, types: { XCTFail("old types"); return [] }))
        XCTAssertNil(op.confirmed(count: { 11 }, types: { [.png] }))
        XCTAssertNil(op.confirmed(count: { 13 }, types: { [.string] }))
        XCTAssertNil(op.confirmed(count: { 13 }, types: { [.fileURL, .png] }))
        XCTAssertEqual(op.confirmed(count: { 13 }, types: { [.tiff] }), 13)
        var n = 14
        XCTAssertNil(op.confirmed(count: { n }, types: { n += 1; return [.png] }))
        try op.check(count: { 17 }, types: { [] })
        XCTAssertNil(op.confirmed(count: { 17 }, types: { [.png] }))
    }

    func testBeforeEachPasteDownAndAfterRelease() throws {
        var op = try XCTUnwrap(SkyDiveClipboard(["kind": "file", "generation": 17], key: "cmd+v", durationMS: 0, live: true))
        XCTAssertThrowsError(try op.check(count: { 18 }, types: { XCTFail("unrelated types"); return [] }))
        XCTAssertThrowsError(try op.check(count: { 17 }, types: { [.png] }))
        var n = 17
        XCTAssertThrowsError(try op.check(count: { n }, types: { n += 1; return [.fileURL] }))
        try op.check(count: { 17 }, types: { [.fileURL, .string] })
        XCTAssertEqual(op.confirmed(count: { 17 }, types: { [] }), 17)
        XCTAssertNil(op.confirmed(count: { 18 }, types: { [.fileURL] }))
        XCTAssertTrue(SkyDiveClipboard.Kind.text.accepts([.html]))
        XCTAssertFalse(SkyDiveClipboard.Kind.text.accepts([.fileURL, .string]))
        XCTAssertFalse(SkyDiveClipboard.Kind.content.accepts([]))
    }

    func testOrdinaryKeysHaveNoClipboardAccess() throws {
        XCTAssertNil(try SkyDiveClipboard(nil, key: "cmd+v", durationMS: 0, live: false))
        XCTAssertNil(try SkyDiveClipboard(nil, key: "cmd+c", durationMS: 0, live: true))
        let copy = ["kind": "text"]
        XCTAssertThrowsError(try SkyDiveClipboard(copy, key: "cmd+c", durationMS: 0, live: false))
        XCTAssertThrowsError(try SkyDiveClipboard(copy, key: "cmd+v", durationMS: 0, live: true))
        XCTAssertThrowsError(try SkyDiveClipboard(copy, key: "cmd+c", durationMS: 50, live: true))
        XCTAssertThrowsError(try SkyDiveClipboard(["kind": "unknown"], key: "cmd+c", durationMS: 0, live: true))
        for invalid: Any in [0, -1, true, 1.5, "3"] as [Any] {
            XCTAssertThrowsError(try SkyDiveClipboard(["kind": "image", "generation": invalid],
                                                      key: "cmd+v", durationMS: 0, live: true))
        }
    }
}
