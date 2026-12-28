import AppKit
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveSheetTests: XCTestCase {
    private func route(key: Int = 2, parent: [Int: Int] = [2: 1, 3: 2],
                       children: [Int: [Int]] = [1: [2], 2: []], foreign: Int = 0,
                       denied: Int = 0, ids: [Int: CGWindowID] = [:]) -> [Int]? {
        SideDiveSheet.chain(root: 1, key: key, equal: ==, parent: { parent[$0] },
            sheets: { children[$0] }, owned: { $0 != foreign },
            id: { $0 == denied ? nil : ids[$0] ?? CGWindowID($0) })
    }

    func testSaveNameIsOnlyAStandardEnabledFilenameFieldInTheOuterSheet() {
        func label(_ name: String? = "saveAsNameTextField", _ role: String = "AXTextField",
                   index: String = "2", depth: Int = 2, enabled: Bool = true) -> String? {
            SideDiveSheet.saveName(index: index, depth: depth, role: role, enabled: enabled, identifier: name)
        }
        XCTAssertEqual(label(), "2")
        for id in ["firstName", "Save As", "saveAsNameTextField-extra", "", nil] { XCTAssertNil(label(id)) }
        for role in ["AXStaticText", "AXTextArea", "AXButton", "AXSecureTextField"] {
            XCTAssertNil(label("saveAsNameTextField", role))
        }
        for index in ["", "-1", "12a", "02", "2500"] { XCTAssertNil(label(index: index)) }
        for depth in [0, 1, 3, 5] { XCTAssertNil(label(depth: depth)) }
        XCTAssertNil(label(enabled: false))
    }

    func testReleaseRequiresAChildOrParentOfTheSameRootAndSameServiceInstance() {
        typealias K = SideDiveSheet.Keyboard
        let outer = [1,2], inner = [1,2,3]
        XCTAssertTrue(K.adjacent(outer, inner, equal: ==))
        XCTAssertTrue(K.adjacent(inner, outer, equal: ==))
        for path in [[],[1],[1,2],[9,2,3],[1,4,3],[1,2,3,4]] {
            XCTAssertFalse(K.adjacent(outer, path, equal: ==))
            XCTAssertFalse(K.adjacent(path, outer, equal: ==))
        }
        func panel(_ pid: pid_t = 3, _ time: UInt64 = 123, _ key: CGWindowID = 88) -> K {
            .hosted(.init(pid: pid, started: time, window: key))
        }
        XCTAssertTrue(panel().sameService(as: panel(3,123,98), owner: 9))
        for receiver in [K.document, K.unavailable, panel(4), panel(3, 124), panel(3,123,0), panel(9)] {
            XCTAssertFalse(panel().sameService(as: receiver, owner: 9))
        }
        XCTAssertFalse(panel().sameService(as: panel(), owner: 3))
    }

    func testOnlyUniqueInnermostKeySheet() {
        XCTAssertEqual(route(), [1,2])
        let nested = [1: [2], 2: [3], 3: []]
        XCTAssertEqual(route(key: 3, children: nested), [1,2,3])
        XCTAssertNil(route(key: 1))
        XCTAssertNil(route(children: nested))
        XCTAssertNil(route(key: 3))
        XCTAssertNil(route(children: [1: [2,3], 2: []]))
        XCTAssertNil(route(children: [1: [2]]))
        XCTAssertNil(route(parent: [2: 7]))
        XCTAssertNil(route(key: 3, parent: [2: 1, 3: 1], children: nested))
        XCTAssertNil(route(key: 3, children: nested, foreign: 2))
    }

    func testNoMissingConflictingOrCyclicIDs() {
        for n in 1...2 {
            XCTAssertNil(route(foreign: n))
            XCTAssertNil(route(denied: n))
            XCTAssertNil(route(ids: [n: 0]))
        }
        XCTAssertNil(route(ids: [1: 2]))
        XCTAssertNil(route(parent: [1: 2, 2: 1], children: [1: [2], 2: [1]]))
        XCTAssertNil(route(key: 7, parent: [2:1,3:2,4:3,5:4,6:5,7:6],
            children: [1:[2],2:[3],3:[4],4:[5],5:[6],6:[7],7:[]]))
    }

    func testResponderCannotEscapeIntoUnderlyingDocumentOrSibling() {
        let tree = [2:1, 3:2, 4:3, 5:4, 6:1, 7:2, 8:8, 9:10, 10:9]
        func accepts(_ item: Int, foreign: Int = 0) -> Bool {
            SideDiveSheet.descends(item, from: 3, equal: ==, owner: { $0 != foreign }, parent: { tree[$0] })
        }
        XCTAssertTrue(accepts(5))
        XCTAssertFalse(accepts(5, foreign: 4))
        XCTAssertFalse(accepts(5, foreign: 5))
        for node in [1, 2, 6, 7, 8, 9, 10, 11] { XCTAssertFalse(accepts(node)) }
    }

    func testAnyUnverifiedOrChangedSheetInvalidatesObservation() {
        let rect = CGRect(x: 0, y: 0, width: 300, height: 120)
        let parent = SideDiveSheet.Link(node: AXUIElementCreateApplication(123), id: 13, frame: rect)
        let child = SideDiveSheet.Link(node: AXUIElementCreateApplication(456), id: 31, frame: rect)
        let current = SideDiveSheet.attached([parent, child])
        XCTAssertTrue(SideDiveSheet.same(nil, nil))
        XCTAssertTrue(SideDiveSheet.same(current, current))
        for other: SideDiveSheet? in [nil, .ambiguous, .attached([parent]),
              .attached([parent, child, child]),
              .attached([parent, .init(node: parent.node, id: child.id, frame: rect)]),
              .attached([parent, .init(node: child.node, id: 7, frame: rect)]),
              .attached([parent, .init(node: child.node, id: child.id, frame: rect.offsetBy(dx: 1, dy: 0))])] {
            XCTAssertFalse(SideDiveSheet.same(current, other))
            XCTAssertFalse(SideDiveSheet.same(other, current))
        }
        XCTAssertFalse(SideDiveSheet.same(.ambiguous, .ambiguous))
    }

    func testTextLabelsDoNotReadAnotherWindowOrCoveredSheet() {
        let roles: [Int: String] = [
            1: "AXSheet", 2: "AXTextField", 3: "AXStaticText", 4: "AXWindow",
            8: "AXSheet", 10: "AXGroup", 11: "AXGroup"
        ]
        for parent in [8, 1, 4, 10, 11] {
            let parents: [Int: Int] = [2: 1, 3: parent, 4: 1, 8: 1, 10: 1, 11: 8]
            var touched = false
            let result = SideDiveSheet.caption(field: 2, label: 3, tree: 1, owner: 77,
                equal: ==, process: { (node: Int) -> pid_t in node == 10 ? 0 : 77 },
                role: { roles[$0] }, parent: { parents[$0] }, isPrivate: { _ in false },
                text: { (node: Int, value: Bool) -> String? in
                    touched = true
                    XCTAssertEqual(node, 3)
                    return value ? " 存储为\n文件 " : "  "
                })
            XCTAssertEqual(result, parent == 1 ? "存储为\\n文件" : nil)
            XCTAssertEqual(touched, parent == 1)
        }
    }

    func testNeverDereferenceProtectedCaptionOrInvalidOwner() {
        for invalid in [0, 2, 3] {
            let result = SideDiveSheet.caption(field: 2, label: 3, tree: 1, owner: invalid == 0 ? 0 : 91,
                equal: ==, process: { _ in invalid == 0 ? 0 : 91 },
                role: { $0 == 3 ? "AXStaticText" : "AXGroup" }, parent: { _ in 1 },
                isPrivate: { $0 == invalid }, text: { _,_ in XCTFail("Unsafe caption read"); return "unsafe" })
            XCTAssertNil(result)
        }
        XCTAssertNil(SideDiveSheet.shortLabel(" \n ", .defaults))
        XCTAssertNil(SideDiveSheet.shortLabel(String(repeating: "大", count: 86), .defaults))
    }

    func testBridgeNeedsAnExactAppleServiceAndTwoIndependentFocusReports() {
        typealias Destination = SideDiveSheet.Keyboard
        func agrees(owner: pid_t = 42, peers: Set<pid_t> = [70], peer: pid_t = 70, started: UInt64 = 1,
                    window: CGWindowID = 83, field: CGWindowID? = 83, attached: Set<CGWindowID> = [9, 12],
                    content: Set<CGWindowID> = [83], host: Bool = true, remote: Bool = true) -> Bool {
            Destination.accepts(owner: owner, peers: peers, endpoint: .init(pid: peer, started: started, window: window),
                hierarchy: attached, field: field, content: content, hostFocus: host, serviceFocus: remote)
        }
        XCTAssertTrue(agrees())
        XCTAssertFalse(agrees(owner: 0))
        XCTAssertFalse(agrees(owner: 70))
        XCTAssertFalse(agrees(peers: [70, 71]))
        XCTAssertFalse(agrees(peers: []))
        XCTAssertFalse(agrees(peer: 0))
        XCTAssertFalse(agrees(peer: 71))
        XCTAssertFalse(agrees(started: 0))
        XCTAssertFalse(agrees(window: 0))
        XCTAssertFalse(agrees(window: 12, field: 12))
        XCTAssertFalse(agrees(field: 82))
        XCTAssertFalse(agrees(host: false))
        XCTAssertFalse(agrees(remote: false))
        XCTAssertFalse(agrees(field: nil))
        XCTAssertTrue(agrees(field: nil, attached: [9, 12, 13]))
        XCTAssertFalse(agrees(field: nil, attached: [9, 12, 13], content: []))
        XCTAssertFalse(agrees(field: nil, attached: [9, 12, 13], content: [83, 84]))
        XCTAssertFalse(agrees(field: 82, attached: [9, 12, 13]))
    }

    func testChangedOrMissingViewServiceCannotReuseKeys() {
        typealias Receiver = SideDiveSheet.Keyboard
        let first = Receiver.hosted(.init(pid: 9, started: 20, window: 1))
        XCTAssertEqual(first.receiver, 9)
        XCTAssertNil(Receiver.document.receiver)
        XCTAssertTrue(Receiver.document.stillRunning)
        XCTAssertFalse(Receiver.unavailable.stillRunning)
        XCTAssertNotEqual(first, .document)
        XCTAssertNotEqual(first, .unavailable)
        XCTAssertNotEqual(first, .hosted(.init(pid: 9, started: 21, window: 1)))
        XCTAssertNotEqual(first, .hosted(.init(pid: 8, started: 20, window: 1)))
        XCTAssertNotEqual(first, .hosted(.init(pid: 9, started: 20, window: 2)))
    }
}

