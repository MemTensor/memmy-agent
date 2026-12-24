import Foundation
import CoreGraphics

func normalizedElementIndexArgument(_ value: Any?) -> String? {
    if let string = value as? String {
        return string.isEmpty ? nil : string
    }

    if let integer = value as? Int {
        return String(integer)
    }

    if let number = value as? NSNumber {
        if CFGetTypeID(number as CFTypeRef) == CFBooleanGetTypeID() {
            return nil
        }

        return normalizedElementIndexNumber(number.doubleValue)
    }

    if let double = value as? Double {
        return normalizedElementIndexNumber(double)
    }

    return nil
}

private func normalizedElementIndexNumber(_ value: Double) -> String? {
    guard value.isFinite, value.rounded(.towardZero) == value else {
        return nil
    }

    guard value >= Double(Int.min), value <= Double(Int.max) else {
        return nil
    }

    return String(Int(value))
}

public final class ComputerUseToolDispatcher {
    private let service: ComputerUseService

    public init(service: ComputerUseService = ComputerUseService()) {
        self.service = service
    }

    public func callTool(name: String, arguments: [String: Any]) throws -> ToolCallResult {
        guard sideDiveSession else { return try standardTool(name: name, arguments: arguments) }
        if name != "press_key" { service.discardFileSelection() }
        defer { if name == "press_key" { service.discardFileSelection() } }
        return try SideDiveInputLease.perform(action: name) {
            try dispatchTool(name: name, arguments: arguments)
        }
    }

