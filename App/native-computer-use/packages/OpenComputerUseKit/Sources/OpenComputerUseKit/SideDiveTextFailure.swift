// Only fixed, content-free values in this metadata may enter diagnostics.
struct SideDiveTextFailure: Error {
    enum Phase: String { case validation, dispatch, readback }
    enum Code: String {
        case invalidArguments = "invalid_arguments"
        case observationChanged = "observation_changed"
        case targetWindowUnavailable = "target_window_unavailable"
        case targetNotFocused = "target_not_focused"
        case keyWindowMismatch = "key_window_mismatch"
        case inputWithheld = "input_withheld"
        case eventCreationFailed = "event_creation_failed"
        case receiverChanged = "receiver_changed"
        case pasteNotRead = "paste_not_read"
        case deliveryUnconfirmed = "delivery_unconfirmed"
        case readbackFailed = "readback_failed"
        case nativeError = "native_error"
    }
    enum Delivery: String { case notSent = "not_sent", sent, unknown }

    let phase: Phase
    let code: Code
    let delivery: Delivery
    let underlying: Error

    static func capture<T>(_ phase: Phase, _ operation: () throws -> T) throws -> T {
        do {
            return try operation()
        } catch let failure as Self {
            throw failure
        } catch {
            throw classify(error, phase: phase)
        }
    }

    static func classify(_ error: Error, phase: Phase) -> Self {
        let code: Code
        switch error {
        case is ObservationChanged: code = .observationChanged
        case is TargetWindowUnavailable: code = .targetWindowUnavailable
        case is SideDiveInputWithheld: code = .inputWithheld
        case ComputerUseError.invalidArguments: code = .invalidArguments
        case is SideDiveUnconfirmed: code = phase == .readback ? .readbackFailed : .deliveryUnconfirmed
        default: code = phase == .readback ? .readbackFailed : .nativeError
        }
        let delivery: Delivery
        if phase == .validation {
            delivery = .notSent
        } else if SideDiveDispatchClock.hasPostedEvent == true ||
                    (phase == .dispatch && (error as? SideDiveUnconfirmed)?.dispatched == true) {
            delivery = .sent
        } else if phase == .dispatch && error is SideDiveInputWithheld &&
                    SideDiveDispatchClock.hasPostedEvent == false {
            delivery = .notSent
        } else {
            delivery = .unknown
        }
        return Self(phase: phase, code: code, delivery: delivery, underlying: error)
    }

    func annotating(_ result: ToolCallResult) -> ToolCallResult {
        var metadata = result.metadata ?? [:]
        var native = metadata["memmyComputerUse"] as? [String: Any] ?? [:]
        native["textFailurePhase"] = phase.rawValue
        native["textFailureCode"] = code.rawValue
        native["textDelivery"] = delivery.rawValue
        if delivery == .notSent {
            native.removeValue(forKey: "actionDispatched")
            native.removeValue(forKey: "noReplay")
            native["noActionDispatched"] = true
        } else {
            native.removeValue(forKey: "noActionDispatched")
            native.removeValue(forKey: "actionDispatched")
            if delivery == .sent { native["actionDispatched"] = true }
            native["noReplay"] = true
        }
        metadata["memmyComputerUse"] = native
        return ToolCallResult(content: result.content, isError: result.isError, metadata: metadata)
    }
}
