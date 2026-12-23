import CoreFoundation
import XCTest
@testable import MemmyComputerUseKit

final class SkyDiveTextMatchTests: XCTestCase {
    private let old = EditorRevision("old")
    private let new = EditorRevision("new")
    private let expected = SkyDiveExpectedValue(previous: "old", wholeValue: "new")

    func testWholeFieldRequiresAllThreeObservedVersions() {
        XCTAssertTrue(SkyDiveTextMatch.versions(old, old, new, expected))
        XCTAssertFalse(SkyDiveTextMatch.versions(nil, old, new, expected))
        XCTAssertFalse(SkyDiveTextMatch.versions(old, nil, new, expected))
        XCTAssertFalse(SkyDiveTextMatch.versions(old, old, nil, expected))
        XCTAssertFalse(SkyDiveTextMatch.versions(old, old, new, nil))
        XCTAssertFalse(SkyDiveTextMatch.versions(old, old, old, expected))
        XCTAssertFalse(SkyDiveTextMatch.versions(new, old, new, expected))
        XCTAssertFalse(SkyDiveTextMatch.versions(old, new, new, expected))
        XCTAssertFalse(SkyDiveTextMatch.versions(old, old, new,
            SkyDiveExpectedValue(previous: "stale", wholeValue: "new")))
    }

    func testUnchangedAndSimilarTextCannotConfirmAnEdit() {
        let unchanged = SkyDiveExpectedValue(previous: "old", wholeValue: "old")
        XCTAssertFalse(SkyDiveTextMatch.versions(old, old, old, unchanged))
        let composed = SkyDiveExpectedValue(previous: "old", wholeValue: "\u{e9}")
        XCTAssertFalse(SkyDiveTextMatch.versions(old, old, EditorRevision("e\u{301}"), composed))
        XCTAssertTrue(SkyDiveTextMatch.versions(old, old, EditorRevision("\u{e9}"), composed))
    }

    func testInsertionRequiresExactSurroundingTextAndUTF16Selection() {
        let prior = EditorRevision("甲😀乙")
        let replace = SkyDiveExpectedValue(previous: "甲😀乙",
            range: CFRange(location: 1, length: 2), replacement: "新")
        XCTAssertTrue(SkyDiveTextMatch.versions(prior, prior, EditorRevision("甲新乙"), replace))
        XCTAssertFalse(SkyDiveTextMatch.versions(prior, prior, EditorRevision("新"), replace))
        XCTAssertFalse(SkyDiveTextMatch.versions(prior, prior, EditorRevision("甲新丙"), replace))
    }
}