    private func dispatchTool(name: String, arguments: [String: Any]) throws -> ToolCallResult {
        switch name {
        case "click":
            let flags = try SideDiveGesture.pointerModifiers(arguments["modifiers"])
            let duration = try SideDiveGesture.duration(arguments["duration_ms"])
            if !flags.isEmpty || duration > 0, let value = arguments["click_count"] {
                guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                      number.doubleValue == 1 else {
                    throw ComputerUseError.invalidArguments("Modified or held clicks require click_count 1")
                }
            }
            return try service.click(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                elementIndex: optionalElementIndex(in: arguments),
                x: optionalDouble("x", in: arguments),
                y: optionalDouble("y", in: arguments),
                clickCount: Int(optionalDouble("click_count", in: arguments) ?? 1),
                mouseButton: optionalString("mouse_button", in: arguments) ?? "left",
                clickMethod: try parseClickMethod(optionalString("click_method", in: arguments)),
                foreground: try optionalBool("foreground", in: arguments) ?? false,
                modifierFlags: flags,
                durationMS: duration,
                probeSelection: FileSelectionPolicy.request(arguments["_memmate_sidedive_selection"],
                    live: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1")
            )
        case "perform_secondary_action":
            return try service.performSecondaryAction(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                elementIndex: requireElementIndex(in: arguments),
                action: requireString("action", in: arguments)
            )
        case "scroll":
            let deltas = try SideDiveGesture.scrollPixels(arguments,
                live: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1")
            return try service.sideDiveScroll(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                direction: requireString("direction", in: arguments),
                elementIndex: optionalElementIndex(in: arguments),
                x: optionalDouble("x", in: arguments),
                y: optionalDouble("y", in: arguments),
                pages: optionalDouble("pages", in: arguments) ?? 1,
                pixels: deltas
            )
        case "drag":
            let options = try SideDiveGesture.DragOptions.parse(arguments,
                live: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1")
            return try service.drag(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                fromX: requireDouble("from_x", in: arguments),
                fromY: requireDouble("from_y", in: arguments),
                toX: requireDouble("to_x", in: arguments),
                toY: requireDouble("to_y", in: arguments),
                options: options
            )
        case "type_text":
            let (app, window, observation, index, text, paste) = try SideDiveTextFailure.capture(.validation) {
                let index = optionalElementIndex(in: arguments)
                if arguments["element_index"] != nil, index == nil {
                    throw ComputerUseError.invalidArguments("element_index must identify an observed element")
                }
                return (try requireString("app", in: arguments), try normalizedWindowIDArgument(arguments["window_id"]),
                        try normalizedObservationIDArgument(arguments["observation_id"]), index,
                        try requireString("text", in: arguments), try optionalBool("paste", in: arguments) ?? false)
            }
            return try service.sideDiveType(app: app, windowID: window, observationID: observation,
                                          elementIndex: index, text: text, paste: paste)
        case "press_key":
            let transfer = arguments["_memmate_sidedive_transfer"]
            if transfer != nil && (!(transfer is [String: Any]) || arguments["system_shortcut"] != nil) {
                throw ComputerUseError.invalidArguments("Invalid clipboard operation.")
            }
            if arguments["system_shortcut"] != nil {
                guard ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
                      arguments["duration_ms"] == nil, arguments["modifiers"] == nil,
                      try requireString("key", in: arguments) == "system_shortcut" else {
                    throw ComputerUseError.invalidArguments("Unexpected system shortcut.")
                }
                return try service.systemShortcut(
                    app: requireString("app", in: arguments),
                    windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                    observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                    name: requireString("system_shortcut", in: arguments))
            }
            return try service.sideDiveKey(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                key: requireString("key", in: arguments),
                durationMS: try SideDiveGesture.duration(arguments["duration_ms"]),
                transfer: transfer as? [String: Any]
            )
        case "set_value":
            return try service.sideDiveSetValue(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                elementIndex: requireElementIndex(in: arguments),
                value: requireString("value", in: arguments)
            )
        default:
            return try standardTool(name: name, arguments: arguments)
        }
    }

    private func standardTool(name: String, arguments: [String: Any]) throws -> ToolCallResult {
        switch name {
        case "list_apps":
            return service.listApps()
        case "get_app_state":
            return try service.getAppState(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                textLimit: try optionalTextLimit("text_limit", in: arguments) ?? .defaults,
                treeLimits: AccessibilityTreeLimits.defaults.replacing(
                    maxNodeCount: try optionalPositiveInt("max_tree_nodes", in: arguments),
                    maxDepth: try optionalPositiveInt("max_tree_depth", in: arguments)
                ),
                requireScreenshot: try optionalBool("require_screenshot", in: arguments) ?? false
            )
        case "click":
            return try service.click(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                elementIndex: optionalElementIndex(in: arguments),
                x: optionalDouble("x", in: arguments),
                y: optionalDouble("y", in: arguments),
                clickCount: Int(optionalDouble("click_count", in: arguments) ?? 1),
                mouseButton: optionalString("mouse_button", in: arguments) ?? "left",
                clickMethod: try parseClickMethod(optionalString("click_method", in: arguments)),
                foreground: try optionalBool("foreground", in: arguments) ?? false
            )
        case "perform_secondary_action":
            return try service.performSecondaryAction(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                elementIndex: requireElementIndex(in: arguments),
                action: requireString("action", in: arguments)
            )
        case "scroll":
            return try service.scroll(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                direction: requireString("direction", in: arguments),
                elementIndex: optionalElementIndex(in: arguments),
                x: optionalDouble("x", in: arguments),
                y: optionalDouble("y", in: arguments),
                pages: optionalDouble("pages", in: arguments) ?? 1
            )
        case "drag":
            return try service.drag(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                fromX: requireDouble("from_x", in: arguments),
                fromY: requireDouble("from_y", in: arguments),
                toX: requireDouble("to_x", in: arguments),
                toY: requireDouble("to_y", in: arguments)
            )
        case "type_text":
            return try service.typeText(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                text: requireString("text", in: arguments),
                paste: try optionalBool("paste", in: arguments) ?? false
            )
        case "press_key":
            return try service.pressKey(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                key: requireString("key", in: arguments)
            )
        case "set_value":
            return try service.setValue(
                app: requireString("app", in: arguments),
                windowID: try normalizedWindowIDArgument(arguments["window_id"]),
                observationID: try normalizedObservationIDArgument(arguments["observation_id"]),
                elementIndex: requireElementIndex(in: arguments),
                value: requireString("value", in: arguments)
            )
        default:
            throw ComputerUseError.unsupportedTool(name)
        }
    }

    public func callToolAsResult(name: String, arguments: [String: Any]) -> ToolCallResult {
        SideDiveDispatchClock.measure(action: name, live: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1") {
            resultForTool(name: name, arguments: arguments)
        }
    }

    private func resultForTool(name: String, arguments: [String: Any]) -> ToolCallResult {
        do {
            return try callTool(name: name, arguments: arguments)
        } catch let error as SideDiveTextFailure {
            return error.annotating(resultForError(error.underlying))
        } catch {
            let result = resultForError(error)
            // The input lease can refuse a call before dispatchTool is reached.
            if sideDiveSession, name == "type_text", error is SideDiveInputWithheld {
                return SideDiveTextFailure.classify(error, phase: .validation).annotating(result)
            }
            return result
        }
    }

    private func resultForError(_ failure: Error) -> ToolCallResult {
        switch failure {
        case let error as ObservationChanged: return error.toolResult
        case let error as TargetWindowUnavailable: return error.toolResult
        case let error as SideDiveInputWithheld: return error.toolResult
        case let error as SkyClickDispatchFailure where sideDiveSession:
            return SideDiveUnconfirmed(message: error.localizedDescription, attemptedMethod: "sky_click").toolResult
        case let error as AccessibilityActionUncertain where sideDiveSession:
            return SideDiveUnconfirmed(message: error.localizedDescription, attemptedMethod: "accessibility_action",
                                       dispatched: false).toolResult
        case let error as SideDiveUnconfirmed: return error.toolResult
        case let error as ComputerUseError:
            return ToolCallResult.text(error.errorDescription ?? String(describing: error), isError: error.toolResultIsError)
        default:
            let message = (failure as? LocalizedError)?.errorDescription ?? String(describing: failure)
            return ToolCallResult.text(message, isError: true)
        }
    }

    private func requireString(_ key: String, in arguments: [String: Any]) throws -> String {
        guard let value = arguments[key] as? String, !value.isEmpty else {
            throw ComputerUseError.missingArgument(key)
        }

        return value
    }

    private func optionalString(_ key: String, in arguments: [String: Any]) -> String? {
        arguments[key] as? String
    }

    private func optionalBool(_ key: String, in arguments: [String: Any]) throws -> Bool? {
        guard let value = arguments[key] else { return nil }
        guard let number = value as? NSNumber,
              CFGetTypeID(number as CFTypeRef) == CFBooleanGetTypeID() else {
            throw ComputerUseError.invalidArguments("\(key) must be a boolean")
        }
        return number.boolValue
    }

    private func optionalTextLimit(_ key: String, in arguments: [String: Any]) throws -> SnapshotTextLimit? {
        guard let value = arguments[key] else {
            return nil
        }

        if let string = value as? String {
            guard string.lowercased() == SnapshotTextLimit.maxKeyword else {
                throw ComputerUseError.invalidArguments("\(key) must be a positive integer or max")
            }
            return .max
        }

        let maxCount = try positiveInt(from: value, key: key, expectedDescription: "a positive integer or max")
        return SnapshotTextLimit(maxCount: maxCount)
    }

    private func requireElementIndex(in arguments: [String: Any]) throws -> String {
        guard let value = optionalElementIndex(in: arguments) else {
            throw ComputerUseError.missingArgument("element_index")
        }

        return value
    }

    private func optionalElementIndex(in arguments: [String: Any]) -> String? {
        normalizedElementIndexArgument(arguments["element_index"])
    }

    private func requireDouble(_ key: String, in arguments: [String: Any]) throws -> Double {
        guard let value = optionalDouble(key, in: arguments) else {
            throw ComputerUseError.missingArgument(key)
        }

        return value
    }

    private func optionalDouble(_ key: String, in arguments: [String: Any]) -> Double? {
        if let double = arguments[key] as? Double {
            return double
        }

        if let integer = arguments[key] as? Int {
            return Double(integer)
        }

        if let number = arguments[key] as? NSNumber {
            return number.doubleValue
        }

        return nil
    }

    private func optionalPositiveInt(_ key: String, in arguments: [String: Any]) throws -> Int? {
        guard let value = arguments[key] else {
            return nil
        }

        return try positiveInt(from: value, key: key, expectedDescription: "a positive integer")
    }

    private func positiveInt(from value: Any, key: String, expectedDescription: String) throws -> Int {
        if let integer = value as? Int {
            return try validatePositiveInt(integer, key: key, expectedDescription: expectedDescription)
        }

        if let double = value as? Double {
            return try validatePositiveWholeNumber(double, key: key, expectedDescription: expectedDescription)
        }

        if let number = value as? NSNumber {
            if CFGetTypeID(number as CFTypeRef) == CFBooleanGetTypeID() {
                throw ComputerUseError.invalidArguments("\(key) must be \(expectedDescription)")
            }
            return try validatePositiveWholeNumber(number.doubleValue, key: key, expectedDescription: expectedDescription)
        }

        throw ComputerUseError.invalidArguments("\(key) must be \(expectedDescription)")
    }

    private func validatePositiveWholeNumber(_ value: Double, key: String, expectedDescription: String) throws -> Int {
        guard value.isFinite, value.rounded(.towardZero) == value else {
            throw ComputerUseError.invalidArguments("\(key) must be \(expectedDescription)")
        }

        guard value >= Double(Int.min), value <= Double(Int.max) else {
            throw ComputerUseError.invalidArguments("\(key) is outside the supported integer range")
        }

        return try validatePositiveInt(Int(value), key: key, expectedDescription: expectedDescription)
    }

    private func validatePositiveInt(_ value: Int, key: String, expectedDescription: String) throws -> Int {
        guard value > 0 else {
            throw ComputerUseError.invalidArguments("\(key) must be \(expectedDescription)")
        }
        return value
    }
}

public struct OpenComputerUseCallSpec {
    public let tool: String
    public let arguments: [String: Any]

    public init(tool: String, arguments: [String: Any]) {
        self.tool = tool
        self.arguments = arguments
    }
}

public struct OpenComputerUseCallOutput {
    public let jsonObject: Any
    public let hasToolError: Bool

    public init(jsonObject: Any, hasToolError: Bool) {
        self.jsonObject = jsonObject
        self.hasToolError = hasToolError
    }

    public func jsonText() throws -> String {
        let data = try JSONSerialization.data(
            withJSONObject: jsonObject,
            options: [.prettyPrinted, .withoutEscapingSlashes]
        )
        guard let text = String(data: data, encoding: .utf8) else {
            throw ComputerUseError.message("Failed to encode call output as JSON.")
        }
        return text
    }
}

public typealias OpenComputerUseSleepHandler = (TimeInterval) -> Void

public func runOpenComputerUseCall(
    _ invocation: OpenComputerUseCallInvocation,
    service: ComputerUseService = ComputerUseService(),
    sleepHandler: OpenComputerUseSleepHandler = { Thread.sleep(forTimeInterval: $0) }
) throws -> OpenComputerUseCallOutput {
    let dispatcher = ComputerUseToolDispatcher(service: service)

    switch invocation {
    case let .single(toolName, argumentsJSON, argumentsFile):
        let arguments = try readOpenComputerUseToolArguments(
            json: argumentsJSON,
            file: argumentsFile
        )
        let result = dispatcher.callToolAsResult(name: toolName, arguments: arguments)
        return OpenComputerUseCallOutput(
            jsonObject: result.asDictionary,
            hasToolError: result.isError
        )

    case let .sequence(callsJSON, callsFile, interCallDelay):
        let calls = try readOpenComputerUseCallSequence(json: callsJSON, file: callsFile)
        var outputs: [[String: Any]] = []
        var hasToolError = false

        for (index, call) in calls.enumerated() {
            let result = dispatcher.callToolAsResult(name: call.tool, arguments: call.arguments)
            outputs.append([
                "tool": call.tool,
                "result": result.asDictionary,
            ])

            if result.isError {
                hasToolError = true
                break
            }

            if index < calls.count - 1, interCallDelay > 0 {
                sleepHandler(interCallDelay)
            }
        }

        return OpenComputerUseCallOutput(jsonObject: outputs, hasToolError: hasToolError)
    }
}

public func readOpenComputerUseToolArguments(
    json: String?,
    file: String?
) throws -> [String: Any] {
    guard let source = try readOpenComputerUseJSONSource(json: json, file: file) else {
        return [:]
    }

    let object = try decodeOpenComputerUseJSONObject(source)
    guard let arguments = object as? [String: Any] else {
        throw OpenComputerUseCLIError(message: "--args must be a JSON object", helpCommand: "call")
    }

    return arguments
}

public func readOpenComputerUseCallSequence(
    json: String?,
    file: String?
) throws -> [OpenComputerUseCallSpec] {
    guard let source = try readOpenComputerUseJSONSource(json: json, file: file) else {
        throw OpenComputerUseCLIError(message: "call sequence requires --calls or --calls-file", helpCommand: "call")
    }

    let object = try decodeOpenComputerUseJSONObject(source)
    guard let array = object as? [Any] else {
        throw OpenComputerUseCLIError(message: "--calls must be a JSON array", helpCommand: "call")
    }

    return try array.enumerated().map { index, item in
        guard let dictionary = item as? [String: Any] else {
            throw OpenComputerUseCLIError(
                message: "call sequence item #\(index + 1) must be a JSON object",
                helpCommand: "call"
            )
        }

        guard let tool = (dictionary["tool"] ?? dictionary["name"]) as? String, !tool.isEmpty else {
            throw OpenComputerUseCLIError(
                message: "call sequence item #\(index + 1) requires a non-empty tool",
                helpCommand: "call"
            )
        }

        let rawArguments = dictionary["args"] ?? dictionary["arguments"] ?? [:]
        guard let arguments = rawArguments as? [String: Any] else {
            throw OpenComputerUseCLIError(
                message: "call sequence item #\(index + 1) args must be a JSON object",
                helpCommand: "call"
            )
        }

        return OpenComputerUseCallSpec(tool: tool, arguments: arguments)
    }
}

private func readOpenComputerUseJSONSource(json: String?, file: String?) throws -> String? {
    if json != nil, file != nil {
        throw OpenComputerUseCLIError(message: "Use either inline JSON or a JSON file, not both", helpCommand: "call")
    }

    if let json {
        return json
    }

    guard let file else {
        return nil
    }

    do {
        return try String(contentsOfFile: file, encoding: .utf8)
    } catch {
        throw OpenComputerUseCLIError(
            message: "Unable to read JSON file \(file): \(error.localizedDescription)",
            helpCommand: "call"
        )
    }
}

private func decodeOpenComputerUseJSONObject(_ source: String) throws -> Any {
    guard let data = source.data(using: .utf8) else {
        throw OpenComputerUseCLIError(message: "JSON input must be UTF-8 text", helpCommand: "call")
    }

    do {
        return try JSONSerialization.jsonObject(with: data)
    } catch {
        throw OpenComputerUseCLIError(
            message: "Invalid JSON input: \(error.localizedDescription)",
            helpCommand: "call"
        )
    }
}

func normalizedWindowIDArgument(_ value: Any?) throws -> CGWindowID? {
    guard let value else { return nil }
    guard let number = value as? NSNumber, CFGetTypeID(number as CFTypeRef) != CFBooleanGetTypeID() else {
        throw ComputerUseError.invalidArguments("window_id must be a positive UInt32 integer")
    }
    let double = number.doubleValue
    guard double.isFinite, double.rounded(.towardZero) == double, double > 0, double <= Double(UInt32.max) else {
        throw ComputerUseError.invalidArguments("window_id must be a positive UInt32 integer")
    }
    return CGWindowID(double)
}

func normalizedObservationIDArgument(_ value: Any?) throws -> String? {
    guard let value else { return nil }
    guard let string = value as? String, !string.isEmpty, string.count <= 128 else {
        throw ComputerUseError.invalidArguments("observation_id must be a non-empty observation token string")
    }
    return string
}
