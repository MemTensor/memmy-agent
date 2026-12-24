import Foundation

struct SideDiveInputWithheld: LocalizedError {
    let message: String

    init(_ message: String) {
        self.message = message
    }

    var errorDescription: String? { message }

    var toolResult: ToolCallResult {
        ToolCallResult(content: [.text(message)], isError: true,
                       metadata: ["memmyComputerUse": ["noActionDispatched": true]])
    }
}

struct SideDiveUnconfirmed: LocalizedError {
    let message: String
    let attemptedMethod: String?
    var dispatched = false

    var errorDescription: String? { message }

    var toolResult: ToolCallResult {
        var nativeMetadata: [String: Any] = [
            "actionAttempted": true,
            "noReplay": true,
        ]
        if let attemptedMethod { nativeMetadata["attemptedDeliveryMethod"] = attemptedMethod }
        if dispatched {
            nativeMetadata["actionDispatched"] = true
        }
        return ToolCallResult(content: [.text(message)], isError: true, metadata: ["memmyComputerUse": nativeMetadata])
    }
}

extension ToolCallResult {
    func sideDiveDispatch(_ method: String?) -> Self {
        guard sideDiveSession else { return self }
        var all = metadata ?? [:]
        var detail = all["memmyComputerUse"] as? [String: Any] ?? [:]
        detail["deliveryMethod"] = method
        detail["actionDispatched"] = true
        all["memmyComputerUse"] = detail
        return Self(content: content, isError: isError, metadata: all)
    }
}
