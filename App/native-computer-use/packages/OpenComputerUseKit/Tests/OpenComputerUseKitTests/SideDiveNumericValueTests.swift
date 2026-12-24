import AppKit
import ApplicationServices
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveNumericValueTests: XCTestCase {
    private typealias Numeric = SideDiveNumericValue

    private func control(_ value: Double = 0, index: Int = 4, maximum: Double = 10,
                         id: String = "range", writable: Bool = true) -> ElementRecord {
        let record = ElementRecord(index: index, identifier: id, element: nil,
            localFrame: CGRect(x: CGFloat(value), y: 5, width: 6, height: 16),
            role: "AXValueIndicator", rawActions: [], prettyActions: [])
        record.controlLabel = "Position"
        record.numericValue = Numeric(raw: NSNumber(value: value), minimum: NSNumber(value: -2),
                                      maximum: NSNumber(value: maximum), writable: writable)
        return record
    }

    private func snapshot(_ controls: [ElementRecord], pid: pid_t = 501, window: CGWindowID = 71) -> AppSnapshot {
        let app = RunningAppDescriptor(name: "Test", bundleIdentifier: "test.number", pid: pid, runningApplication: .current)
        return AppSnapshot(app: app, windowTitle: "Test", windowBounds: nil, targetWindowID: window,
            targetWindowLayer: 0, screenshotPNGData: nil, mode: .fixture, treeLines: [],
            focusedSummary: nil, focusedElement: nil, selectedText: nil,
            elements: Dictionary(uniqueKeysWithValues: controls.map { ($0.index, $0) }), observationNote: nil)
    }

    func testSideDiveOnlyAndNoEditorOrToggleCoercion() {
        for role in ["AXSlider", "AXValueIndicator", "AXIncrementor"] {
            XCTAssertTrue(Numeric.handles(role, live: true))
            XCTAssertFalse(Numeric.handles(role, live: false))
        }
        for role in ["AXTextField", "AXTextArea", "AXComboBox", "AXSecureTextField", "AXCheckBox", "AXRadioButton",
                     "AXScrollBar", "AXButton", "AXMenuItem", "AXProgressIndicator", "AXImage", "AXUnknown"] {
            XCTAssertFalse(Numeric.handles(role, live: true))
        }
        XCTAssertFalse(Numeric.handles(nil, live: true))
    }

    func testRequiresTypedFiniteValueAndBothBounds() {
        let zero = NSNumber(value: 0), one = NSNumber(value: 1)
        let wrong: [CFTypeRef?] = [nil, "0" as NSString, NSNumber(value: false), NSNumber(value: true),
            NSNumber(value: Double.nan), NSNumber(value: Double.infinity), NSNumber(value: -Double.infinity)]
        for value in wrong {
            XCTAssertNil(Numeric(raw: value, minimum: zero, maximum: one, writable: true))
            XCTAssertNil(Numeric(raw: zero, minimum: value, maximum: one, writable: true))
            XCTAssertNil(Numeric(raw: one, minimum: zero, maximum: value, writable: true))
        }
        XCTAssertNil(Numeric(raw: one, minimum: one, maximum: zero, writable: true))
        XCTAssertNil(Numeric(raw: zero, minimum: zero, maximum: zero, writable: true))
        XCTAssertNil(Numeric(raw: NSNumber(value: 2), minimum: zero, maximum: one, writable: true))
    }

    func testFiniteDecimalInputWithNegativeAndFractionalRanges() throws {
        let live = try XCTUnwrap(control().numericValue)
        for (s,n) in [("-2",-2.0),("0",0.0),("+1.25",1.25),("10.0",10.0),("8.125",8.125),("4e-2",0.04)] {
            let value = try XCTUnwrap(live.number(s), s)
            XCTAssertEqual(CFGetTypeID(value), CFNumberGetTypeID())
            XCTAssertEqual(value.doubleValue, n)
        }
        XCTAssertNil(control(writable: false).numericValue?.number("2"))
        XCTAssertTrue(live.rangeText.contains("-2.0...10.0"))
        XCTAssertTrue(live.rangeText.contains("writable"))
    }

    func testDoNotGuessUnitsRoundClampOrParseExpressions() throws {
        let live = try XCTUnwrap(control().numericValue)
        for value in ["", " 3", "3 ", "3\n", "3s", "3秒", "00:03", "3%", "0,3", "0x1", "true", "−1",
                      "1+1", "NaN", "-inf", "1e800", "-1e-800", "-2.1", "11", "10.0000000000000001",
                      "0.10000000000000001", String(repeating: "0", count: 65)] {
            XCTAssertNil(live.number(value), value)
        }
    }

    func testNewValueRangeRoleOrWritableStateVetoesDispatch() {
        let initial = control(1)
        XCTAssertTrue(Numeric.unchanged(initial, control(1, index: 9)))
        for fresh in [control(2), control(1, maximum: 50), control(1, id: "other"), control(1, writable: false)] {
            XCTAssertFalse(Numeric.unchanged(initial, fresh))
        }
        let disabled = control(1)
        disabled.controlDisabled = true
        XCTAssertFalse(Numeric.unchanged(initial, disabled))
        let stale = control(1)
        stale.controlLabel = "Different control"
        XCTAssertFalse(Numeric.unchanged(initial, stale))
    }

    func testTypedDispatchOnceAndNoFallbackOnFailure() throws {
        let input = try XCTUnwrap(control().numericValue?.number("4.125"))
        var issued: [Double] = []
        try Numeric.write(input) { number in
            XCTAssertEqual(CFGetTypeID(number), CFNumberGetTypeID())
            issued.append(number.doubleValue)
            return .success
        }
        XCTAssertEqual(issued, [4.125])
        XCTAssertThrowsError(try Numeric.write(input) { number in
            issued.append(number.doubleValue)
            return .cannotComplete
        }) { error in
            let failure = error as? SideDiveUnconfirmed
            XCTAssertEqual(failure?.dispatched, false)
            XCTAssertEqual(failure?.attemptedMethod, Numeric.method)
        }
        XCTAssertEqual(issued, [4.125, 4.125])
    }

    func testReadbackUsesRemappedControlNotReusedIndex() throws {
        let before = snapshot([control()])
        let after = snapshot([control(7, id: "unrelated"), control(2.5, index: 8)])
        try Numeric.verify(before, index: 4, after: after, requested: NSNumber(value: 2.5))
        XCTAssertThrowsError(try Numeric.verify(before, index: 4, after: after, requested: NSNumber(value: 7)))
    }

    func testUnconfirmedReadbackNeverConfirmsEditorOrInvitesReplay() {
        let before = snapshot([control()])
        for after in [snapshot([]), snapshot([control(1.5)], pid: 502), snapshot([control(1.5)], window: 72),
                      snapshot([control(1.5, id: "unrelated")]), snapshot([control(1.5, maximum: 40)]),
                      snapshot([control(1.5), control(1.5, index: 7)]), snapshot([control(1)]), snapshot([control()])] {
            XCTAssertThrowsError(try Numeric.verify(before, index: 4, after: after, requested: NSNumber(value: 1.5))) { error in
                let result = (error as? SideDiveUnconfirmed)?.toolResult
                let meta = result?.metadata?["memmyComputerUse"] as? [String: Any]
                XCTAssertTrue(result?.isError == true)
                XCTAssertEqual(meta?["noReplay"] as? Bool, true)
                XCTAssertEqual(meta?["actionDispatched"] as? Bool, true)
                XCTAssertNil(meta?["textEffect"])
            }
        }
    }

    func testNumericDispatchMetadataIsScopedToSideDive() {
        let key = "OPEN_COMPUTER_USE_SIDE_DIVE"
        let previous = ProcessInfo.processInfo.environment[key]
        defer {
            if let previous { setenv(key, previous, 1) } else { unsetenv(key) }
        }
        unsetenv(key)
        XCTAssertNil(ToolCallResult(content: []).sideDiveDispatch(Numeric.method).metadata)
        setenv(key, "1", 1)
        let ok = ToolCallResult(content: []).sideDiveDispatch(Numeric.method)
        let meta = ok.metadata?["memmyComputerUse"] as? [String: Any]
        XCTAssertEqual(meta?["actionDispatched"] as? Bool, true)
        XCTAssertNil(meta?["textEffect"])
    }
}
