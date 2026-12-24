import AppKit
import ApplicationServices
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveGestureTests: XCTestCase {
    private var activeKeyboard: SyntheticWindowFocus {
        SyntheticWindowFocus(frontmostPID: { 81 }, begin: { _, _ in
            XCTFail("An active window must not acquire temporary focus")
            return nil
        })
    }

    func testClosedLiveSocketCancelsOnlyItsGesture() throws {
        var a = [Int32](repeating: -1, count: 2)
        var b = a
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &a) == 0 else { return XCTFail("socketpair") }
        defer { close(a[0]) }
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &b) == 0 else { close(a[1]); return XCTFail("socketpair") }
        defer { close(b[0]); close(b[1]) }
        try SideDiveGesture.checkConnection(a[0])
        close(a[1])
        XCTAssertThrowsError(try SideDiveGesture.checkConnection(a[0]))
        XCTAssertThrowsError(try SideDiveGesture.checkConnection(-1))
        try SideDiveGesture.checkConnection(b[0])
    }

    func testIdleDesktopIgnoresPersistentNonKeyboardState() {
        XCTAssertFalse(SideDiveGesture.physicalInputHeld(flags: [], buttonDown: { _ in false }, keyDown: { $0 == 0x7f }))
    }

    func testNonKeyboardStateCannotHideHeldKeysModifiersOrButtons() {
        for code in CGKeyCode(0)...0x7e {
            XCTAssertTrue(SideDiveGesture.physicalInputHeld(flags: [], buttonDown: { _ in false },
                                                          keyDown: { $0 == code || $0 == 0x7f }), "key \(code)")
        }
        for flag: CGEventFlags in [.maskCommand, .maskControl, .maskAlternate, .maskShift, .maskSecondaryFn] {
            XCTAssertTrue(SideDiveGesture.physicalInputHeld(flags: flag, buttonDown: { _ in false }, keyDown: { $0 == 0x7f }))
        }
        for button in [CGMouseButton.left, .right, .center] {
            XCTAssertTrue(SideDiveGesture.physicalInputHeld(flags: [], buttonDown: { $0 == button }, keyDown: { $0 == 0x7f }))
        }
    }

    func testLiveGestureUsesPhysicalCountersBetweenEdgesAndOriginalGuardInitially() throws {
        var live = SideDiveGesture.UserPresence(live: true)
        var value: UInt64 = 12
        var checked = 0
        func initial(_ pid: pid_t) { checked += 1 }
        try live.check(pid: 1, sequence: { value }, initial: initial)
        try live.check(pid: 1, sequence: { value }, initial: initial)
        XCTAssertEqual(checked, 1)
        value += 1
        XCTAssertThrowsError(try live.check(pid: 1, sequence: { value }, initial: initial))
        var standard = SideDiveGesture.UserPresence(live: false)
        try standard.check(pid: 1, sequence: { value }, initial: initial)
        try standard.check(pid: 1, sequence: { value }, initial: initial)
        XCTAssertEqual(checked, 3)
        var racing = SideDiveGesture.UserPresence(live: true)
        XCTAssertThrowsError(try racing.check(pid: 1, sequence: { value }, initial: { _ in value += 1 }))
    }

    func testStampedPointerRequiresUniqueLiveWindowWhenNoWindowIsKey() {
        let bounds = CGRect(x: 18, y: 65, width: 400, height: 200)
        func candidate(_ id: CGWindowID) -> WindowCaptureCandidate {
            WindowCaptureCandidate(windowID: id, layer: 0, bounds: bounds, title: nil, area: 80000, frontToBackIndex: 0)
        }
        func matches(_ ids: [CGWindowID], _ focused: CGWindowID?, live: Bool = true, moved: Bool = false) -> Bool {
            SideDiveGesture.matchesWindow(id: 7, bounds: moved ? bounds.offsetBy(dx: 1, dy: 0) : bounds,
                                          focused: focused, windows: ids.map(candidate), live: live)
        }
        XCTAssertTrue(matches([7], nil))
        XCTAssertTrue(matches([7, 8], 7))
        XCTAssertFalse(matches([7], nil, live: false))
        XCTAssertFalse(matches([7], 8))
        XCTAssertFalse(matches([7, 8], nil))
        XCTAssertFalse(matches([7], 7, moved: true))
        XCTAssertFalse(matches([], 7))
        XCTAssertFalse(matches([8], nil))
        let accessory = CGRect(x: 24, y: 70, width: 66, height: 20)
        let badge = WindowCaptureCandidate(windowID: 19, layer: 0, bounds: accessory, title: nil, area: 1320, frontToBackIndex: 0)
        let other = [candidate(7), badge]
        func accepts(_ path: CGRect, _ observed: [CGRect]) -> Bool {
            SideDiveGesture.matchesWindow(id: 7, bounds: bounds, focused: nil, windows: other, live: true,
                                          accessories: observed, path: path)
        }
        let inside = CGRect(x: 58, y: 160, width: 1, height: 1)
        XCTAssertTrue(accepts(inside, [accessory]))
        XCTAssertFalse(accepts(inside, []))
        XCTAssertFalse(accepts(accessory, [accessory]))
        XCTAssertFalse(accepts(inside.union(accessory), [accessory]))
    }

    func testVisibleTextRespectsUTF16AndBounds() {
        let body = "前🙂" + String(repeating: "页", count: 4096) + "后"
        let text = ElementRecord.visibleExcerpt(body, range: CFRange(location: 3, length: 4096))
        XCTAssertEqual(text?.start, 3)
        XCTAssertEqual(text?.end, 4099)
        XCTAssertEqual(text?.excerpt, String(repeating: "页", count: 1536))
        for r in [CFRange(location: -1, length: 1), CFRange(location: 0, length: 0),
                  CFRange(location: 1, length: .max), CFRange(location: .max, length: 1)] {
            XCTAssertNil(ElementRecord.visibleExcerpt(body, range: r))
        }
    }

    func testLivePagesUseInnermostVisibleViewportAndSignedAxes() throws {
        let window = CGRect(x: 0, y: 0, width: 500, height: 400)
        let outer = CGRect(x: 0, y: 20, width: 500, height: 380)
        let inner = CGRect(x: 50, y: 200, width: 400, height: 900)
        func wheel(_ direction: String, _ x: Double = 250, _ y: Double = 300, _ pages: Double = 1)
            throws -> (dy: Int32, dx: Int32, flags: CGEventFlags) {
            try SideDiveGesture.pageWheel(direction: direction, pages: pages, point: CGPoint(x: x, y: y),
                                           window: window, areas: [inner, outer])
        }
        XCTAssertEqual(try wheel("down").dy, -180)
        XCTAssertEqual(try wheel("down").dx, 0)
        XCTAssertEqual(try wheel("up", 200, 250, 0.5).dy, 90)
        XCTAssertEqual(try wheel("up", 30, 20).dy, 342)
        XCTAssertEqual(try wheel("left", 30, 10).dx, 450)
        XCTAssertEqual(try wheel("right").dx, -360)
        XCTAssertEqual(try wheel("right").dy, 0)
        XCTAssertTrue(try wheel("down").flags.isEmpty)
        XCTAssertThrowsError(try wheel("wrong"))
        XCTAssertThrowsError(try wheel("left", 500))
        XCTAssertThrowsError(try wheel("up", 200, 250, 0))
        XCTAssertThrowsError(try wheel("up", 200, 250, .infinity))
        XCTAssertThrowsError(try wheel("down", 200, 250, 6.1))
    }

    func testLiveWheelBindsSignedPixelAxesToOneWindow() throws {
        let args: [String: Any] = ["direction": "pixels", "dy": -107, "dx": 29]
        let delta = try XCTUnwrap(SideDiveGesture.scrollPixels(args, live: true))
        let point = CGPoint(x: -148, y: 193)
        let bounds = CGRect(x: -300, y: 90, width: 200, height: 200)
        let event = try InputSimulation.windowWheel(at: point, direction: "pixels", pages: 1,
                                                    id: 21, bounds: bounds, pixels: delta)
        let wheel = try XCTUnwrap(NSEvent(cgEvent: event))
        XCTAssertEqual(wheel.windowNumber, 21)
        XCTAssertEqual(event.location, point)
        XCTAssertTrue(wheel.hasPreciseScrollingDeltas)
        XCTAssertEqual(wheel.scrollingDeltaY, -107)
        XCTAssertEqual(wheel.scrollingDeltaX, 29)
        XCTAssertThrowsError(try SideDiveGesture.scrollPixels(args, live: false))
        XCTAssertNil(try SideDiveGesture.scrollPixels(["direction": "down", "pages": 2], live: true))
        for bad: [String: Any] in [["dx": true], ["dy": 0.1], ["dx": Int64.max], ["dx": 0, "dy": 0],
                                    ["direction": "up"], ["pages": 1], ["element_index": 1]] {
            XCTAssertThrowsError(try SideDiveGesture.scrollPixels(args.merging(bad) { _, rhs in rhs }, live: true))
        }
        XCTAssertThrowsError(try SideDiveGesture.scrollPixels(["direction": "pixels", "dy": 1], live: true))
    }

    func testHeldWheelModifiersAreLocalToOneLivePixelEvent() throws {
        let point = CGPoint(x: -130, y: 150)
        let bounds = CGRect(x: -260, y: 80, width: 170, height: 150)
        let base: [String: Any] = ["direction": "pixels", "dy": -63, "dx": 17]
        let variants: [([String], UInt64)] = [
            (["command"], 0x100008), (["shift"], 0x20002), (["option"], 0x80020),
            (["control"], 0x40001), (["command", "shift", "option", "control"], 0x1e002b),
        ]
        for (index, variant) in variants.enumerated() {
            let (names, mask) = variant
            let target = CGWindowID(21 + index)
            var args = base
            args["modifiers"] = names
            let pixels = try XCTUnwrap(SideDiveGesture.scrollPixels(args, live: true))
            XCTAssertEqual(pixels.flags.rawValue, mask)
            let event = try InputSimulation.windowWheel(at: point, direction: "pixels", pages: 1,
                                                        id: target, bounds: bounds, pixels: pixels)
            XCTAssertEqual(event.flags.rawValue, mask)
            XCTAssertEqual(event.type, .scrollWheel)
            XCTAssertEqual(event.location, point)
            // The mouse-only CG fields read zero on wheel events. Verify the actual
            // AppKit wheel, including its routed window, flags and both pixel axes.
            let wheel = try XCTUnwrap(NSEvent(cgEvent: event))
            XCTAssertEqual(wheel.windowNumber, Int(target))
            XCTAssertEqual(UInt64(wheel.modifierFlags.rawValue), mask)
            XCTAssertTrue(wheel.hasPreciseScrollingDeltas)
            XCTAssertEqual(wheel.scrollingDeltaY, -63)
            XCTAssertEqual(wheel.scrollingDeltaX, 17)
            XCTAssertThrowsError(try SideDiveGesture.scrollPixels(args, live: false))
        }
        let plain = try XCTUnwrap(SideDiveGesture.scrollPixels(base, live: true))
        XCTAssertEqual(plain.flags, [])
        for invalid: Any in [["shift", "shift"], ["fn"], ["alt"], [String](), true, "command"] as [Any] {
            var bad = base
            bad["modifiers"] = invalid
            XCTAssertThrowsError(try SideDiveGesture.scrollPixels(bad, live: true))
        }
        let page: [String: Any] = ["direction": "right", "pages": 1, "modifiers": ["shift"]]
        XCTAssertThrowsError(try SideDiveGesture.scrollPixels(page, live: true))
        XCTAssertThrowsError(try SideDiveGesture.scrollPixels(page, live: false))
    }

    func testToggleRequiresSameStateLabelFrameAndEnabledAction() {
        func make(_ value: Int?, label: String = "Toggle", x: Int = 0, disabled: Bool = false) -> ElementRecord {
            let record = ElementRecord(index: 4, identifier: nil, element: nil,
                localFrame: CGRect(x: x, y: 40, width: 80, height: 30), role: "AXCheckBox",
                rawActions: [kAXPressAction as String], prettyActions: [])
            record.toggleState = value
            record.controlLabel = label
            record.controlDisabled = disabled
            return record
        }
        XCTAssertTrue(SideDiveGesture.sameToggle(make(0), make(0)))
        XCTAssertFalse(SideDiveGesture.sameToggle(make(nil), make(nil)))
        for other in [make(nil), make(0), make(2), make(1, label: "Rename"), make(1, x: 2), make(1, disabled: true)] {
            XCTAssertFalse(SideDiveGesture.sameToggle(make(1), other))
        }
    }

    func testLiveFocusUsesOnlyCurrentReportedNonProtectedAXRecord() throws {
        // Offline identity handles. No AX queries, window capture or input.
        let root = AXUIElementCreateApplication(getpid())
        let child = AXUIElementCreateApplication(Int32.max)
        let app = RunningAppDescriptor(name: "Test", bundleIdentifier: "test.fixture", pid: 42,
                                       runningApplication: NSRunningApplication.current)
        func build(_ role: String = "AXCheckBox", window: CGWindowID? = 8, index: Int = 4,
                   element: AXUIElement? = nil, allowed: Bool = true, synthetic: Bool = false,
                   mode: SnapshotMode = .accessibility) -> AppSnapshot {
            let focus = role == "AXWindow" ? root : child
            let record = ElementRecord(index: index, identifier: "private-id", element: element ?? focus,
                localFrame: CGRect(x: 4, y: 5, width: 60, height: 30), role: role, rawActions: [], prettyActions: [],
                isSyntheticText: synthetic)
            record.mayReportFocus = allowed
            record.controlLabel = "private-caption"
            var view = AppSnapshot(app: app, windowTitle: "private-title", windowBounds: nil,
                targetWindowID: window, targetWindowLayer: 0, screenshotPNGData: nil, mode: mode,
                treeLines: [], focusedSummary: "private-summary", focusedElement: focus,
                selectedText: "private-selection", elements: [4: record], observationNote: nil)
            view.focusedElementIndex = 4
            view.targetWindowElement = root
            view.observationID = "new-observation"
            return view
        }
        let controls = ["4": ["role": "AXCheckBox", "title": "private-label"]]
        let proof = try XCTUnwrap(build().liveFocusMetadata(controls: controls))
        XCTAssertEqual(Set(proof.keys), ["index", "role", "pid", "targetWindowID", "observationID"])
        XCTAssertEqual(proof["role"] as? String, "AXCheckBox")
        XCTAssertEqual(proof["index"] as? String, "4")
        XCTAssertEqual(proof["pid"] as? Int, 42)
        XCTAssertEqual(proof["targetWindowID"] as? Int, 8)
        XCTAssertEqual(proof["observationID"] as? String, "new-observation")
        XCTAssertFalse(String(describing: proof).contains("private-"))
        XCTAssertEqual(build("AXWindow").liveFocusMetadata(controls: ["4": ["role": "AXWindow"]])?["role"] as? String, "AXWindow")
        XCTAssertNil(build("AXSecureTextField").liveFocusMetadata(controls: ["4": ["role": "AXSecureTextField"]]))
        XCTAssertNil(build("AXTextField", allowed: false).liveFocusMetadata(controls: ["4": ["role": "AXTextField"]]))
        XCTAssertNil(build().liveFocusMetadata(controls: [:]))
        XCTAssertNil(build().liveFocusMetadata(controls: ["4": ["role": "AXButton"]]))
        for view in [build(window: nil), build(window: 0), build(index: 3), build(element: root),
                     build(allowed: false), build(synthetic: true), build(mode: .fixture)] {
            XCTAssertNil(view.liveFocusMetadata(controls: controls))
        }
        var previous = build()
        previous.focusedElementIndex = 2
        previous.actionElementIndexRemapping = [2: 4]
        XCTAssertNil(previous.liveFocusMetadata(controls: controls))
        var guessed = build()
        guessed.usesSelfReportedTextFocus = true
        XCTAssertNil(guessed.liveFocusMetadata(controls: controls))
        var unbound = build()
        unbound.observationID = nil
        XCTAssertNil(unbound.liveFocusMetadata(controls: controls))
        var detached = build()
        detached.targetWindowElement = nil
        XCTAssertNil(detached.liveFocusMetadata(controls: controls))
    }

    func testLiveKeyTargetMayRepaintButCannotMoveOrChangeFocus() {
        let app = RunningAppDescriptor(name: "Native", bundleIdentifier: "test.native", pid: 500,
                                      runningApplication: NSRunningApplication.current)
        let window = AXUIElementCreateApplication(getpid())
        let field = AXUIElementCreateSystemWide()
        func snapshot(_ root: AXUIElement? = window, focus: AXUIElement? = nil, x: Int = 0,
                      title: String = "Document", id: CGWindowID = 101, image: UInt8 = 1) -> AppSnapshot {
            var result = AppSnapshot(app: app, windowTitle: title,
                windowBounds: CGRect(x: x, y: 20, width: 500, height: 360), targetWindowID: id,
                targetWindowLayer: 0, screenshotPNGData: Data([image]), mode: .accessibility,
                treeLines: [], focusedSummary: nil, focusedElement: focus, selectedText: nil,
                elements: [:], observationNote: nil)
            result.targetWindowElement = root
            return result
        }
        let prior = snapshot()
        XCTAssertTrue(SideDiveGesture.sameKeyTarget(prior, snapshot(image: 2)))
        for next in [snapshot(nil), snapshot(field), snapshot(focus: field), snapshot(x: 1),
                     snapshot(title: "Other"), snapshot(id: 102)] {
            XCTAssertFalse(SideDiveGesture.sameKeyTarget(prior, next))
        }
        let focused = snapshot(focus: field)
        XCTAssertTrue(SideDiveGesture.sameKeyTarget(focused, snapshot(focus: field)))
        var selected = focused
        selected.focusedTextRange = CFRange(location: 2, length: 1)
        XCTAssertFalse(SideDiveGesture.sameKeyTarget(focused, selected))
        XCTAssertFalse(SideDiveGesture.sameKeyTarget(selected, focused))
    }

    func testOrderedDragPathHasOneDownAndOneReleaseEvenOnTakeover() throws {
        let bounds = CGRect(x: 30, y: 100, width: 100, height: 60)
        let start = CGPoint(x: 40, y: 120), bend = CGPoint(x: 100, y: 120), end = CGPoint(x: 100, y: 150)
        for button in [MouseButtonKind.left, .right, .middle] {
            let options = SideDiveGesture.DragOptions(via: [bend], button: button, flags: .maskShift)
            var events: [CGEvent] = []
            try InputSimulation.windowDrag(from: start, to: end, id: 19, bounds: bounds, options: options,
                check: {}, post: { events.append($0) })
            XCTAssertEqual(events.first?.type, button.downEvent)
            XCTAssertEqual(events.last?.type, button.upEvent)
            XCTAssertEqual(events.last?.location, end)
            XCTAssertEqual(events.filter { $0.location == bend }.count, 1)
            XCTAssertTrue(events.allSatisfy { $0.location.y == start.y || $0.location.x == end.x })
            XCTAssertTrue(events.allSatisfy { $0.flags.contains(.maskShift) })
            XCTAssertTrue(events.allSatisfy { $0.getIntegerValueField(.mouseEventButtonNumber) == Int64(button.cgButton.rawValue) })
            XCTAssertTrue(events.dropFirst().dropLast().allSatisfy {
                $0.type == (button == .left ? .leftMouseDragged : button == .right ? .rightMouseDragged : .otherMouseDragged)
            })
            events.removeAll()
            XCTAssertThrowsError(try InputSimulation.windowDrag(from: start, to: end, id: 19, bounds: bounds,
                options: options, check: {
                    if events.last?.location == bend { throw InputSimulation.UserInputYield(dispatched: false) }
                }, post: { events.append($0) }))
            XCTAssertEqual(events.last?.type, button.upEvent)
            XCTAssertEqual(events.last?.location, bend)
            XCTAssertFalse(events.contains { $0.location == end })
        }
        XCTAssertThrowsError(try InputSimulation.windowDrag(from: start, to: end, id: 19, bounds: bounds,
            options: .init(via: [bend, CGPoint(x: 170, y: 120)]), check: {}, post: { _ in XCTFail("early event") }))
    }

    func testSystemShortcutUsesLocalBindingAndNeverReplaysDisabledOrUnknownKeys() throws {
        typealias Shortcut = SideDiveGesture.SystemShortcut
        XCTAssertEqual(Shortcut.ids, ["spotlight": 64, "space_left": 79, "space_right": 81])
        let bindings: [String: Any] = ["64": ["enabled": true,
            "value": ["type": "standard", "parameters": [65535, 49, 1048576]]]]
        let binding = try Shortcut.resolve("spotlight", bindings: bindings)
        XCTAssertEqual(binding.code, 49)
        XCTAssertEqual(binding.flags, .maskCommand)
        for name in ["help", "spotlight_window", "SPOTLIGHT", "command+space", "64"] {
            XCTAssertThrowsError(try Shortcut.resolve(name, bindings: bindings))
        }
        for entry in [["enabled": false, "value": ["type": "standard", "parameters": [65535, 49, 1048576]]],
                      ["enabled": true, "value": ["type": "standard", "parameters": [65535, 65535, 0]]]] {
            XCTAssertThrowsError(try Shortcut.resolve("spotlight", bindings: ["64": entry]))
        }
        var posted = [CGEvent]()
        XCTAssertThrowsError(try binding.send(check: { throw CancellationError() }, post: { posted.append($0) }))
        XCTAssertTrue(posted.isEmpty)
        try binding.send(check: {}, post: { posted.append($0) })
        XCTAssertEqual(posted.map { $0.type }, [.flagsChanged, .keyDown, .keyUp, .flagsChanged])
        XCTAssertEqual(posted.map { $0.getIntegerValueField(.keyboardEventKeycode) }, [55, 49, 49, 55])
        XCTAssertEqual(posted.map { $0.flags }, [.maskCommand, .maskCommand, .maskCommand, []])
        let custom = Shortcut(code: 22, flags: [.maskControl, .maskAlternate, .maskShift])
        let sequence = try custom.events(source: nil)
        XCTAssertEqual(sequence.down.count, 4)
        XCTAssertEqual(sequence.up.map { $0.getIntegerValueField(.keyboardEventKeycode) }, [22, 56, 58, 59])
        XCTAssertEqual(sequence.up.last?.flags, [])
        let plain = try Shortcut(code: 96, flags: []).events(source: nil)
        XCTAssertEqual(plain.down.map { $0.type }, [.keyDown])
        XCTAssertEqual(plain.up.map { $0.type }, [.keyUp])
    }

    func testDragPathArgumentsAndLiveBoundary() throws {
        let args: [String: Any] = ["mouse_button": "middle", "via": [[24, 50], [10, 20]], "modifiers": ["option"]]
        let real = try SideDiveGesture.DragOptions.parse(args, live: true)
        XCTAssertEqual(real.via, [CGPoint(x: 24, y: 50), CGPoint(x: 10, y: 20)])
        XCTAssertTrue(real.flags.contains(.maskAlternate))
        XCTAssertEqual(real.button, .middle)
        XCTAssertFalse(try SideDiveGesture.DragOptions.parse(args, live: false).isExtended)
        for bad in [[], [[true, false]], [[-1, 20]], [[1.5, 1]], [[1, 2, 3]], [[0, 70000]]] as [Any] {
            XCTAssertThrowsError(try SideDiveGesture.DragOptions.parse(["via": bad], live: true))
        }
    }

    func testLiveClickOnOpenableItemPreservesPointerSemantics() {
        let actions = ["AXOpen", "AXShowMenu"]
        func resolve(_ method: ClickMethod = .auto, _ names: [String] = ["AXOpen", "AXShowMenu"],
                     _ button: MouseButtonKind = .left, live: Bool = true, foreground: Bool = false) -> ClickMethod {
            SideDiveGesture.indexedMethod(method, actions: names, button: button, live: live, foreground: foreground)
        }
        XCTAssertEqual(resolve(), .appPost)
        XCTAssertEqual(resolve(.auto, ["AXPress", "axopen"]), .appPost)
        XCTAssertEqual(resolve(.auto, ["AXPress"]), .auto)
        XCTAssertEqual(resolve(.auto, ["AXConfirm"]), .auto)
        XCTAssertEqual(resolve(.auto, []), .auto)
        XCTAssertEqual(resolve(.auto, actions, .right), .auto)
        XCTAssertEqual(resolve(.auto, actions, .middle), .auto)
        XCTAssertEqual(resolve(live: false), .auto)
        XCTAssertEqual(resolve(foreground: true), .auto)
        for method in [ClickMethod.skyClick, .appPost, .global, .accessibility] {
            XCTAssertEqual(resolve(method), method)
        }
    }

    func testLivePanelNeedsExactHostAndWindowWhileTheTargetStaysInFront() {
        let env = ["OPEN_COMPUTER_USE_SIDE_DIVE": "1", "OPEN_COMPUTER_USE_APP_AGENT_HOST_PID": "82",
                   "OPEN_COMPUTER_USE_SIDE_DIVE_PANEL_ID": "21"]
        func match(_ element: pid_t? = 82, _ owner: pid_t? = 82, _ window: CGWindowID? = 21,
                   target: pid_t = 81, targetID: CGWindowID = 7, front: pid_t? = 81,
                   environment: [String: String]? = nil) -> Bool {
            SideDiveGesture.livePanelMatches(environment: environment ?? env, targetPID: target,
                targetID: targetID, elementPID: element, windowPID: owner, windowID: window, frontmostPID: front)
        }
        XCTAssertTrue(match())
        for owner: pid_t? in [nil, 0, -1, 81, 83] {
            XCTAssertFalse(match(owner))
            XCTAssertFalse(match(82, owner))
            XCTAssertFalse(match(owner, owner))
        }
        for id: CGWindowID? in [nil, 0, 7, 20, 22, CGWindowID.max] {
            XCTAssertFalse(match(82, 82, id))
        }
        for front: pid_t? in [nil, 0, 82, 83] { XCTAssertFalse(match(front: front)) }
        XCTAssertFalse(match(target: 82, front: 82))
        XCTAssertFalse(match(targetID: 21))
        XCTAssertFalse(match(target: 0, front: 0))
        XCTAssertFalse(match(targetID: 0))
        for key in env.keys {
            var candidate = env
            candidate.removeValue(forKey: key)
            XCTAssertFalse(match(environment: candidate))
            for invalid in ["", "0", "-1", " 82", "021", "21.0", "4294967296", "invalid"] {
                candidate[key] = invalid
                XCTAssertFalse(match(environment: candidate))
            }
        }
    }

    func testLivePanelDropsOnlyTheConflictingSystemReportWhenLocalFocusAgrees() {
        for (app, window, expected): (String?, String?, [String]) in [
            ("target", nil, ["target"]), (nil, "target", ["target"]),
            ("target", "target", ["target", "target"])
        ] {
            var checks = 0
            let result = SideDiveGesture.liveKeyReports(destination: "target", app: app, window: window,
                system: "panel", equal: ==) { system, responder in
                    checks += 1
                    return system == "panel" && responder == "target"
                }
            XCTAssertEqual(checks, 1)
            XCTAssertEqual(result, expected)
            let unrelated = SideDiveGesture.liveKeyReports(destination: "target", app: app, window: window,
                system: "other", equal: ==) { _, _ in false }
            XCTAssertEqual(unrelated, expected + ["other"])
        }
    }

    func testLivePanelNeverSubstitutesForLocalFocusOrSilencesOtherReports() {
        for (target, app, window, system): (String?, String?, String?, String?) in [
            (nil, "target", "target", "panel"), (nil, nil, nil, "panel"), ("target", nil, nil, "panel"),
            ("target", "other", nil, "panel"), ("target", "target", "other", "panel"),
            ("target", "other", "target", "panel"), ("target", "panel", "target", "panel"),
            ("target", "target", "panel", "target"), ("target", "target", nil, nil),
            ("target", nil, nil, "target"), ("target", "target", "target", "target")
        ] {
            let result = SideDiveGesture.liveKeyReports(destination: target, app: app, window: window,
                system: system, equal: ==) { _, _ in
                    XCTFail("Panel identity cannot stand in for the observed app or window responder.")
                    return true
                }
            XCTAssertEqual(result, [app, window, system].compactMap { $0 })
        }
    }

    func testLiveSpaceAndReturnUseBalancedOrdinaryKeys() throws {
        for (name, code) in [("space", 49), ("return", 36), ("enter", 36), ("right", 124)] {
            var received: [CGEvent] = []
            var phases: [Bool] = []
            try SideDiveGesture.liveKey(name, durationMS: 0, pid: 81, windowID: 7, frontmostPID: 81,
                focus: activeKeyboard, sameProcess: { true }, check: { phases.append($0) },
                post: { received.append($0) })
            XCTAssertEqual(phases.first, true)
            XCTAssertEqual(phases.last, false)
            XCTAssertEqual(received.map(\.type), [.keyDown, .keyUp])
            XCTAssertEqual(received.map { Int($0.getIntegerValueField(.keyboardEventKeycode)) }, [code, code])
            XCTAssertTrue(received.allSatisfy { $0.flags.isEmpty })
        }
    }

    func testLiveTapUsesPrivateSourceForMainKeyAndModifiers() throws {
        for (key, count) in [("space", 2), ("cmd+space", 4)] {
            var received: [CGEvent] = []
            try SideDiveGesture.liveKey(key, durationMS: 0, pid: 81, windowID: 7, frontmostPID: 81,
                focus: activeKeyboard, sameProcess: { true }, check: { _ in },
                post: { received.append($0) })
            XCTAssertEqual(received.count, count)
            // Private is a creation option. Quartz assigns a distinct state
            // table ID to the source and records that ID on every event.
            let states = Set(received.map { Int32(truncatingIfNeeded: $0.getIntegerValueField(.eventSourceStateID)) })
            XCTAssertEqual(states.count, 1)
            XCTAssertFalse(states.contains(CGEventSourceStateID.combinedSessionState.rawValue))
            XCTAssertFalse(states.contains(CGEventSourceStateID.hidSystemState.rawValue))
            let down = try XCTUnwrap(received.first { $0.type == .keyDown })
            let up = try XCTUnwrap(received.first { $0.type == .keyUp })
            XCTAssertGreaterThanOrEqual(up.timestamp, down.timestamp + 32_000_000)
        }
    }

    func testLiveDurationDefaultsOnlyForTapsAndRejectsOutOfRangeBeforeDispatch() throws {
        XCTAssertEqual(try SideDiveGesture.liveKeyDuration(0), 32)
        for hold in [1, 31, 32, 33, 2000] {
            XCTAssertEqual(try SideDiveGesture.liveKeyDuration(hold), hold)
        }
        for invalid in [-1, 2001, Int.min, Int.max] {
            XCTAssertThrowsError(try SideDiveGesture.liveKey("space", durationMS: invalid,
                pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard, sameProcess: { true },
                check: { _ in XCTFail("Invalid hold reached target verification") },
                post: { _ in XCTFail("Invalid hold posted a key") }))
        }
    }

    func testLiveTakeoverBeforeAndDuringDefaultPressReportsOnlyDeliveredEdges() {
        for stopBeforeDown in [true, false] {
            var received: [CGEvent] = []
            XCTAssertThrowsError(try SideDiveGesture.liveKey("space", durationMS: 0,
                pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard, sameProcess: { true },
                check: { beforeDown in
                    if beforeDown == stopBeforeDown { throw InputSimulation.UserInputYield(dispatched: false) }
                }, post: { received.append($0) })) { error in
                XCTAssertEqual((error as? InputSimulation.UserInputYield)?.dispatched, !stopBeforeDown)
            }
            XCTAssertEqual(received.map(\.type), stopBeforeDown ? [] : [.keyDown, .keyUp])
        }
    }

    func testLivePressHasNoFurtherDownAfterTheResponderCanChange() throws {
        var downChecks = 0
        var releasing = false
        var events: [CGEventType] = []
        try SideDiveGesture.liveKey("cmd+2", durationMS: 0, pid: 81, windowID: 7,
            frontmostPID: 81, focus: activeKeyboard, sameProcess: { true },
            check: { beforeDown in
                if beforeDown {
                    XCTAssertFalse(releasing)
                    downChecks += 1
                } else {
                    XCTAssertEqual(downChecks, 2)
                    releasing = true
                }
            }, post: { event in
                if releasing { XCTAssertNotEqual(event.type, .keyDown) }
                events.append(event.type)
            })
        XCTAssertTrue(releasing)
        XCTAssertEqual(events, [.flagsChanged, .keyDown, .keyUp, .flagsChanged])
    }

    func testLiveShortcutUsesDeviceFlagsAndReleasesModifiersInReverseOrder() throws {
        var received: [CGEvent] = []
        try SideDiveGesture.liveKey("cmd+shift+option+ctrl+a", durationMS: 0,
            pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard,
            sameProcess: { true }, check: { _ in }, post: { received.append($0) })
        XCTAssertEqual(received.map { $0.getIntegerValueField(.keyboardEventKeycode) },
                       [55, 56, 58, 59, 0, 0, 59, 58, 56, 55])
        XCTAssertEqual(received.map { $0.flags.rawValue },
                       [0x100008, 0x12000a, 0x1a002a, 0x1e002b, 0x1e002b,
                        0x1e002b, 0x1a002a, 0x12000a, 0x100008, 0])
        XCTAssertEqual(received.map(\.type), [.flagsChanged, .flagsChanged, .flagsChanged, .flagsChanged,
            .keyDown, .keyUp, .flagsChanged, .flagsChanged, .flagsChanged, .flagsChanged])
        XCTAssertThrowsError(try SideDiveGesture.liveKey("cmd+command+a", durationMS: 0,
            pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard, sameProcess: { true },
            check: { _ in XCTFail("Duplicate modifier accepted") }, post: { _ in XCTFail("Unexpected key") }))
    }

    func testLiveBackgroundCannotSendWhenTemporaryFocusFails() {
        var checked = false
        let focus = SyntheticWindowFocus(frontmostPID: { 82 }, begin: { pid, id in
            XCTAssertEqual(pid, 81)
            XCTAssertEqual(id, 7)
            XCTAssertTrue(checked)
            return nil
        })
        XCTAssertThrowsError(try SideDiveGesture.liveKey("enter", durationMS: 0, pid: 81, windowID: 7,
            frontmostPID: 82, focus: focus, sameProcess: { true },
            check: { _ in checked = true }, post: { _ in XCTFail("Unexpected key") })) { error in
            XCTAssertTrue(error is SideDiveInputWithheld)
        }
        XCTAssertTrue(checked)
    }

    func testLiveBackgroundRechecksTheWindowBeforePostingAndAlwaysRestoresFocus() throws {
        for changed in [true, false] {
            var steps: [String] = []
            let focus = SyntheticWindowFocus(frontmostPID: { 82 }, begin: { _, _ in
                steps.append("focus")
                return { steps.append("restore") }
            })
            do {
                try SideDiveGesture.liveKey("space", durationMS: 0, pid: 81, windowID: 7, frontmostPID: 82,
                    focus: focus, sameProcess: { true }, check: { _ in
                        steps.append("check")
                        if changed && steps.count == 3 { throw SideDiveInputWithheld("Window changed") }
                    }, post: { steps.append($0.type == .keyDown ? "down" : "up") })
                XCTAssertFalse(changed)
            } catch is SideDiveInputWithheld {
                XCTAssertTrue(changed)
            }
            let keys = changed ? [] : ["down", "check", "up"]
            XCTAssertEqual(steps, ["check", "focus", "check"] + keys + ["restore"])
        }
    }

    func testLiveFocusChangeBetweenModifiersReleasesOnlyThePressedKeys() {
        var front: pid_t = 81
        var received: [CGEvent] = []
        let focus = SyntheticWindowFocus(frontmostPID: { front }, begin: { _, _ in nil })
        XCTAssertThrowsError(try SideDiveGesture.liveKey("cmd+shift+space", durationMS: 0,
            pid: 81, windowID: 7, frontmostPID: 81, focus: focus, sameProcess: { true },
            check: { _ in }, post: { event in
                received.append(event)
                if received.count == 2 { front = 83 }
            })) { error in
            XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched, true)
        }
        XCTAssertEqual(received.map { $0.getIntegerValueField(.keyboardEventKeycode) }, [55, 56, 56, 55])
        XCTAssertEqual(received.map { $0.flags.rawValue }, [0x100008, 0x12000a, 0x100008, 0])
    }

    func testLiveTakeoverDuringHoldKeepsDeliveryStatusAndReleasesEveryKey() {
        var received: [CGEvent] = []
        XCTAssertThrowsError(try SideDiveGesture.liveKey("ctrl+return", durationMS: 30,
            pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard, sameProcess: { true },
            check: { beforeDown in
                if !beforeDown { throw InputSimulation.UserInputYield(dispatched: false) }
            }, post: { received.append($0) })) { error in
            XCTAssertEqual((error as? InputSimulation.UserInputYield)?.dispatched, true)
        }
        XCTAssertEqual(received.map(\.type), [.flagsChanged, .keyDown, .keyUp, .flagsChanged])
        XCTAssertEqual(received.last?.flags, [])
    }

    func testOnlyACompletedTapMayUnwindOnTheVerifiedChildService() throws {
        for (limit, duration, eligible) in [(0, 0, false), (1, 0, false), (2, 0, false),
                                             (3, 0, true), (3, 10, false)] {
            var sent: [CGEventType] = [], releaseChecks = 0
            func run() throws {
                try SideDiveGesture.liveKey("cmd+shift+g", durationMS: duration, pid: 81, windowID: 7,
                    frontmostPID: 81, focus: activeKeyboard,
                    sameProcess: { sent.count < limit },
                    sameServiceAfterTap: { releaseChecks += 1; return true },
                    check: { _ in }, post: { sent.append($0.type) })
            }
            if eligible {
                try run()
                XCTAssertGreaterThanOrEqual(releaseChecks, 3)
                XCTAssertEqual(sent, [.flagsChanged,.flagsChanged,.keyDown,.keyUp,.flagsChanged,.flagsChanged])
            } else {
                XCTAssertThrowsError(try run())
                XCTAssertEqual(sent.count, limit)
                XCTAssertEqual(releaseChecks, 0)
            }
        }
    }

    func testSheetReleaseIsRevalidatedForEachEdge() {
        var sent: [CGEventType] = []
        XCTAssertThrowsError(try SideDiveGesture.liveKey("cmd+shift+g", durationMS: 0, pid: 81,
            windowID: 7, frontmostPID: 81, focus: activeKeyboard,
            sameProcess: { sent.count < 3 }, sameServiceAfterTap: { sent.count == 3 },
            check: { _ in }, post: { sent.append($0.type) })) { error in
            XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched, true)
        }
        XCTAssertEqual(sent, [.flagsChanged,.flagsChanged,.keyDown,.keyUp])
    }

    func testServiceTapReleasesBeforeReadingTheNewResponder() throws {
        var sent: [CGEventType] = [], readings = 0, checks = 0
        try SideDiveGesture.liveKey("cmd+shift+g", durationMS: 0, pid: 81, windowID: 7,
            frontmostPID: 81, focus: activeKeyboard,
            sameProcess: { sent.count < 3 },
            sameServiceAfterTap: {
                readings += 1
                return sent.count == 6
            },
            tapReleaseTarget: { checks += 1; return true },
            check: { beforeDown in
                if beforeDown { XCTAssertLessThan(sent.count, 3) }
                else { XCTAssertEqual(sent.count, 6) }
            }, post: { sent.append($0.type) })
        XCTAssertEqual(sent, [.flagsChanged, .flagsChanged, .keyDown, .keyUp, .flagsChanged, .flagsChanged])
        XCTAssertGreaterThanOrEqual(checks, 3)
        XCTAssertGreaterThanOrEqual(readings, 1)
    }

    func testServiceReleaseDoesNotAuthorizeAnUnrelatedWindowOrReplayOnTakeover() {
        for takeover in [false, true] {
            var sent: [CGEventType] = []
            XCTAssertThrowsError(try SideDiveGesture.liveKey("cmd+shift+g", durationMS: 0,
                pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard,
                sameProcess: { sent.count < 3 }, sameServiceAfterTap: { takeover },
                tapReleaseTarget: { true }, check: { beforeDown in
                    if !beforeDown { throw InputSimulation.UserInputYield(dispatched: false) }
                }, post: { sent.append($0.type) })) { error in
                    if takeover { XCTAssertEqual((error as? InputSimulation.UserInputYield)?.dispatched, true) }
                    else { XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched, true) }
                }
            XCTAssertEqual(sent, [.flagsChanged, .flagsChanged, .keyDown, .keyUp, .flagsChanged, .flagsChanged])
        }
    }

    func testServiceReleaseStopsOnInstanceLossAndNeverExtendsToHoldsOrPartialChords() {
        for (down, duration, count) in [(1, 0, 1), (2, 0, 2), (3, 10, 3), (3, 0, 4)] {
            var sent: [CGEventType] = [], calls = 0
            XCTAssertThrowsError(try SideDiveGesture.liveKey("cmd+shift+g", durationMS: duration,
                pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard,
                sameProcess: { sent.count < down },
                tapReleaseTarget: { calls += 1; return sent.count < 4 },
                check: { _ in }, post: { sent.append($0.type) }))
            XCTAssertEqual(sent.count, count)
            XCTAssertEqual(calls, count == 4 ? 2 : 0)
        }
    }

    func testOnlyReadsDuringDelayedSheetHandoffAfterRelease() throws {
        var sent: [CGEventType] = [], reads = 0, physicalChecks = 0
        try SideDiveGesture.liveKey("cmd+shift+g", durationMS: 0, pid: 81, windowID: 7,
            frontmostPID: 81, focus: activeKeyboard,
            sameProcess: { sent.count < 3 }, sameServiceAfterTap: {
                XCTAssertEqual(sent.count, 6)
                reads += 1
                return reads > 2
            }, tapReleaseTarget: { true }, checkReleaseBoundary: { physicalChecks += 1 },
            check: { _ in }, post: { sent.append($0.type) })
        XCTAssertGreaterThanOrEqual(physicalChecks, 2)
        XCTAssertEqual(sent, [.flagsChanged,.flagsChanged,.keyDown,.keyUp,.flagsChanged,.flagsChanged])
    }

    func testHandoffCannotRecoverASameWindowBounceAndCannotIgnoreTakeover() {
        for takeover in [false, true] {
            var sent: [CGEventType] = [], checks = 0
            XCTAssertThrowsError(try SideDiveGesture.liveKey("cmd+shift+g", durationMS: 0, pid: 81, windowID: 7,
                frontmostPID: 81, focus: activeKeyboard,
                sameProcess: { sent.count < 3 || checks > 0 }, sameServiceAfterTap: { false },
                tapReleaseTarget: { checks < 2 }, checkReleaseBoundary: {
                    checks += 1
                    if takeover { throw InputSimulation.UserInputYield(dispatched: false) }
                }, check: { _ in }, post: { sent.append($0.type) })) { error in
                    if takeover { XCTAssertEqual((error as? InputSimulation.UserInputYield)?.dispatched, true) }
                    else { XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched, true) }
                }
            XCTAssertEqual(checks, takeover ? 1 : 2)
            XCTAssertEqual(sent.count, 6)
        }
    }

    func testLiveReleaseCannotFollowAReusedProcessIdentifier() {
        var sent: [CGEventType] = []
        XCTAssertThrowsError(try SideDiveGesture.liveKey("space", durationMS: 0,
            pid: 81, windowID: 7, frontmostPID: 81, focus: activeKeyboard,
            sameProcess: { sent.isEmpty }, check: { _ in }, post: { sent.append($0.type) })) { error in
            XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched, true)
        }
        XCTAssertEqual(sent, [.keyDown])
    }

    func testLiveDisconnectBeforeAnyKeyNeverPostsOrAcquiresFocus() {
        for pid in [81, 82] as [pid_t] {
            XCTAssertThrowsError(try SideDiveGesture.liveKey("cmd+s", durationMS: 0,
                pid: pid, windowID: 7, frontmostPID: 81, focus: activeKeyboard, sameProcess: { true },
                check: { _ in throw CancellationError() }, post: { _ in XCTFail("Unexpected key") })) { error in
                XCTAssertTrue(error is CancellationError)
            }
        }
    }

}
