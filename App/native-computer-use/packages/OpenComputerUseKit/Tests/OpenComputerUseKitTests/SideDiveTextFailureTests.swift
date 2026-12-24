import XCTest
@testable import MemmyComputerUseKit

final class SideDiveTextFailureTests: XCTestCase {
    private func metadata(_ result: ToolCallResult) -> [String: Any] {
        result.metadata?["memmyComputerUse"] as? [String: Any] ?? [:]
    }

    func testValidationFailureKeepsFreshObservationAndProvesNotSent() {
        let result = ToolCallResult(content: [.text("Observe the changed target.")], metadata: [
            "memmyComputerUse": ["stateChanged": true],
        ])
        let failure = SideDiveTextFailure.classify(ObservationChanged(toolResult: result), phase: .validation)
        let reply = failure.annotating(result)
        let native = metadata(reply)
        XCTAssertEqual(native["stateChanged"] as? Bool, true)
        XCTAssertEqual(native["textFailurePhase"] as? String, "validation")
        XCTAssertEqual(native["textFailureCode"] as? String, "observation_changed")
        XCTAssertEqual(native["textDelivery"] as? String, "not_sent")
        XCTAssertEqual(native["noActionDispatched"] as? Bool, true)
        XCTAssertNil(native["noReplay"])
        XCTAssertFalse(reply.isError)
    }

    func testReadbackFailureAfterPostingKeepsNonReplayableDelivery() {
        let reply = SideDiveDispatchClock.measure(action: "type_text", live: true) {
            SideDiveDispatchClock.post {}
            let failure = SideDiveTextFailure.classify(ComputerUseError.stateUnavailable("Private detail"), phase: .readback)
            let result = ToolCallResult(content: [], isError: true, metadata: [
                "memmyComputerUse": ["noActionDispatched": true],
            ])
            return failure.annotating(result)
        }
        let native = metadata(reply)
        XCTAssertEqual(native["textFailurePhase"] as? String, "readback")
        XCTAssertEqual(native["textFailureCode"] as? String, "readback_failed")
        XCTAssertEqual(native["textDelivery"] as? String, "sent")
        XCTAssertEqual(native["actionDispatched"] as? Bool, true)
        XCTAssertEqual(native["noReplay"] as? Bool, true)
        XCTAssertNil(native["noActionDispatched"])
        XCTAssertEqual(Set(native.keys), ["textFailurePhase", "textFailureCode", "textDelivery", "actionDispatched", "noReplay"])
    }

    func testUnclassifiedDispatchErrorDoesNotProveNothingWasSent() {
        let reply = SideDiveDispatchClock.measure(action: "type_text", live: true) {
            let failure = SideDiveTextFailure.classify(ComputerUseError.stateUnavailable("Private detail"), phase: .dispatch)
            return failure.annotating(ToolCallResult(content: [], isError: true))
        }
        let native = metadata(reply)
        XCTAssertEqual(native["textDelivery"] as? String, "unknown")
        XCTAssertEqual(native["noReplay"] as? Bool, true)
        XCTAssertNil(native["actionDispatched"])
        XCTAssertNil(native["noActionDispatched"])
    }

    func testDispatchGuardWithheldBeforeFirstEventProvesNotSent() {
        let reply = SideDiveDispatchClock.measure(action: "type_text", live: true) {
            let withheld = SideDiveInputWithheld("Focus changed.")
            let failure = SideDiveTextFailure.classify(withheld, phase: .dispatch)
            return failure.annotating(withheld.toolResult)
        }
        let native = metadata(reply)
        XCTAssertEqual(native["textFailureCode"] as? String, "input_withheld")
        XCTAssertEqual(native["textDelivery"] as? String, "not_sent")
        XCTAssertEqual(native["noActionDispatched"] as? Bool, true)
        XCTAssertNil(native["noReplay"])
    }
}
