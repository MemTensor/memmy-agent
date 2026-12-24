import ApplicationServices
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveMenuTests: XCTestCase {
    func testUnframedBarRequiresExactRoleActionTitleAndIdentity() {
        let entry = AXUIElementCreateApplication(20001)
        func item(_ title: String = "Edit", _ role: String = "AXMenuBarItem", element: AXUIElement? = nil,
                  frame: CGRect? = .zero, actions: [String] = ["AXPress"],
                  disabled: Bool = false, synthetic: Bool = false) -> ElementRecord {
            let record = ElementRecord(index: 1, identifier: nil, element: element ?? entry, localFrame: frame,
                                       role: role, rawActions: actions, prettyActions: [], isSyntheticText: synthetic)
            record.controlLabel = title
            record.controlDisabled = disabled
            return record
        }
        let target = item()
        XCTAssertEqual(SideDiveMenu.unframedBar(target), "Edit")
        XCTAssertEqual(SideDiveMenu.unframedBar(item("工具", frame: nil)), "工具")
        XCTAssertTrue(SideDiveMenu.unchangedBar(target, item()))
        let framed = item(frame: CGRect(x: 8, y: -40, width: 60, height: 28))
        XCTAssertNil(SideDiveMenu.unframedBar(framed))
        XCTAssertTrue(SideDiveMenu.unchangedBar(target, framed))
        for invalid in [item(""), item(" "), item("a\nb"), item(String(repeating: "b", count: 257)),
                        item("Edit", "AXMenuItem"), item("Edit", "AXButton"), item(actions: []),
                        item(disabled: true), item(synthetic: true)] {
            XCTAssertNil(SideDiveMenu.unframedBar(invalid))
            XCTAssertFalse(SideDiveMenu.unchangedBar(target, invalid))
        }
        XCTAssertFalse(SideDiveMenu.unchangedBar(target, item("File")))
        XCTAssertFalse(SideDiveMenu.unchangedBar(target, item(element: AXUIElementCreateApplication(20002))))
        XCTAssertThrowsError(try SideDiveMenu.barTarget(target, app: entry, window: entry, pid: 0))
    }

    func testCommandShortcutsUseAXModifierBits() {
        XCTAssertEqual(SideDiveMenu.key("T", virtualKey: nil, modifiers: 0), "cmd+t")
        XCTAssertEqual(SideDiveMenu.key("A", virtualKey: 0, modifiers: 1), "cmd+shift+a")
        XCTAssertEqual(SideDiveMenu.key("L", virtualKey: nil, modifiers: 14), "ctrl+option+l")
        XCTAssertEqual(SideDiveMenu.key(nil, virtualKey: 124, modifiers: 8), "right")
        XCTAssertNil(SideDiveMenu.key("Z", virtualKey: nil, modifiers: nil))
        XCTAssertNil(SideDiveMenu.key("A", virtualKey: nil, modifiers: 16))
        XCTAssertNil(SideDiveMenu.key("cut", virtualKey: nil, modifiers: 0))
        XCTAssertNil(SideDiveMenu.key(nil, virtualKey: 999, modifiers: 0))
    }

    func testRequiresIdenticalEnabledVisibleCommand() {
        let bar = AXUIElementCreateApplication(123)
        let menu = AXUIElementCreateApplication(124)
        let item = AXUIElementCreateApplication(125)
        func row(_ element: AXUIElement? = nil, owner: AXUIElement? = nil,
                 path: String = "Edit", title: String = "Edit…", enabled: Bool = true,
                 shortcut: String? = "cmd+e", marked: Bool = false) -> SideDiveMenu.Command {
            SideDiveMenu.Command(barItem: bar, menu: owner ?? menu, element: element ?? item,
                path: path, title: title, shortcut: shortcut, enabled: enabled, marked: marked)
        }
        let before = row()
        XCTAssertNoThrow(try SideDiveMenu.validate(before, current: [row()]))
        XCTAssertThrowsError(try SideDiveMenu.validate(before, current: []))
        XCTAssertThrowsError(try SideDiveMenu.validate(before, current: [row(), row()]))
        for other in [row(bar), row(owner: bar), row(path: "Window"), row(title: "Copy"),
                      row(enabled: false), row(shortcut: nil), row(marked: true)] {
            XCTAssertThrowsError(try SideDiveMenu.validate(before, current: [other]))
            XCTAssertThrowsError(try SideDiveMenu.validate(other, current: [before]))
        }
        XCTAssertEqual(row(enabled: false).control["press"] as? Bool, false)
        XCTAssertEqual(before.control["menu"] as? String, "Edit")
        XCTAssertEqual(before.control["shortcut"] as? String, "cmd+e")
    }
}
