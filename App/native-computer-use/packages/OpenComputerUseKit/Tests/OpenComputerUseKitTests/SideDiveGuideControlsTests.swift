import XCTest
@testable import MemmyComputerUseKit

final class SideDiveGuideControlsTests: XCTestCase {
    typealias Control = SideDiveGuideControl
    let title = Control("Mac 将无法保护你的数据不被“Memmy.app”访问。", .zero)
    let final = CGRect(x: -780, y: 635, width: 192, height: 32)
    let bounds = CGRect(x: -1000, y: 0, width: 900, height: 800)
    func rect(_ index: Int) -> CGRect { CGRect(x: -420, y: 202 + 77 * index, width: 40, height: 22) }
    func controls(_ values: [Bool]) -> [Control] {
        [title, Control("允许系统与 App 保护覆盖", final, enabled: values.allSatisfy { $0 })] +
            values.enumerated().map { Control($0.element ? "撤销" : "好", rect($0.offset)) }
    }

    func testTracksOutOfOrderRowsAndUndoWithoutTreatingAcknowledgementsAsConsent() throws {
        for bits in 0..<32 {
            let values = (0..<5).map { bits & (1 << $0) != 0 }
            let observed = try XCTUnwrap(Control.visibleControls(controls(values).reversed(), isPane: false, bounds: bounds))
            XCTAssertEqual(observed.step, "review")
            XCTAssertEqual(observed.checked, values)
            XCTAssertEqual(observed.target?["y"], Int((values.firstIndex(of: false).map(rect) ?? final).minY))
        }
    }

    func testUnknownOrContradictoryStateDoesNotAdvance() {
        var items = controls([true,false,false,false,false])
        func assertNoTarget(_ sample: [Control]) {
            XCTAssertEqual(Control.visibleControls(sample, isPane: true, bounds: bounds), SideDiveGuideHint(step: "review"))
        }
        assertNoTarget(Array(items.dropLast()))
        assertNoTarget(items + [Control("OK", rect(0))])
        items[2] = Control("好", rect(0), enabled: false)
        assertNoTarget(items)
        items[2] = Control("撤销", rect(0).offsetBy(dx: -65, dy: 0))
        assertNoTarget(items)
        items[2] = Control("好", rect(0), toggle: true)
        XCTAssertEqual(Control.sheet(items, requester: true)?.checked, [true,false,false,false,false])
        items[1] = Control("允许系统与 App 保护覆盖", final, enabled: true)
        assertNoTarget(items)
    }

    func testOnlyMatchesNamedRequestAndUniqueRecentItem() {
        let scope = [Control("覆盖系统保护", final), Control("选取 App", rect(1))]
        let other = Control("允许“其他 App”覆盖系统保护吗？", .zero)
        let memmy = Control("Memmy.app", rect(0))
        XCTAssertNil(Control.visibleControls([memmy,other] + scope, isPane: true, bounds: bounds))
        XCTAssertTrue(Control.isRequest(Control.normalize("要允许\"Memmy“覆盖系统保护吗？")))
        XCTAssertFalse(Control.isRequest(Control.normalize("要允许\"MyMemmy“覆盖系统保护吗？")))
        let applicant = Control("要允许“Memmy”覆盖系统保护吗？", .zero)
        XCTAssertEqual(Control.visibleControls([applicant] + scope, isPane: false, bounds: bounds)?.step, "scope")
        XCTAssertNil(Control.visibleControls([other,memmy] + controls([true,true,false,false,false]).dropFirst(), isPane: false, bounds: bounds))
        let menu = [Control("最近请求", .zero), Control("选取 App…", final), memmy]
        XCTAssertEqual(Control.visibleControls(menu, isPane: false, bounds: bounds)?.step, "recent")
        XCTAssertEqual(Control.visibleControls(menu + [memmy], isPane: false, bounds: bounds)?.step, "browse")
        XCTAssertNil(Control.visibleControls([memmy], isPane: true, bounds: bounds))
    }

    func testHighlightsTheLeadingRowFromTextOrAccessibility() {
        let pane = CGRect(x: 0, y: -1016, width: 740, height: 886)
        let name = CGRect(x: 290, y: -584, width: 76, height: 15)
        let expected = SideDiveGuideHint(step: "existing", frame: CGRect(x: 252, y: -596, width: 280, height: 49))
        let labels = [Control("Memmy.app", name), Control("系统与 App 保护覆盖", .zero)]
        XCTAssertEqual(Control.visibleControls(labels, isPane: true, bounds: pane), expected)
        XCTAssertEqual(Control.existingRow(name: name, row: CGRect(x: 252, y: -596, width: 468, height: 49), in: pane), expected)
    }

    func testExpandsTheVisualReviewTargetAroundTheButtonLabel() {
        var items = controls([false,false,false,false,false])
        let button = rect(0).insetBy(dx: -3, dy: 0)
        items[2] = Control("好", button.insetBy(dx: 14, dy: 4))
        let observed = Control.visibleControls(items, isPane: false, bounds: bounds)
        XCTAssertEqual(observed, SideDiveGuideHint(step: "review", frame: button, checked: [false,false,false,false,false]))
    }
}