final class SideDiveSheetDeliveryTests: XCTestCase {
    func testInnermostSheetOwnsTheFocusReportInsteadOfItsDocument() {
        let reports = [1: 77, 2: 88, 3: 99]
        let root = AppSnapshot.sheetFocusRoot(document: 1, path: [1, 2, 3], equal: ==)
        XCTAssertEqual(root.flatMap { reports[$0] }, 99)
        XCTAssertEqual(AppSnapshot.sheetFocusRoot(document: 1, path: [1, 2], equal: ==), 2)
        for path in [[], [1], [2, 3]] {
            XCTAssertNil(AppSnapshot.sheetFocusRoot(document: 1, path: path, equal: ==))
        }
        XCTAssertNil(AppSnapshot.sheetFocusRoot(document: nil, path: [1, 2], equal: ==))
    }

    func testNoServiceCannotRedirectAnExternalTextFieldToTheDocument() {
        let hierarchy: Set<CGWindowID> = [31, 32, 33]
        func route(_ field: CGWindowID?, _ content: Set<CGWindowID>) -> SideDiveSheet.Keyboard {
            .localReceiver(hierarchy: hierarchy, field: field, content: content)
        }
        XCTAssertEqual(route(94, []), .unavailable)
        XCTAssertEqual(route(94, [31, 32]), .unavailable)
        XCTAssertEqual(route(nil, [94]), .unavailable)
        XCTAssertEqual(route(nil, [32, 94]), .unavailable)
        XCTAssertEqual(route(33, [94]), .document)
        XCTAssertEqual(route(31, []), .document)
        XCTAssertEqual(route(nil, [32]), .document)
        XCTAssertEqual(route(nil, []), .document)
        XCTAssertEqual(SideDiveSheet.Keyboard.resolve(nil, pid: 8, focus: nil), .document)
    }

