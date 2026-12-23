import ApplicationServices
import XCTest
@testable import MemmyComputerUseKit

final class SkyDiveMenuTests: XCTestCase {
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
        XCTAssertEqual(SkyDiveMenu.unframedBar(target), "Edit")
        XCTAssertEqual(SkyDiveMenu.unframedBar(item("工具", frame: nil)), "工具")
        XCTAssertTrue(SkyDiveMenu.unchangedBar(target, item()))
        let framed = item(frame: CGRect(x: 8, y: -40, width: 60, height: 28))
        XCTAssertNil(SkyDiveMenu.unframedBar(framed))
        XCTAssertTrue(SkyDiveMenu.unchangedBar(target, framed))
        for invalid in [item(""), item(" "), item("a\nb"), item(String(repeating: "b", count: 257)),
                        item("Edit", "AXMenuItem"), item("Edit", "AXButton"), item(actions: []),
                        item(disabled: true), item(synthetic: true)] {
            XCTAssertNil(SkyDiveMenu.unframedBar(invalid))
            XCTAssertFalse(SkyDiveMenu.unchangedBar(target, invalid))
        }
        XCTAssertFalse(SkyDiveMenu.unchangedBar(target, item("File")))
        XCTAssertFalse(SkyDiveMenu.unchangedBar(target, item(element: AXUIElementCreateApplication(20002))))
        XCTAssertThrowsError(try SkyDiveMenu.barTarget(target, app: entry, window: entry, pid: 0))
    }

    func testCommandShortcutsUseAXModifierBits() {
        XCTAssertEqual(SkyDiveMenu.key("T", virtualKey: nil, modifiers: 0), "cmd+t")
        XCTAssertEqual(SkyDiveMenu.key("A", virtualKey: 0, modifiers: 1), "cmd+shift+a")
        XCTAssertEqual(SkyDiveMenu.key("L", virtualKey: nil, modifiers: 14), "ctrl+option+l")
        XCTAssertEqual(SkyDiveMenu.key(nil, virtualKey: 124, modifiers: 8), "right")
        XCTAssertNil(SkyDiveMenu.key("Z", virtualKey: nil, modifiers: nil))
        XCTAssertNil(SkyDiveMenu.key("A", virtualKey: nil, modifiers: 16))
        XCTAssertNil(SkyDiveMenu.key("cut", virtualKey: nil, modifiers: 0))
        XCTAssertNil(SkyDiveMenu.key(nil, virtualKey: 999, modifiers: 0))
    }

    func testRequiresIdenticalEnabledVisibleCommand() {
        let bar = AXUIElementCreateApplication(123)
        let menu = AXUIElementCreateApplication(124)
        let item = AXUIElementCreateApplication(125)
        func row(_ element: AXUIElement? = nil, owner: AXUIElement? = nil,
                 path: String = "Edit", title: String = "Edit…", enabled: Bool = true,
                 shortcut: String? = "cmd+e", marked: Bool = false) -> SkyDiveMenu.Command {
            SkyDiveMenu.Command(barItem: bar, menu: owner ?? menu, element: element ?? item,
                path: path, title: title, shortcut: shortcut, enabled: enabled, marked: marked)
        }
        let before = row()
        XCTAssertNoThrow(try SkyDiveMenu.validate(before, current: [row()]))
        XCTAssertThrowsError(try SkyDiveMenu.validate(before, current: []))
        XCTAssertThrowsError(try SkyDiveMenu.validate(before, current: [row(), row()]))
        for other in [row(bar), row(owner: bar), row(path: "Window"), row(title: "Copy"),
                      row(enabled: false), row(shortcut: nil), row(marked: true)] {
            XCTAssertThrowsError(try SkyDiveMenu.validate(before, current: [other]))
            XCTAssertThrowsError(try SkyDiveMenu.validate(other, current: [before]))
        }
        XCTAssertEqual(row(enabled: false).control["press"] as? Bool, false)
        XCTAssertEqual(before.control["menu"] as? String, "Edit")
        XCTAssertEqual(before.control["shortcut"] as? String, "cmd+e")
    }
}
