import ApplicationServices
import Foundation

// A menu bar command is outside the captured window. It has no client pixel
// position. Never flatten unopened menus (including recent files) into a tree.
enum SideDiveMenu {
    struct Command {
        let barItem: AXUIElement
        let menu: AXUIElement
        let element: AXUIElement
        let path: String
        let title: String
        let shortcut: String?
        let enabled: Bool
        let marked: Bool

        func matches(_ other: Command) -> Bool {
            CFEqual(barItem, other.barItem) && CFEqual(menu, other.menu) && CFEqual(element, other.element) &&
                path == other.path && title == other.title && shortcut == other.shortcut && marked == other.marked &&
                enabled && other.enabled
        }

        var control: [String: Any] {
            var data: [String: Any] = ["role": kAXMenuItemRole as String, "title": title,
                "disabled": !enabled, "press": enabled, "menu": path, "marked": marked]
            if let shortcut { data["shortcut"] = shortcut }
            return data
        }
    }

    static func key(_ character: String?, virtualKey: Int?, modifiers: Int?) -> String? {
        // AXMenuItemCmdModifiers uses kAXMenuItemModifier* bits and the
        // inverse NoCommand flag, not NSEvent.ModifierFlags.
        guard let flags = modifiers, (0...15).contains(flags) else { return nil }
        let name: String
        if let c = character, c.unicodeScalars.count == 1, let scalar = c.unicodeScalars.first,
           (33...126).contains(scalar.value), c != "+" {
            name = c.lowercased()
        } else if let code = virtualKey,
                  let key = [36:"return", 48:"tab", 49:"space", 51:"backspace", 53:"escape", 117:"delete",
                             123:"left", 124:"right", 125:"down", 126:"up"][code] {
            name = key
        } else { return nil }
        var keys: [String] = []
        if flags & 8 == 0 { keys.append("cmd") }
        if flags & 4 != 0 { keys.append("ctrl") }
        if flags & 2 != 0 { keys.append("option") }
        if flags & 1 != 0 { keys.append("shift") }
        return (keys + [name]).joined(separator: "+")
    }

    private static func value(_ object: AXUIElement, _ attr: String) -> CFTypeRef? {
        var result: CFTypeRef?
        guard AXUIElementCopyAttributeValue(object, attr as CFString, &result) == .success else { return nil }
        return result
    }

    private static func owns(_ node: AXUIElement, pid: pid_t, role: String, parent: AXUIElement) -> Bool {
        var owner: pid_t = 0
        guard AXUIElementGetPid(node, &owner) == .success, owner == pid,
              value(node, kAXRoleAttribute) as? String == role,
              let actual = AXWindowIdentity.copyElement(node, attribute: kAXParentAttribute),
              CFEqual(actual, parent) else { return false }
        return true
    }

    private static func label(_ element: AXUIElement) -> String? {
        guard let title = value(element, kAXTitleAttribute) as? String, !title.isEmpty, title.utf8.count <= 256,
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              title.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        return title
    }

    // The menu bar belongs to the app, not the client screenshot.
    // AppKit can report a 0 x 0 frame even for an enabled AXPress.
    static func barTitle(_ item: ElementRecord) -> String? {
        guard item.role == kAXMenuBarItemRole as String, !item.isSyntheticText,
              item.element != nil, !item.controlDisabled, item.rawActions.contains(kAXPressAction as String),
              let title = item.controlLabel, title.utf8.count <= 256,
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              title.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        return title
    }

    static func unframedBar(_ item: ElementRecord) -> String? {
        guard item.localFrame?.isEmpty != false else { return nil }
        return barTitle(item)
    }

    static func unchangedBar(_ before: ElementRecord, _ after: ElementRecord) -> Bool {
        guard let title = barTitle(before), barTitle(after) == title,
              let lhs = before.element, let rhs = after.element else { return false }
        return CFEqual(lhs, rhs)
    }

    static func barTarget(_ item: ElementRecord, app: AXUIElement,
                          window: AXUIElement, pid: pid_t) throws -> AXUIElement {
        var actions: CFArray?
        guard pid > 0, let title = unframedBar(item), let entry = item.element,
              let bar = AXWindowIdentity.copyElement(app, attribute: kAXMenuBarAttribute),
              let entries = value(bar, kAXChildrenAttribute) as? [AXUIElement], entries.count <= 96,
              entries.filter({ CFEqual($0, entry) }).count == 1,
              owns(entry, pid: pid, role: kAXMenuBarItemRole, parent: bar),
              label(entry) == title, value(entry, kAXEnabledAttribute) as? Bool == true,
              value(entry, kAXSelectedAttribute) as? Bool != true,
              AXUIElementCopyActionNames(entry, &actions) == .success,
              (actions as? [String])?.contains(kAXPressAction as String) == true,
              let focus = AXWindowIdentity.copyElement(app, attribute: kAXFocusedWindowAttribute),
              CFEqual(focus, window) else {
            throw SideDiveInputWithheld("The menu bar item is no longer available in the observed window.")
        }
        return entry
    }

    static func commands(app: AXUIElement, window: AXUIElement, pid: pid_t,
                         target: Command? = nil) -> [Command] {
        guard pid > 0, let focus = AXWindowIdentity.copyElement(app, attribute: kAXFocusedWindowAttribute),
              CFEqual(focus, window),
              let bar = AXWindowIdentity.copyElement(app, attribute: kAXMenuBarAttribute),
              let entries = value(bar, kAXChildrenAttribute) as? [AXUIElement], entries.count <= 96 else { return [] }
        let chosen = entries.filter { value($0, kAXSelectedAttribute) as? Bool == true }
        guard chosen.count == 1, let parent = chosen.first, owns(parent, pid: pid, role: kAXMenuBarItemRole, parent: bar),
              value(parent, kAXEnabledAttribute) as? Bool == true, let path = label(parent),
              let children = value(parent, kAXChildrenAttribute) as? [AXUIElement], children.count == 1,
              let menu = children.first, owns(menu, pid: pid, role: kAXMenuRole, parent: parent),
              let items = value(menu, kAXVisibleChildrenAttribute) as? [AXUIElement] else { return [] }
        return items.prefix(96).compactMap { item in
            if let target, !CFEqual(item, target.element) { return nil }
            guard owns(item, pid: pid, role: kAXMenuItemRole, parent: menu), let title = label(item) else { return nil }
            var actions: CFArray?
            let enabled = value(item, kAXEnabledAttribute) as? Bool == true &&
                AXUIElementCopyActionNames(item, &actions) == .success &&
                (actions as? [String])?.contains(kAXPressAction as String) == true
            let shortcut = key(value(item, kAXMenuItemCmdCharAttribute) as? String,
                               virtualKey: value(item, kAXMenuItemCmdVirtualKeyAttribute) as? Int,
                               modifiers: value(item, kAXMenuItemCmdModifiersAttribute) as? Int)
            let marked = !(value(item, kAXMenuItemMarkCharAttribute) as? String ?? "").isEmpty
            return Command(barItem: parent, menu: menu, element: item, path: path, title: title,
                           shortcut: shortcut, enabled: enabled, marked: marked)
        }
    }

    static func validate(_ item: Command, current: [Command]) throws {
        guard current.count == 1, let only = current.first, item.matches(only) else {
            throw SideDiveInputWithheld("The visible menu command changed or closed. Observe the window again.")
        }
    }
}