    func testReleaseCannotUseAnUnverifiedServiceEvenWhenTheWindowAndStartTimeMatch() {
        typealias Keyboard = SideDiveSheet.Keyboard
        let route = Keyboard.hosted(.init(pid: 9, started: 31, window: 42))
        for node: pid_t in [8, 9] {
            XCTAssertTrue(route.trusts(nodePID: node, owner: 8, verify: { $0 == 9 ? 31 : nil }))
            XCTAssertFalse(route.trusts(nodePID: node, owner: 8, verify: { _ in nil }))
            XCTAssertFalse(route.trusts(nodePID: node, owner: 8, verify: { _ in 32 }))
        }
        let never: (pid_t) -> UInt64? = { _ in XCTFail("Unrelated service"); return 31 }
        XCTAssertFalse(route.trusts(nodePID: 20, owner: 8, verify: never))
        XCTAssertFalse(Keyboard.unavailable.trusts(nodePID: 8, owner: 8, verify: never))
        XCTAssertTrue(Keyboard.document.trusts(nodePID: 8, owner: 8, verify: never))
        XCTAssertFalse(Keyboard.document.trusts(nodePID: 9, owner: 8, verify: never))
    }

    func testHostedReceiverCannotFallBackToDocumentOrUnavailableEndpoint() {
        typealias Keyboard = SideDiveSheet.Keyboard
        let remote = Keyboard.hosted(.init(pid: 9, started: 31, window: 42))
        XCTAssertTrue(remote.matches(owner: 8, document: 41, window: 42))
        XCTAssertTrue(Keyboard.document.matches(owner: 8, document: 41, window: 41))
        XCTAssertFalse(Keyboard.document.matches(owner: 8, document: 41, window: 42))
        XCTAssertFalse(Keyboard.unavailable.matches(owner: 8, document: 41, window: 41))
        for bad in [Keyboard.hosted(.init(pid: 8, started: 31, window: 42)),
                    .hosted(.init(pid: 9, started: 0, window: 42)),
                    .hosted(.init(pid: 9, started: 31, window: 41))] {
            XCTAssertFalse(bad.matches(owner: 8, document: 41, window: 42))
        }
        XCTAssertFalse(remote.matches(owner: 8, document: 41, window: 41))
        XCTAssertFalse(remote.matches(owner: 8, document: 41, window: 43))
        XCTAssertFalse(remote.matches(owner: 8, document: 0, window: 42))
    }

