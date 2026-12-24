import AppKit
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveEditorTests: XCTestCase {
    func testOnlyAnObservedNativeInsertionCaretQualifiesForPartialText() {
        func accepted(_ role: String? = "AXTextArea", disabled: Bool = false, synthetic: Bool = false,
                      web: Bool = false, readable: Bool = true, selection: CFRange? = CFRange(location: 0, length: 0)) -> Bool {
            SideDiveEditor.eligible(role: role, disabled: disabled, synthetic: synthetic, web: web,
                                   readable: readable, selection: selection)
        }
        XCTAssertTrue(accepted())
        XCTAssertTrue(accepted(selection: CFRange(location: 28, length: 0)))
        XCTAssertFalse(accepted(nil))
        XCTAssertFalse(accepted("AXTextField"))
        XCTAssertFalse(accepted("AXSecureTextField"))
        XCTAssertFalse(accepted(disabled: true))
        XCTAssertFalse(accepted(synthetic: true))
        XCTAssertFalse(accepted(web: true))
        XCTAssertFalse(accepted(readable: false))
        XCTAssertFalse(accepted(selection: nil))
        XCTAssertFalse(accepted(selection: CFRange(location: -1, length: 0)))
        XCTAssertFalse(accepted(selection: CFRange(location: 8, length: 1)))
    }
}
