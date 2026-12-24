
import ApplicationServices
import XCTest
import os
@testable import MemmyComputerUseKit

final class SideDiveDispatchClockTests: XCTestCase {
    private typealias Clock = SideDiveDispatchClock
    private let sent = ToolCallResult(content: [.text("ok")], metadata: [
        "memmyComputerUse": ["actionDispatched": true, "pid": 7] as [String: Any],
        "untouched": "other",
    ])

    private func time(_ result: ToolCallResult) -> [String: Any]? {
        let native = result.metadata?["memmyComputerUse"] as? [String: Any]
        return native?["liveDispatchTime"] as? [String: Any]
    }

    func testOnlyExplicitRevealOfTheDispatchedWindowIsRetained() {
        func receipt(live: Bool = true, window: Int = 15, dispatched: Bool = true,
                     reveal: Bool = true) -> Int? {
            let result = Clock.measure(action: "type_text", live: live) {
                if reveal { Clock.revealed(pid: 7, window: 15) }
                return ToolCallResult(content: [], metadata: [
                    "memmyComputerUse": ["actionDispatched": dispatched, "pid": Int32(7),
                                        "targetWindowID": UInt32(window)] as [String: Any],
                ])
            }
            let native = result.metadata?["memmyComputerUse"] as? [String: Any]
            return native?["liveRevealedWindow"] as? Int
        }
        XCTAssertEqual(receipt(), 15)
        XCTAssertNil(receipt(reveal: false))
        XCTAssertNil(receipt(live: false))
        XCTAssertNil(receipt(window: 16))
        XCTAssertNil(receipt(dispatched: false))
        XCTAssertNil(receipt(reveal: false))
    }

    func testNearestMicrosecondWithoutFloatingPointOrOverflow() {
        XCTAssertEqual(Clock.microseconds(1_499), 1)
        XCTAssertEqual(Clock.microseconds(1_500), 2)
        XCTAssertEqual(Clock.microseconds(.max), UInt64.max / 1_000 + 1)
    }

    func testFirstEdgeIsMeasuredBeforePostOnlyAndSurvivesReadback() throws {
        let clock = OSAllocatedUnfairLock(initialState: UInt64(11_001))
        let result = Clock.measure(action: "press_key", live: true, now: { clock.withLock { $0 } }) {
            clock.withLock { $0 = 12_500 }
            Clock.post { clock.withLock { $0 = 25_000 } }
            Clock.post { clock.withLock { $0 = 38_000 } }
            return sent
        }
        XCTAssertEqual(time(result)?["startUs"] as? UInt64, 11)
        XCTAssertEqual(time(result)?["issuedUs"] as? UInt64, 13)
        XCTAssertEqual(time(result)?["source"] as? String, "event_post")
        XCTAssertEqual(time(result)?["action"] as? String, "press_key")
        XCTAssertEqual(result.metadata?["untouched"] as? String, "other")
        XCTAssertEqual(result.primaryText, "ok")
        XCTAssertNoThrow(try JSONSerialization.data(withJSONObject: result.asDictionary))
    }

    func testFailedAttemptCannotSetTimeAndMissingHookUsesExplicitFallback() {
        enum Failure: Error { case beforeDelivery }
        let result = Clock.measure(action: "click", live: true, now: { 12_000 }) {
            do { try Clock.post { throw Failure.beforeDelivery } } catch {}
            XCTAssertEqual(Clock.accessibility { .failure }, .failure)
            return sent
        }
        XCTAssertEqual(time(result)?["issuedUs"] as? UInt64, 12)
        XCTAssertEqual(time(result)?["source"] as? String, "native_start")
    }

    func testNestedCallsAreIsolatedAndAXRequiresSuccess() {
        let outer = Clock.measure(action: "click", live: true, now: { 9_000 }) {
            let inner = Clock.measure(action: "set_value", live: true, now: { 11_000 }) {
                XCTAssertEqual(Clock.accessibility { .success }, .success)
                return sent
            }
            XCTAssertEqual(time(inner)?["source"] as? String, "ax_request")
            XCTAssertEqual(time(inner)?["issuedUs"] as? UInt64, 11)
            let ordinary = Clock.measure(action: "click", live: false) {
                Clock.post {}
                return sent
            }
            XCTAssertNil(time(ordinary))
            return sent
        }
        XCTAssertEqual(time(outer)?["source"] as? String, "native_start")
        XCTAssertEqual(time(outer)?["issuedUs"] as? UInt64, 9)
    }

    func testNoTimingForOrdinaryComputerUseObservationOrMissingDispatch() {
        for (name, enabled) in [("click", false), ("get_app_state", true), ("list_apps", true)] {
            let result = Clock.measure(action: name, live: enabled, now: { XCTFail("unexpected timestamp"); return 0 }) {
                Clock.post {}
                return sent
            }
            XCTAssertNil(time(result))
        }
        for result in [ToolCallResult(content: []), ToolCallResult(content: [], isError: true, metadata: sent.metadata)] {
            XCTAssertNil(time(Clock.measure(action: "scroll", live: true) { Clock.post {}; return result }))
        }
    }

    func testPrivateClickIgnoresPrimerAndRecordsOnlyTargetDown() {
        let clock = OSAllocatedUnfairLock(initialState: UInt64(10_000))
        let result = Clock.measure(action: "click", live: true, now: { clock.withLock { $0 } }) {
            let steps: [SkyClickEventStep] = [
                .init(kind: .down, pointKind: .primer, clickState: 1, phase: 1, delayAfter: 0),
                .init(kind: .up, pointKind: .primer, clickState: 1, phase: 1, delayAfter: 0),
                .init(kind: .down, pointKind: .target, clickState: 1, phase: 1, delayAfter: 0),
                .init(kind: .up, pointKind: .target, clickState: 1, phase: 1, delayAfter: 0),
            ]
            do {
                try dispatchSkyClickEvents(steps, makeEvent: { $0 }, postToPid: { _ in
                    clock.withLock { $0 += 1000 }
                }, delay: { _ in }, finish: {})
            } catch { XCTFail("unexpected dispatch error") }
            return sent
        }
        XCTAssertEqual(time(result)?["issuedUs"] as? UInt64, 12)
        XCTAssertEqual(clock.withLock { $0 }, 14_000)
    }
}
