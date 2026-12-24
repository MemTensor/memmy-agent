import AppKit
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveClipboardTests: XCTestCase {
    // Only generation numbers and declared type constants. No pasteboard access.
    func testNewCopyNeedsChangedStableGenerationAndExpectedType() throws {
        var op = try XCTUnwrap(SideDiveClipboard(["kind": "image"], key: "cmd+c", durationMS: 0, live: true))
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
        var op = try XCTUnwrap(SideDiveClipboard(["kind": "file", "generation": 17], key: "cmd+v", durationMS: 0, live: true))
        XCTAssertThrowsError(try op.check(count: { 18 }, types: { XCTFail("unrelated types"); return [] }))
        XCTAssertThrowsError(try op.check(count: { 17 }, types: { [.png] }))
        var n = 17
        XCTAssertThrowsError(try op.check(count: { n }, types: { n += 1; return [.fileURL] }))
        try op.check(count: { 17 }, types: { [.fileURL, .string] })
        XCTAssertEqual(op.confirmed(count: { 17 }, types: { [] }), 17)
        XCTAssertNil(op.confirmed(count: { 18 }, types: { [.fileURL] }))
        XCTAssertTrue(SideDiveClipboard.Kind.text.accepts([.html]))
        XCTAssertFalse(SideDiveClipboard.Kind.text.accepts([.fileURL, .string]))
        XCTAssertFalse(SideDiveClipboard.Kind.content.accepts([]))
    }

    func testOrdinaryKeysHaveNoClipboardAccess() throws {
        XCTAssertNil(try SideDiveClipboard(nil, key: "cmd+v", durationMS: 0, live: false))
        XCTAssertNil(try SideDiveClipboard(nil, key: "cmd+c", durationMS: 0, live: true))
        let copy = ["kind": "text"]
        XCTAssertThrowsError(try SideDiveClipboard(copy, key: "cmd+c", durationMS: 0, live: false))
        XCTAssertThrowsError(try SideDiveClipboard(copy, key: "cmd+v", durationMS: 0, live: true))
        XCTAssertThrowsError(try SideDiveClipboard(copy, key: "cmd+c", durationMS: 50, live: true))
        XCTAssertThrowsError(try SideDiveClipboard(["kind": "unknown"], key: "cmd+c", durationMS: 0, live: true))
        for invalid: Any in [0, -1, true, 1.5, "3"] as [Any] {
            XCTAssertThrowsError(try SideDiveClipboard(["kind": "image", "generation": invalid],
                                                      key: "cmd+v", durationMS: 0, live: true))
        }
    }
}
