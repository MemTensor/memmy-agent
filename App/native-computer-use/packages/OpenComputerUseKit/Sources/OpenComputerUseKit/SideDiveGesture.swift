import AppKit
import ApplicationServices
import Carbon.HIToolbox
import IOKit.hidsystem
import Foundation

public enum SideDiveGesture {
    // The live protocol carries both signed pixel axes in one wheel
    // event. The regular page-based tool must retain its line semantics.
    static func scrollPixels(_ args: [String: Any], live: Bool) throws -> (dy: Int32, dx: Int32, flags: CGEventFlags)? {
        let pixels = args["direction"] as? String == "pixels"
        guard pixels || args["dy"] != nil || args["dx"] != nil || args["modifiers"] != nil else { return nil }
        func axis(_ key: String) -> Int32? {
            guard let n = args[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
                  let value = Int32(exactly: n.doubleValue) else { return nil }
            return value
        }
        guard live, pixels, args["pages"] == nil, args["element_index"] == nil,
              let dy = axis("dy"), let dx = axis("dx"), dy != 0 || dx != 0 else {
            throw ComputerUseError.invalidArguments("Live wheel events need two integer pixel deltas and a window point.")
        }
        if let value = args["modifiers"] {
            guard let names = value as? [String], !names.isEmpty,
                  names.allSatisfy({ modifierValues.contains($0) }) else {
                throw ComputerUseError.invalidArguments("Expected named live scroll modifiers.")
            }
        }
        let flags = try pointerModifiers(args["modifiers"], includeDeviceFlags: true)
        return (dy, dx, flags)
    }

    // The live wire command uses a two-axis pixel wheel. Translate a
    // page request once, from the visible part of this scroll area. AX
    // may advertise page actions it cannot perform. Never post both.
    static func pageWheel(direction: String, pages: Double, point: CGPoint, window: CGRect,
                          areas: [CGRect]) throws -> (dy: Int32, dx: Int32, flags: CGEventFlags) {
        guard !window.isEmpty, !window.isInfinite, window.contains(point),
              pages.isFinite, pages > 0, pages <= 6 else {
            throw ComputerUseError.invalidArguments("A page needs a visible scrolling point and a bounded distance.")
        }
        let viewport = areas.lazy.filter { !$0.isEmpty && !$0.isInfinite && $0.contains(point) }
            .map { $0.intersection(window) }
            .min { $0.width * $0.height < $1.width * $1.height } ?? window
        let vertical = direction == "up" || direction == "down"
        let extent = vertical ? viewport.height : viewport.width
        guard vertical || direction == "left" || direction == "right",
              let distance = Int32(exactly: max(1, (extent * 0.9 * pages).rounded())) else {
            throw ComputerUseError.invalidArguments("The visible page could not be measured.")
        }
        let delta = direction == "up" || direction == "left" ? distance : -distance
        return (vertical ? delta : 0, vertical ? 0 : delta, [])
    }

    static func sameToggle(_ before: ElementRecord, _ after: ElementRecord) -> Bool {
        guard before.role == kAXCheckBoxRole as String, after.role == before.role,
              let value = before.toggleState, value == after.toggleState,
              before.localFrame == after.localFrame, before.controlLabel == after.controlLabel,
              !before.controlDisabled, !after.controlDisabled else { return false }
        return before.rawActions.contains(kAXPressAction as String) && after.rawActions.contains(kAXPressAction as String)
    }

    // A retained live picture may predate a change to the video pixels.
    // Keyboard input still belongs to the exact same key window and responder.
    static func sameKeyTarget(_ before: AppSnapshot, _ after: AppSnapshot) -> Bool {
        guard before.app.pid == after.app.pid, before.targetWindowID != nil,
              before.targetWindowID == after.targetWindowID,
              before.windowBounds != nil, before.windowBounds == after.windowBounds,
              before.windowTitle == after.windowTitle,
              let first = before.targetWindowElement, let next = after.targetWindowElement,
              CFEqual(first, next),
              before.focusedTextRange?.location == after.focusedTextRange?.location,
              before.focusedTextRange?.length == after.focusedTextRange?.length,
              before.focusedTextRevision == after.focusedTextRevision else { return false }
        return SideDiveFocus.unchangedTarget(observed: before, current: after)
    }

    // Coordinates use the captured image's pixels, like the two endpoints.
    // Keep this extension out of the ordinary Computer Use tool.
    struct DragOptions {
        var via: [CGPoint] = []
        var button: MouseButtonKind = .left
        var flags: CGEventFlags = []
        var speed: SideDiveDrag.Speed?
        var pauses: [Int]?
        var isExtended: Bool { speed != nil || !via.isEmpty || button != .left || !flags.isEmpty }

        static func parse(_ args: [String: Any], live: Bool) throws -> Self {
            guard live else { return Self() }
            guard let button = MouseButtonKind(rawValue: (args["mouse_button"] ?? "left") as? String ?? "") else {
                throw ComputerUseError.invalidArguments("Invalid drag button.")
            }
            var options = Self(button: button, flags: try pointerModifiers(args["modifiers"]))
            if let value = args["_memmate_sidedive_drag_speed"] {
                guard let raw = value as? String, let speed = SideDiveDrag.Speed(rawValue: raw) else {
                    throw ComputerUseError.invalidArguments("Unexpected live drag speed.")
                }
                options.speed = speed
            }
            if let points = args["via"] {
                guard let list = points as? [[NSNumber]], (1...128).contains(list.count) else {
                    throw ComputerUseError.invalidArguments("Expected a list of intermediate drag points.")
                }
                options.via = try list.map { pair in
                    guard pair.count == 2, pair.allSatisfy({
                        CFGetTypeID($0) != CFBooleanGetTypeID() && UInt16(exactly: $0.doubleValue) != nil
                    }) else { throw ComputerUseError.invalidArguments("Invalid drag point.") }
                    return CGPoint(x: pair[0].doubleValue, y: pair[1].doubleValue)
                }
            }
            if let raw = args["_memmate_sidedive_drag_pauses"] {
                guard options.speed != nil, let values = raw as? [NSNumber],
                      values.count == options.via.count + 2 else {
                    throw ComputerUseError.invalidArguments("Drag pauses require a timed path.")
                }
                options.pauses = try values.map {
                    guard CFGetTypeID($0) != CFBooleanGetTypeID(),
                          let ms = Int(exactly: $0.doubleValue), (0...2000).contains(ms) else {
                        throw ComputerUseError.invalidArguments("Invalid drag pause.")
                    }
                    return ms
                }
                try SideDiveDrag.validate(options.pauses, count: options.via.count + 2)
            }
            return options
        }
    }

    // The command names select macOS actions, never a hard-coded physical
    // shortcut. Resolve the active user's binding at the moment of input.
    public struct SystemShortcut {
        public static let ids: [String: Int] = [
            "spotlight": 64,
            "space_left": 79,
            "space_right": 81,
        ]
        public let code: CGKeyCode
        public let flags: CGEventFlags
        static func resolve(_ name: String, bindings: [String: Any]) throws -> Self {
            guard let id = ids[name], let entry = bindings[String(id)] as? [String: Any],
                  entry["enabled"] as? Bool == true, let value = entry["value"] as? [String: Any],
                  value["type"] as? String == "standard", let args = value["parameters"] as? [NSNumber],
                  args.count == 3, args.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() }),
                  let code = CGKeyCode(exactly: args[1].doubleValue), code < 128,
                  let rawFlags = UInt64(exactly: args[2].doubleValue), rawFlags <= UInt32.max
            else { throw SideDiveInputWithheld("The requested Mac system shortcut is off or unassigned.") }
            return Self(code: code, flags: CGEventFlags(rawValue: rawFlags))
        }
        public static func current(_ name: String) throws -> Self {
            let keys = CFPreferencesCopyAppValue("AppleSymbolicHotKeys" as CFString,
                                                "com.apple.symbolichotkeys" as CFString)
            return try resolve(name, bindings: keys as? [String: Any] ?? [:])
        }

