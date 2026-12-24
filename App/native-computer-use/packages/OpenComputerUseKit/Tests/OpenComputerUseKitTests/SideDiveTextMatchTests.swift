import CoreFoundation
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveTextMatchTests: XCTestCase {
    private let old = EditorRevision("old")
    private let new = EditorRevision("new")
    private let expected = SideDiveExpectedValue(previous: "old", wholeValue: "new")

    func testWholeFieldRequiresAllThreeObservedVersions() {
        XCTAssertTrue(SideDiveTextMatch.versions(old, old, new, expected))
        XCTAssertFalse(SideDiveTextMatch.versions(nil, old, new, expected))
        XCTAssertFalse(SideDiveTextMatch.versions(old, nil, new, expected))
        XCTAssertFalse(SideDiveTextMatch.versions(old, old, nil, expected))
        XCTAssertFalse(SideDiveTextMatch.versions(old, old, new, nil))
        XCTAssertFalse(SideDiveTextMatch.versions(old, old, old, expected))
        XCTAssertFalse(SideDiveTextMatch.versions(new, old, new, expected))
        XCTAssertFalse(SideDiveTextMatch.versions(old, new, new, expected))
        XCTAssertFalse(SideDiveTextMatch.versions(old, old, new,
            SideDiveExpectedValue(previous: "stale", wholeValue: "new")))
    }

    func testUnchangedAndSimilarTextCannotConfirmAnEdit() {
        let unchanged = SideDiveExpectedValue(previous: "old", wholeValue: "old")
        XCTAssertFalse(SideDiveTextMatch.versions(old, old, old, unchanged))
        let composed = SideDiveExpectedValue(previous: "old", wholeValue: "\u{e9}")
        XCTAssertFalse(SideDiveTextMatch.versions(old, old, EditorRevision("e\u{301}"), composed))
        XCTAssertTrue(SideDiveTextMatch.versions(old, old, EditorRevision("\u{e9}"), composed))
    }

    func testInsertionRequiresExactSurroundingTextAndUTF16Selection() {
        let prior = EditorRevision("甲😀乙")
        let replace = SideDiveExpectedValue(previous: "甲😀乙",
            range: CFRange(location: 1, length: 2), replacement: "新")
        XCTAssertTrue(SideDiveTextMatch.versions(prior, prior, EditorRevision("甲新乙"), replace))
        XCTAssertFalse(SideDiveTextMatch.versions(prior, prior, EditorRevision("新"), replace))
        XCTAssertFalse(SideDiveTextMatch.versions(prior, prior, EditorRevision("甲新丙"), replace))
    }
}