    // A private source, a fixed foreground witness, and an in-memory sink.
    // No window is focused, no pasteboard is used and no OS event is posted.
    private let focus = SyntheticWindowFocus(frontmostPID: { 8 }, begin: { _, _ in
        XCTFail("Cannot activate a window to paste into a sheet")
        return nil
    })

    func testSheetPasteRechecksBothDownsButDoesNotCompareTheCaretAfterV() throws {
        var edges = [CGEventType](), valid = 0, ownership = 0
        try InputSimulation.pasteIntoSheet(owner: 8, document: 41, focus: focus,
            trusted: { true }, check: {}, validate: {
                XCTAssertLessThan(edges.count, 2)
                valid += 1
            }, owns: { ownership += 1; return true }, post: { edges.append($0.type) })
        XCTAssertEqual(edges, [.flagsChanged, .keyDown, .keyUp, .flagsChanged])
        XCTAssertEqual(valid, 2)
        XCTAssertEqual(ownership, 2)
    }

    func testLateAbortFocusDriftOrPasteboardReplacementReleasesOnlyCommand() {
        for reason in ["cancel", "lost", "responder", "pasteboard"] {
            var flags = [Bool]()
            XCTAssertThrowsError(try InputSimulation.pasteIntoSheet(owner: 8, document: 41, focus: focus,
                trusted: { true }, check: {
                    if flags.isEmpty { return }
                    if reason == "cancel" { throw CancellationError() }
                    if reason == "lost" { try SideDiveGesture.checkConnection(-1) }
                }, validate: {
                    if reason == "responder" && !flags.isEmpty { throw SideDiveInputWithheld("Changed") }
                }, owns: { reason != "pasteboard" || flags.isEmpty }, post: {
                    XCTAssertEqual($0.type, .flagsChanged)
                    flags.append($0.flags.contains(.maskCommand))
                })) { error in
                    XCTAssertEqual((error as? SideDiveUnconfirmed)?.attemptedMethod, "clipboard_paste")
                    XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched, true)
                }
            XCTAssertEqual(flags, [true, false])
        }
    }

    func testLateTakeoverDuringLastAXCheckPreventsTheNextDown() {
        for stopAfter in [1, 2] {
            for reason in ["connection", "pasteboard"] {
                var inspected = 0, cameBack = false, edges = [CGEventType]()
                XCTAssertThrowsError(try InputSimulation.pasteIntoSheet(owner: 8, document: 41, focus: focus,
                    trusted: {
                        // Model an interruption while a slow identity check is in flight.
                        if inspected == stopAfter { cameBack = true }
                        return true
                    }, check: {
                        if cameBack && reason == "connection" { throw CancellationError() }
                    }, validate: { inspected += 1 },
                    owns: { !(cameBack && reason == "pasteboard") },
                    post: { edges.append($0.type) })) { error in
                        XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched == true, stopAfter == 2)
                    }
                XCTAssertTrue(cameBack)
                XCTAssertEqual(edges, stopAfter == 1 ? [] : [.flagsChanged, .flagsChanged])
            }
        }
    }

    func testLostReceiverCannotReceiveEvenCleanupOrASecondDown() {
        for count in [0, 1, 2, 3] {
            var edges = [CGEventType]()
            XCTAssertThrowsError(try InputSimulation.pasteIntoSheet(owner: 8, document: 41, focus: focus,
                trusted: { edges.count < count }, check: {}, validate: {}, owns: { true },
                post: { edges.append($0.type) })) { error in
                    if count == 0 { XCTAssertTrue(error is SideDiveInputWithheld) }
                    else { XCTAssertEqual((error as? SideDiveUnconfirmed)?.dispatched, true) }
                }
            XCTAssertEqual(edges, Array([CGEventType.flagsChanged, .keyDown, .keyUp].prefix(count)))
        }
    }
}