        // Posting a modified key-up alone leaves the modifier held in HID
        // state. Allocate its matching release before posting anything.
        public func events(source: CGEventSource?) throws -> (down: [CGEvent], up: [CGEvent]) {
            func edge(_ key: CGKeyCode, _ down: Bool, _ flags: CGEventFlags, modifier: Bool = false) throws -> CGEvent {
                guard let e = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down) else {
                    throw SideDiveInputWithheld("Could not construct the system shortcut.")
                }
                if modifier { e.type = .flagsChanged }
                e.flags = flags
                return e
            }
            let modifiers: [(CGEventFlags, Int)] = [
                (.maskControl, kVK_Control), (.maskAlternate, kVK_Option),
                (.maskShift, kVK_Shift), (.maskCommand, kVK_Command), (.maskSecondaryFn, kVK_Function)
            ]
            let held = modifiers.filter { flags.contains($0.0) }
            var down = [CGEvent](), up = [CGEvent]()
            var active = CGEventFlags()
            for (flag, key) in held {
                active.formUnion(flag)
                down.append(try edge(CGKeyCode(key), true, active, modifier: true))
            }
            down.append(try edge(code, true, flags))
            up.append(try edge(code, false, flags))
            for (flag, key) in held.reversed() {
                active.subtract(flag)
                up.append(try edge(CGKeyCode(key), false, active, modifier: true))
            }
            return (down, up)
        }

        func send(check: () throws -> Void, post: (CGEvent) -> Void) throws {
            let edges = try events(source: nil)
            try SideDiveGesture.deliver(down: edges.down, up: edges.up, durationMS: 0, method: "system_shortcut",
                                        check: check, post: post)
        }
    }

    static let maximumDurationMS = 2000
    static let modifierValues = ["shift", "control", "option", "command"]

    // Only events carrying both a native window number and window-local
    // coordinates may target a lone, non-key panel. A different focused
    // window, a popup or a changed frame invalidates the dispatch.
    static func matchesWindow(id: CGWindowID, bounds: CGRect, focused: CGWindowID?,
                              windows: [WindowCaptureCandidate], live: Bool,
                              accessories: [CGRect] = [], path: CGRect = .null) -> Bool {
        guard id > 0, windows.contains(where: { $0.windowID == id && $0.bounds == bounds }) else { return false }
        if let focused { return focused == id }
        guard live else { return false }
        // ScreenCaptureKit may add a window for a title-bar menu button.
        // Require its observed AX frame and exclude the entire gesture path.
        // A second document, an unknown popup or a covered point still fails.
        return windows.allSatisfy { window in
            window.windowID == id || (!path.isNull && !path.intersects(window.bounds) &&
                accessories.contains { bounds.contains($0) && $0.contains(window.bounds) })
        }
    }

    // The live MCP proxy waits synchronously for exactly one reply. A closed
    // connection interrupts the in-flight request even while the main run loop
    // is occupied. Never read the socket, and never withhold a matching up event.
    static func checkConnection(_ fd: Int32) throws {
        guard fd >= 0 else { throw CancellationError() }
        var state = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard Darwin.poll(&state, 1, 0) == 0 else { throw CancellationError() }
    }

    static func checkLiveRequest() throws {
        guard let raw = getenv("OPEN_COMPUTER_USE_LIVE_FD") else { return }
        guard let fd = Int32(String(cString: raw)) else { throw CancellationError() }
        try checkConnection(fd)
    }

    // Check for keys or buttons already down when the desktop monitor started.
    // Carbon's keyboard codes end at Up Arrow (0x7e). Quartz can report 0x7f
    // as down even on an idle machine. This bound applies only to polling.
    // The monitor still tracks every actual key event and input revision.
    package static func physicalInputHeld(
        flags: CGEventFlags = CGEventSource.flagsState(.hidSystemState),
        buttonDown: (CGMouseButton) -> Bool = { CGEventSource.buttonState(.hidSystemState, button: $0) },
        keyDown: (CGKeyCode) -> Bool = { CGEventSource.keyState(.hidSystemState, key: $0) }
    ) -> Bool {
        let modifiers: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift, .maskSecondaryFn]
        return !flags.intersection(modifiers).isEmpty ||
            [CGMouseButton.left, .right, .center].contains(where: buttonDown) ||
            (0...CGKeyCode(kVK_UpArrow)).contains(where: keyDown)
    }

    // Posting directly to a PID resets IOHIDSystem's idle timer on macOS.
    // Keep the idle check on the first edge. For a gesture in flight check
    // physical event counters on every tick, including between click pairs.
    // Read no key codes, locations or other event payloads.
    struct UserPresence {
        private static let events: [CGEventType] = [
            .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
            .otherMouseDown, .otherMouseUp, .mouseMoved, .leftMouseDragged,
            .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown,
            .keyUp, .flagsChanged, .tabletPointer, .tabletProximity,
        ]
        private static func sequence() -> UInt64 {
            events.reduce(0) { $0 + UInt64(CGEventSource.counterForEventType(.hidSystemState, eventType: $1)) }
        }
        let live: Bool
        private var first: UInt64?
        init(live: Bool = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1") {
            self.live = live
        }

        mutating func check(pid: pid_t, sequence: () -> UInt64 = { UserPresence.sequence() },
                            initial: (pid_t) throws -> Void = InputSimulation.stopIfUserIsOperatingTarget) throws {
            guard live else { return try initial(pid) }
            try SideDiveGesture.checkLiveRequest()
            let next = sequence()
            if let first {
                if next != first { throw InputSimulation.UserInputYield(dispatched: false) }
            } else {
                try initial(pid)
                guard sequence() == next else { throw InputSimulation.UserInputYield(dispatched: false) }
                first = next
            }
        }
    }

    static func duration(_ value: Any?) throws -> Int {
        guard let value else { return 0 }
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue.rounded() == number.doubleValue,
              (0...Double(maximumDurationMS)).contains(number.doubleValue) else {
            throw ComputerUseError.invalidArguments("duration_ms must be an integer from 0 through \(maximumDurationMS)")
        }
        return number.intValue
    }

    static func pointerModifiers(_ value: Any?, includeDeviceFlags: Bool = false) throws -> CGEventFlags {
        guard let value else { return [] }
        guard let names = value as? [String], names.count <= modifierValues.count else {
            throw ComputerUseError.invalidArguments("modifiers must be an array of up to four distinct modifier names")
        }
        var flags: CGEventFlags = []
        for name in names {
            let modifier: ParsedKeyPress.Modifier
            switch name.lowercased() {
            case "cmd", "command", "super", "meta": modifier = .init(flag: .maskCommand, keyCode: CGKeyCode(kVK_Command))
            case "shift": modifier = .init(flag: .maskShift, keyCode: CGKeyCode(kVK_Shift))
            case "option", "alt": modifier = .init(flag: .maskAlternate, keyCode: CGKeyCode(kVK_Option))
            case "control", "ctrl": modifier = .init(flag: .maskControl, keyCode: CGKeyCode(kVK_Control))
            default: throw ComputerUseError.invalidArguments("Invalid SideDive modifier")
            }
            guard !flags.contains(modifier.flag) else {
                throw ComputerUseError.invalidArguments("modifiers contains a duplicate modifier")
            }
            flags.insert(modifier.flag)
            if includeDeviceFlags { flags.formUnion(deviceFlags(modifier.keyCode)) }
        }
        return flags
    }

    // Opening a list item is a semantic action. A live mouse click on
    // that item must preserve the actual button and click count. Let the
    // application decide whether that gesture selects or opens the item.
    static func indexedMethod(_ method: ClickMethod, actions: [String], button: MouseButtonKind,
                              live: Bool, foreground: Bool) -> ClickMethod {
        guard live, !foreground, method == .auto, button == .left,
              actions.contains(where: { $0.caseInsensitiveCompare("AXOpen") == .orderedSame })
        else { return method }
        return .appPost
    }

    static func pointerMethod(_ method: ClickMethod, count: Int, foreground: Bool,
                              flags: CGEventFlags, durationMS: Int) throws -> ClickMethod {
        guard !flags.isEmpty || durationMS > 0 else { return method }
        guard (method == .auto || method == .appPost), !foreground, count == 1 else {
            throw ComputerUseError.invalidArguments("Modified or held clicks require a single app_post click with foreground false")
        }
        return .appPost
    }

    static func observeAfterDispatch<Value>(_ method: String?, _ observe: () throws -> Value) throws -> Value {
        do {
            return try observe()
        } catch let closed as TargetWindowUnavailable {
            throw closed
        } catch {
            throw SideDiveUnconfirmed(message: "Input was dispatched. The resulting state could not be observed. Observe the target before another action. \(error.localizedDescription)",
                                       attemptedMethod: method, dispatched: true)
        }
    }

    /// Prepare both edges before posting anything. Once down is sent the matching release
    /// always goes to the original PID, including after a window change or a user takeover.
    static func deliver(down: [CGEvent], up: [CGEvent], durationMS: Int, method: String,
                        check: () throws -> Void, post: (CGEvent) -> Void) throws {
        try Task.checkCancellation()
        try check()
        func send(_ events: [CGEvent]) {
            for event in events {
                // Events are preallocated for guaranteed cleanup. Stamp each edge at actual dispatch.
                event.timestamp = DispatchTime.now().uptimeNanoseconds
                SideDiveDispatchClock.post { post(event) }
            }
        }
        send(down)
        defer { send(up) }
        do {
            try waitForRelease(durationMS: durationMS, check: check)
        } catch let yield as InputSimulation.UserInputYield {
            throw InputSimulation.UserInputYield(dispatched: true, activeElsewhere: yield.activeElsewhere)
        } catch {
            throw SideDiveUnconfirmed(message: "The gesture was dispatched and released. Observe the app before another action. \(error.localizedDescription)",
                                       attemptedMethod: method, dispatched: true)
        }
    }

    static func bindWindowPoint(_ event: CGEvent, at point: CGPoint, local: CGPoint, id: CGWindowID) throws {
        event.location = point
        try SkyLightSPI.shared.setWindowLocation(event, point: local)
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(id))
    }

    static func click(at point: CGPoint, windowLocation: CGPoint, button: MouseButtonKind, windowID: CGWindowID,
                      flags: CGEventFlags, durationMS: Int, clickCount: Int = 1, check: () throws -> Void,
                      post: (CGEvent) -> Void) throws {
        guard clickCount > 0 else { throw ComputerUseError.invalidArguments("click_count must be positive") }
        func event(_ type: CGEventType, count: Int) throws -> CGEvent {
            guard let appKitType = NSEvent.EventType(rawValue: UInt(type.rawValue)),
                  let event = NSEvent.mouseEvent(with: appKitType, location: windowLocation,
                                                 modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(flags.rawValue)),
                                                 timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(windowID),
                                                 context: nil, eventNumber: 0, clickCount: count,
                                                 pressure: type == button.downEvent ? 1 : 0)?.cgEvent else {
                throw ComputerUseError.stateUnavailable("Could not allocate both edges of the click")
            }
            try bindWindowPoint(event, at: point, local: windowLocation, id: windowID)
            event.flags = flags
            event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.cgButton.rawValue))
            event.setIntegerValueField(.mouseEventClickState, value: Int64(count))
            return event
        }
        // Only an explicit multi-click request can emit another pair.
        // Preserve the first pair's receipt if a later preflight fails.
        for count in 1...clickCount {
            if count > 1 { Thread.sleep(forTimeInterval: 0.03) }
            do {
                try deliver(down: [event(button.downEvent, count: count)], up: [event(button.upEvent, count: count)],
                            durationMS: durationMS, method: "app_post_pointer", check: check, post: post)
            } catch let yield as InputSimulation.UserInputYield where count > 1 {
                throw InputSimulation.UserInputYield(dispatched: true, activeElsewhere: yield.activeElsewhere)
            } catch where count > 1 {
                throw SideDiveUnconfirmed(message: "A click was dispatched before the gesture stopped. Observe before another action. \(error.localizedDescription)",
                                           attemptedMethod: "app_post_pointer", dispatched: true)
            }
        }
    }

    private static func waitForRelease(durationMS: Int, check: () throws -> Void) throws {
        guard durationMS > 0 else { return }
        let deadline = ProcessInfo.processInfo.systemUptime + Double(durationMS) / 1000
        while true {
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            if remaining <= 0 { break }
            Thread.sleep(forTimeInterval: min(0.04, remaining))
            try Task.checkCancellation()
            try check()
        }
    }

    // The key parser currently supplies left modifiers. Keep the device
    // flags local to SideDive and leave ordinary Computer Use unchanged.
    private static func deviceFlags(_ code: CGKeyCode) -> CGEventFlags {
        let value: Int32
        switch Int(code) {
        case kVK_Command: value = NX_DEVICELCMDKEYMASK
        case kVK_Shift: value = NX_DEVICELSHIFTKEYMASK
        case kVK_Option: value = NX_DEVICELALTKEYMASK
        case kVK_Control: value = NX_DEVICELCTLKEYMASK
        default: return []
        }
        return CGEventFlags(rawValue: UInt64(value))
    }

    // A host PID by itself could also identify an unrelated Memmy window.
    static func livePanelMatches(environment: [String: String], targetPID: pid_t, targetID: CGWindowID,
                                 elementPID: pid_t?, windowPID: pid_t?, windowID: CGWindowID?,
                                 frontmostPID: pid_t?) -> Bool {
        guard environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
              targetPID > 0, targetID > 0, frontmostPID == targetPID,
              let host = elementPID, host > 0, host != targetPID, host == windowPID,
              let panel = windowID, panel > 0, panel != targetID else { return false }
        return environment["OPEN_COMPUTER_USE_APP_AGENT_HOST_PID"] == String(host)
            && environment["OPEN_COMPUTER_USE_SIDE_DIVE_PANEL_ID"] == String(panel)
    }

    // Only the system-wide report can be excluded. Require independent
    // agreement with the observed responder from the app or its key window.
    static func liveKeyReports<Element>(destination: Element?, app: Element?, window: Element?, system: Element?,
                                        equal: (Element, Element) -> Bool,
                                        isPanel: (Element, Element) -> Bool) -> [Element] {
        let local = [app, window].compactMap { $0 }
        guard let system else { return local }
        guard let destination, !local.isEmpty, local.allSatisfy({ equal($0, destination) }),
              !equal(system, destination), isPanel(system, destination) else { return local + [system] }
        return local
    }

    // DesktopInput.Settings.pressMilliseconds defaults to 32. The public
    // tool uses zero to request a tap, and a positive value for a hold.
    static func liveKeyDuration(_ requested: Int) throws -> Int {
        let checked = try duration(requested)
        return checked == 0 ? 32 : checked
    }

    private static func keyEdges(_ key: String, source: CGEventSource?) throws -> (down: [CGEvent], up: [CGEvent]) {
        let live = source != nil
        let parsed = try KeyPressParser.parse(key)
        func event(_ code: CGKeyCode, down: Bool, flags: CGEventFlags) throws -> CGEvent {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else {
                throw ComputerUseError.stateUnavailable("Could not allocate both edges of the key gesture")
            }
            if live && !deviceFlags(code).isEmpty { event.type = .flagsChanged }
            event.flags = flags
            return event
        }
        var downs: [CGEvent] = []
        var ups: [CGEvent] = []
        var flags: CGEventFlags = []
        for modifier in parsed.modifiers {
            guard !flags.contains(modifier.flag) else {
                throw ComputerUseError.invalidArguments("key contains a duplicate modifier")
            }
            flags.insert(modifier.flag)
            if live { flags.formUnion(deviceFlags(modifier.keyCode)) }
            downs.append(try event(modifier.keyCode, down: true, flags: flags))
        }
        downs.append(try event(parsed.keyCode, down: true, flags: flags))
        ups.append(try event(parsed.keyCode, down: false, flags: flags))
        for modifier in parsed.modifiers.reversed() {
            flags.remove(modifier.flag)
            if live { flags.subtract(deviceFlags(modifier.keyCode)) }
            ups.append(try event(modifier.keyCode, down: false, flags: flags))
        }
        return (downs, ups)
    }

    // A live shortcut stays bound to one process instance. Changing focus
    // prevents further downs but must not strand a modifier at the receiver.
    static func liveKey(_ key: String, durationMS: Int, pid: pid_t, windowID: CGWindowID,
                        frontmostPID: pid_t?, focus: SyntheticWindowFocus = .live,
                        sameProcess: () -> Bool, sameServiceAfterTap: () -> Bool = { false },
                        tapReleaseTarget: (() -> Bool)? = nil,
                        checkReleaseBoundary: () throws -> Void = {},
                        check: (_ beforeDown: Bool) throws -> Void,
                        beforePost: () throws -> Void = {}, post: (CGEvent) -> Void) throws {
        let pressMS = try liveKeyDuration(durationMS)
        guard pid > 0, windowID > 0, let frontmostPID, frontmostPID > 0 else {
            throw SideDiveInputWithheld("The keyboard destination is unavailable.")
        }
        // Keep the same private source alive through reverse-order cleanup.
        guard let source = CGEventSource(stateID: .privateState) else {
            throw SideDiveInputWithheld("A private keyboard event source is unavailable.")
        }
        defer { withExtendedLifetime(source) {} }
        let edges = try keyEdges(key, source: source)
        var sent = 0
        func sameReceiver(releasing: Bool) -> Bool {
            sameProcess() || (releasing && durationMS == 0 && sent == edges.down.count && sameServiceAfterTap())
        }
        func verify(_ beforeDown: Bool) throws {
            try Task.checkCancellation()
            guard sameReceiver(releasing: !beforeDown), focus.frontmostPID() == frontmostPID else {
                throw SideDiveInputWithheld("The keyboard destination changed.")
            }
            try check(beforeDown)
            try Task.checkCancellation()
            guard sameReceiver(releasing: !beforeDown), focus.frontmostPID() == frontmostPID else {
                throw SideDiveInputWithheld("The keyboard destination changed.")
            }
        }
        var endFocus: (() -> Void)?
        if frontmostPID != pid {
            try verify(true)
            guard let release = focus.begin(pid, windowID) else {
                throw SideDiveInputWithheld("The observed background window could not receive keyboard focus.")
            }
            endFocus = release
        }
        defer { endFocus?() }

        func send(_ event: CGEvent) {
            event.timestamp = DispatchTime.now().uptimeNanoseconds
            SideDiveDispatchClock.post { post(event) }
        }
        // An AppKit service can change its key window while processing
        // the final down. Finish a complete tap on that same service instance
        // before asking AX about its new responder. This is a key-up lease
        // only. A partial chord, a hold or any new down still needs the
        // original window binding.
        let releaseTarget = durationMS == 0 ? tapReleaseTarget : nil
        func releasePressedKeys() -> Bool {
            // The release list is in reverse order. If only modifiers
            // reached the receiver, never synthesize a main-key release.
            for event in edges.up.suffix(sent) {
                if sent == edges.down.count, let releaseTarget {
                    guard releaseTarget() else { return false }
                } else {
                    guard sameReceiver(releasing: true) else { return false }
                }
                send(event)
            }
            return true
        }
        do {
            for event in edges.down {
                try verify(true)
                // AX and service identity checks may block. Do the cheap
                // cancellation, user input and pasteboard checks last. A
                // key-up only unwinds a down already sent to this receiver.
                try beforePost()
                try Task.checkCancellation()
                send(event)
                sent += 1
            }
            try waitForRelease(durationMS: pressMS) {
                if releaseTarget == nil { try verify(false) }
            }
        } catch where sent > 0 {
            _ = releasePressedKeys()
            throw afterKeyDispatch(error)
        }
        guard releasePressedKeys() else {
            throw SideDiveUnconfirmed(message: "The keyboard destination closed after dispatch. Observe before continuing.",
                                       attemptedMethod: "app_post_keyboard", dispatched: true)
        }
        if let releaseTarget {
            // Only a freshly proven original or directly adjacent sheet
            // can settle the command. No key is posted during observation.
            do {
                guard releaseTarget() else { throw SideDiveInputWithheld("The keyboard service closed.") }
                do {
                    try verify(false)
                } catch let transition as SideDiveInputWithheld {
                    // The view service and its host can report opposite sides
                    // of an animated sheet change for several frames. Never
                    // retry the shortcut. Require the exact adjacent path even
                    // if the old key window becomes active again.
                    let deadline = ProcessInfo.processInfo.systemUptime + 0.30
                    while true {
                        try Task.checkCancellation()
                        try checkReleaseBoundary()
                        guard focus.frontmostPID() == frontmostPID, releaseTarget() else { throw transition }
                        if sameServiceAfterTap() {
                            try verify(false)
                            break
                        }
                        guard ProcessInfo.processInfo.systemUptime < deadline else { throw transition }
                        Thread.sleep(forTimeInterval: 1.0 / 30)
                    }
                }
            } catch {
                throw afterKeyDispatch(error)
            }
        }
    }

    private static func afterKeyDispatch(_ error: Error) -> Error {
        if let takeover = error as? InputSimulation.UserInputYield {
            return InputSimulation.UserInputYield(dispatched: true, activeElsewhere: takeover.activeElsewhere)
        }
        return SideDiveUnconfirmed(message: "Keyboard input was interrupted after dispatch. Observe before continuing.",
                                    attemptedMethod: "app_post_keyboard", dispatched: true)
    }
}
