import AppKit
import ApplicationServices
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveRevealTests: XCTestCase {
    private let frame = CGRect(x: 35, y: 41, width: 660, height: 442)
    private func row(_ rect: CGRect, layer: Int = 0, alpha: Double = 1, live: Bool = true) -> [String: Any] {
        [kCGWindowLayer as String: layer, kCGWindowAlpha as String: alpha,
         kCGWindowBounds as String: rect.dictionaryRepresentation, kCGWindowIsOnscreen as String: live]
    }
    func testRevealOnlyForOverlappingOrdinaryWindows() {
        XCTAssertFalse(SideDiveReveal.obscured(frame, by: [row(frame.offsetBy(dx: frame.width, dy: 0)),
            row(frame, layer: 25), row(frame, alpha: 0), row(frame, live: false), [:]]))
        XCTAssertTrue(SideDiveReveal.obscured(frame, by: [row(frame.offsetBy(dx: -300, dy: -40))]))
        XCTAssertTrue(SideDiveReveal.obscured(frame, by: [row(frame.insetBy(dx: -1, dy: -2))]))
    }
    func testVisibleWindowKeepsOrder() throws {
        XCTAssertFalse(try SideDiveReveal.perform(covered: false, validate: { XCTFail(); return false },
                                                 raise: { XCTFail(); return .failure }))
    }
    func testRequiresSameBoundWindowBeforeAndAfter() throws {
        var checks = 0
        var raises = 0
        XCTAssertThrowsError(try SideDiveReveal.perform(covered: true, validate: { false },
                                                      raise: { XCTFail(); return .success }))
        XCTAssertThrowsError(try SideDiveReveal.perform(covered: true,
            validate: { checks += 1; return checks == 1 }, raise: { raises += 1; return .success }))
        XCTAssertEqual(raises, 1)
        XCTAssertEqual(checks, 2)
        XCTAssertThrowsError(try SideDiveReveal.perform(covered: true, validate: { throw CancellationError() },
                                                      raise: { XCTFail(); return .success }))
        XCTAssertTrue(try SideDiveReveal.perform(covered: true, validate: { true }, raise: { .success }))
        XCTAssertFalse(try SideDiveReveal.perform(covered: true, validate: { true }, raise: { .actionUnsupported }))
        XCTAssertTrue(try SideDiveReveal.perform(covered: true, validate: { true }, raise: { .cannotComplete }))
    }

    func testActivationBoundedAndYieldsToOtherApps() throws {
        var current: pid_t? = 11
        var attempts = 0
        var waits = 0
        try SideDiveReveal.acquire(pid: 11, front: { current }, check: {}, activate: { XCTFail(); return false }, wait: { XCTFail() })
        try SideDiveReveal.acquire(pid: 20, front: { current }, check: {}, activate: { attempts += 1; return true },
                                  wait: { waits += 1; current = 20 })
        XCTAssertEqual(waits, 1)
        XCTAssertEqual(attempts, 1)
        XCTAssertThrowsError(try SideDiveReveal.acquire(pid: 21, front: { current }, check: {},
            activate: { attempts += 1; current = 35; return true }, wait: { XCTFail() }))
        XCTAssertEqual(attempts, 2)
        XCTAssertThrowsError(try SideDiveReveal.acquire(pid: 21, front: { current }, check: { current = 36 },
            activate: { XCTFail(); return true }, wait: { XCTFail() }))
        XCTAssertThrowsError(try SideDiveReveal.acquire(pid: 21, front: { current }, check: { throw CancellationError() },
            activate: { XCTFail(); return true }, wait: { XCTFail() }))
        XCTAssertThrowsError(try SideDiveReveal.acquire(pid: 21, front: { current }, check: {},
            activate: { attempts += 1; return true }, wait: { waits += 1 }))
        XCTAssertEqual(waits, 16)
        XCTAssertEqual(attempts, 3)
    }
}

