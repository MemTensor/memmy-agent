import AppKit
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveFileSelectionTests: XCTestCase {
    func testSingleSelectedObjectMustBeExactAcrossAllReports() {
        func exact(_ reports: [[Int]], _ selected: Bool? = true) -> Bool {
            FileSelectionPolicy.exact(5, reports: reports, selected: selected, equal: ==)
        }
        XCTAssertTrue(exact([[5]]))
        XCTAssertTrue(exact([[5],[5]], nil))
        XCTAssertFalse(exact([[5]], false))
        XCTAssertFalse(exact([]))
        XCTAssertFalse(exact([[]]))
        XCTAssertFalse(exact([[7]]))
        XCTAssertFalse(exact([[5,7]]))
        XCTAssertFalse(exact([[5],[7]]))
        XCTAssertFalse(exact([[5],[]]))
    }

    func testRejectUnboundRolesAndUnusableFrames() {
        func allowed(_ role: String? = "AXImage", enabled: Bool = true, direct: Bool = true, title: String? = "item",
                     frame: CGRect? = CGRect(x: 3,y: 4,width: 20,height: 14), actions: [String] = []) -> Bool {
            FileSelectionPolicy.eligible(role: role, enabled: enabled, direct: direct, title: title,
                frame: frame, actions: actions, window: CGRect(x: 10,y: 20,width: 220,height: 90))
        }
        for role in ["AXImage", "AXCell", "AXStaticText", "AXRow"] { XCTAssertTrue(allowed(role)) }
        for role in ["AXButton", "AXCheckBox", "AXMenuItem", "AXTextArea", "AXGroup"] { XCTAssertFalse(allowed(role)) }
        XCTAssertFalse(allowed(enabled: false))
        XCTAssertFalse(allowed(direct: false))
        XCTAssertFalse(allowed(title: nil))
        XCTAssertFalse(allowed(title: ""))
        XCTAssertFalse(allowed(actions: ["AXPress"]))
        XCTAssertFalse(allowed(frame: nil))
        XCTAssertFalse(allowed(frame: .infinite))
        XCTAssertFalse(allowed(frame: .null))
        XCTAssertFalse(allowed(frame: CGRect(x: 214,y: 5,width: 25,height: 10)))
    }

    func testOnlyALiveFileCopyCanRequestRevalidation() throws {
        let raw: [String: Any] = ["kind":"file", "selected":true]
        func parse(_ data: [String: Any], key: String = "cmd+c", hold: Int = 0,
                   live: Bool = true) throws -> SideDiveClipboard? {
            try SideDiveClipboard(data, key: key, durationMS: hold, live: live)
        }
        XCTAssertTrue(try XCTUnwrap(parse(raw)).selected)
        XCTAssertFalse(try XCTUnwrap(parse(["kind":"file"])).selected)
        XCTAssertFalse(try XCTUnwrap(parse(["kind":"file","generation":5],key:"cmd+v")).selected)
        XCTAssertFalse(FileSelectionPolicy.request(true, live: false))
        XCTAssertFalse(FileSelectionPolicy.request(1, live: true))
        XCTAssertThrowsError(try parse(raw, key:"cmd+v"))
        XCTAssertThrowsError(try parse(raw, key:"cmd+s"))
        XCTAssertThrowsError(try parse(raw, hold:1))
        XCTAssertThrowsError(try parse(raw, live:false))
        for value: Any in [false,1,"true",NSNull()] {
            XCTAssertThrowsError(try parse(["kind":"file", "selected":value]))
        }
        XCTAssertThrowsError(try parse(["kind":"file","selected":true,"generation":1]))
        XCTAssertThrowsError(try parse(["kind":"image","selected":true,"imageRegion":true]))
        XCTAssertThrowsError(try parse(["kind":"text","selected":true]))
    }

    // Inject only type declarations and counts. Nothing touches the global board.
    func testRequireOneNewGenerationOneItemAndPostDispatchRecheck() throws {
        var op = try XCTUnwrap(SideDiveClipboard(["kind":"file","selected":true], key:"cmd+c", durationMS:0, live:true))
        try op.check(count: { 15 }, types: { XCTFail(); return [] })
        try op.check(count: { 15 }, types: { XCTFail(); return [] })
        XCTAssertThrowsError(try op.check(count: { 16 }, types: { [] }))
        XCTAssertTrue(op.fileGeneration(16, count: {16}, formats: {[[.fileURL,.string]]}, authorized: {true}))
        XCTAssertFalse(op.fileGeneration(15, count: {15}, formats: {[[.fileURL]]}, authorized: {true}))
        XCTAssertFalse(op.fileGeneration(18, count: {18}, formats: {[[.fileURL]]}, authorized: {true}))
        XCTAssertFalse(op.fileGeneration(16, count: {16}, formats: {[[.fileURL]]}, authorized: {false}))
        XCTAssertFalse(op.fileGeneration(16, count: {16}, formats: {[[.fileURL],[.fileURL]]}, authorized: {true}))
        XCTAssertFalse(op.fileGeneration(16, count: {16}, formats: {[[.string]]}, authorized: {true}))
        var count=16
        XCTAssertFalse(op.fileGeneration(16, count: {count}, formats: {[[.fileURL]]}, authorized: {count+=1;return true}))
    }
}