extension SideDiveRevealTests {
    // Used only as local identity tokens, with no AX attribute or screen reads.
    private func previewState(text: String? = nil, selection: String? = nil, image: Bool = true,
                              title: String? = "Fixture") -> AppSnapshot {
        let node = AXUIElementCreateApplication(getpid())
        let app = RunningAppDescriptor(name: "Fixture", bundleIdentifier: "test.reveal",
            pid: getpid(), runningApplication: NSRunningApplication.current)
        let responder = ElementRecord(index: 1, identifier: nil, element: node, localFrame: nil,
            role: text == nil ? "AXGroup" : "AXTextArea", rawActions: [], prettyActions: [],
            textRevision: text.map(EditorRevision.init))
        let item = ElementRecord(index: 2, identifier: nil, element: node, localFrame: nil,
            role: "AXMenuBarItem", rawActions: ["AXPress"], prettyActions: [])
        item.controlLabel = "Tools"
        // 1 x 1 transparent in-memory PNG.
        let pixel = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=")
        return AppSnapshot(app: app, windowTitle: title, windowBounds: frame, targetWindowID: 7,
            targetWindowLayer: 0, screenshotPNGData: image ? pixel : nil, mode: .accessibility, treeLines: ["body"],
            focusedSummary: nil, focusedElement: node, selectedText: selection,
            elements: [1: responder, 2: item], observationNote: nil, targetWindowElement: node,
            observationID: "source", focusedElementIndex: 1)
    }

    private func request(_ state: AppSnapshot, live: Bool = true, id: CGWindowID? = 7, token: String? = "source",
                         intent: ActionObservationIntent = .coordinate(.drag(.zero, CGPoint(x: 12, y: 8))),
                         key: Bool = false) -> SideDiveReveal.Preview? {
        SideDiveReveal.Preview(live: live, source: state, windowID: id, observationID: token, intent: intent, verifyKey: key)
    }

    func testPreviewRequiresLiveModeBoundObservationAndImage() {
        var state = previewState()
        XCTAssertNotNil(request(state))
        XCTAssertNil(request(state, live: false))
        XCTAssertNil(request(state, token: "expired"))
        XCTAssertNil(request(state, token: nil))
        XCTAssertNil(request(state, id: nil))
        XCTAssertNil(request(state, id: 8))
        XCTAssertNil(request(previewState(image: false)))
        XCTAssertNil(request(previewState(title: nil)))
        XCTAssertNil(request(previewState(title: "")))
        state.relatedWindowIDs = [8]
        XCTAssertNil(request(state))
        state.relatedWindowIDs = []
        state.targetWindowElement = nil
        XCTAssertNil(request(state))
    }

    func testPreviewRequiresOriginalWindowOwnerTitleAndPixels() throws {
        let state = previewState()
        let check = try XCTUnwrap(request(state))
        let node = try XCTUnwrap(state.targetWindowElement)
        func matches(_ owner: pid_t = getpid(), _ id: CGWindowID = 7, _ layer: Int = 0,
                     title: String? = "Fixture", size: CGSize? = CGSize(width: 1, height: 1),
                     moved: Bool = false) -> Bool {
            check.sameWindow(node, owner: owner, id: id, layer: layer, title: title,
                             bounds: moved ? frame.offsetBy(dx: 1, dy: 0) : frame, pixels: size)
        }
        XCTAssertTrue(matches())
        XCTAssertFalse(matches(0))
        XCTAssertFalse(matches(getpid(), 8))
        XCTAssertFalse(matches(getpid(), 7, 1))
        XCTAssertFalse(matches(title: nil))
        XCTAssertFalse(matches(title: "Changed"))
        XCTAssertFalse(matches(size: nil))
        XCTAssertFalse(matches(size: CGSize(width: 2, height: 1)))
        XCTAssertFalse(matches(moved: true))
    }

    func testPreviewRejectsGenericElementsAndEditableResponders() {
        func focused(_ state: AppSnapshot) -> SideDiveReveal.Preview? {
            request(state, intent: .focusedInput, key: true)
        }
        var state = previewState()
        XCTAssertNotNil(request(state, intent: .element("2")))
        XCTAssertNil(request(state, live: false, intent: .element("2")))
        state.elements[2]?.controlDisabled = true
        XCTAssertNil(request(state, intent: .element("2")))
        XCTAssertNil(request(state, intent: .element("1")))
        XCTAssertNil(request(state, intent: .element("invalid")))
        XCTAssertNil(request(state, intent: .window))
        XCTAssertNil(request(state, intent: .focusedInput))
        XCTAssertNotNil(focused(state))
        XCTAssertNil(focused(previewState(text: "editor")))
        XCTAssertNil(focused(previewState(selection: "selection")))
        state.focusedTextRange = CFRange(location: 0, length: 0)
        XCTAssertNil(focused(state))
        state.focusedTextRange = nil
        state.usesSelfReportedTextFocus = true
        XCTAssertNil(focused(state))
    }
}
