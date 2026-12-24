import AppKit
import ApplicationServices
import Foundation
import Carbon.HIToolbox
import MemmyComputerUseKit

/// A best-effort, read-only hint for the foreground Settings window. Never ask
/// for AX access here, read editable values, send UI strings, or operate a control.
enum SideDiveSettingsGuide {
    typealias Hint = SideDiveGuideHint
    typealias Control = SideDiveGuideControl
    private struct Item {
        let role: String
        let label: String
        let frame: CGRect
        let enabled: Bool
        let selected: Bool
        let toggle: Bool?
        let inside: Bool
        var button: Bool { role == "AXButton" || role == "AXMenuItem" }
        func matches(_ labels: String...) -> Bool { labels.contains(label) }
        func hint(_ step: String) -> Hint {
            Hint(step: step, frame: enabled ? frame : nil)
        }
    }

    private static func attribute(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        guard AXUIElementCopyAttributeValue(node, key as CFString, &result) == .success else { return nil }
        return result
    }

    private static func rect(_ node: AXUIElement) -> CGRect? {
        guard let p = attribute(node, "AXPosition"), let s = attribute(node, "AXSize"),
              CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(p as! AXValue, .cgPoint, &point),
              AXValueGetValue(s as! AXValue, .cgSize, &size),
              point.x.isFinite, point.y.isFinite, size.width.isFinite, size.height.isFinite else { return nil }
        return CGRect(origin: point, size: size)
    }

    static func read(pid: pid_t, bounds: CGRect, kind: String) -> Hint? {
        guard !IsSecureEventInputEnabled(), AXIsProcessTrusted(), NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.08)
        guard let raw = attribute(app, "AXFocusedWindow"), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        let window = raw as! AXUIElement
        guard let frame = rect(window), bounds.intersects(frame) else { return nil }
        var items: [Item] = []
        var seen = 0
        let start = ProcessInfo.processInfo.systemUptime
        var modal = false
        var incomplete = false
        var applicantInSheet = false
        func visit(_ node: AXUIElement, depth: Int, inSheet: Bool = false) {
            guard depth < 28, seen < 600, ProcessInfo.processInfo.systemUptime - start < 0.38 else {
                incomplete = true
                return
            }
            seen += 1
            guard let role = attribute(node, "AXRole") as? String else { return }
            let inside = inSheet || role == "AXSheet" || role == "AXDialog" ||
                (role == "AXWindow" && attribute(node, "AXSubrole") as? String == "AXDialog")
            if inside { modal = true }
            if ["AXStaticText", "AXButton", "AXMenuItem", "AXCheckBox", "AXSwitch", "AXTextField", "AXRow", "AXWindow", "AXSheet", "AXRadioButton"].contains(role),
               let r = rect(node), !r.isEmpty, bounds.insetBy(dx: -40, dy: -40).intersects(r) {
                var label = (attribute(node, "AXTitle") as? String) ?? ""
                if label.isEmpty { label = (attribute(node, "AXDescription") as? String) ?? "" }
                if label.isEmpty && role == "AXStaticText" { label = (attribute(node, "AXValue") as? String) ?? "" }
                if role == "AXTextField", attribute(node, "AXSubrole") as? String == "AXSearchField" { label = "search" }
                label = Control.normalize(label)
                if inside && role == "AXStaticText" && ["memmy", "memmyapp"].contains(label) &&
                    r.minY < frame.minY + frame.height * 0.4 { applicantInSheet = true }
                let enabled = (attribute(node, "AXEnabled") as? Bool) ?? true
                let selected = role == "AXRow" && (attribute(node, "AXSelected") as? Bool == true)
                let toggle = ["AXCheckBox","AXSwitch","AXRadioButton"].contains(role) ? attribute(node,"AXValue") as? Bool : nil
                items.append(Item(role: role, label: label, frame: r, enabled: enabled, selected: selected,
                                  toggle: toggle, inside: inside))
            }
            if ["AXTextField", "AXTextArea", "AXStaticText", "AXWebArea", "AXSecureTextField"].contains(role) { return }
            for child in (attribute(node, "AXChildren") as? [AXUIElement]) ?? [] {
                visit(child, depth: depth + 1, inSheet: inside)
            }
        }
        // A sheet can be exposed separately from AXChildren. Read it first so
        // a long Settings sidebar cannot consume its traversal budget.
        let sheets = attribute(window, "AXSheets") as? [AXUIElement] ?? []
        if let sheet = sheets.first { visit(sheet, depth: 0, inSheet: true) }
        else { visit(window, depth: 0) }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
        let buttons = items.filter(\.button)
        let names = items.filter { $0.matches("memmy", "memmyapp") }
        // A Memmy row behind someone else's sheet is not the requester.
        let sheet = items.filter { !modal || $0.inside }
        if kind == "control" {
            let request = applicantInSheet || sheet.contains { Control.isRequest($0.label) }
            let controls = sheet.filter { $0.button || $0.toggle != nil }.map {
                Control($0.label, $0.frame, enabled: $0.enabled, toggle: $0.toggle)
            }
            if let hint = Control.sheet(controls, requester: request) { return hint }
        }
        guard !incomplete else { return nil }
        func isPane(_ title: String) -> Bool {
            kind == "control" ? Control.isControlPane(title) :
                ["录屏与系统录音","屏幕与系统录音","screen&systemaudiorecording","screenandsystemaudiorecording"].contains(title)
        }
        let title = Control.normalize(attribute(window, "AXTitle") as? String ?? "")
        guard isPane(title) || items.contains(where: { isPane($0.label) }) else { return nil }
        if let open = buttons.first(where: { $0.matches("打开","open") }) {
            if open.enabled, names.count == 1, items.contains(where: { $0.selected && $0.frame.contains(names[0].frame.centerPoint) }) {
                return open.hint("open")
            }
            let search = items.last { $0.role == "AXTextField" && $0.matches("search","搜索","搜索应用程序") }
            return search?.hint("search") ?? Hint(step: "search")
        }
        let recent = buttons.filter { $0.role == "AXMenuItem" && $0.matches("memmy","memmyapp") }
        if recent.count == 1 { return recent[0].hint("recent") }
        if let choose = buttons.first(where: { $0.role == "AXMenuItem" && $0.matches("选取app","chooseapp") }) {
            return choose.hint("browse")
        }
        guard !modal else { return nil }
        // The row's information button can expose the same name as its title.
        let titles = kind == "control" ? names.filter { $0.role == "AXStaticText" } : names
        if titles.count == 1, let name = titles.first {
            if kind == "screen" {
                let switches = items.filter { ["AXCheckBox","AXSwitch"].contains($0.role) && $0.toggle != true && abs(name.frame.midY - $0.frame.midY) < 24 }
                return switches.count == 1 ? switches[0].hint("screen") : Hint(step: "screen")
            }
            let row = items.first { $0.role == "AXRow" && $0.frame.contains(name.frame.centerPoint) }
            if row?.selected == true,
               let remove = buttons.first(where: { $0.enabled && $0.matches("−","-","移除","remove") }) {
                // macOS exposes the minus as a single 1 pt high stroke.
                return Hint(step: "minus", frame: remove.frame.insetBy(dx: -3, dy: -max(0, (14 - remove.frame.height) / 2)))
            }
            return Control.existingRow(name: name.frame, row: row?.frame, in: bounds)
        }
        guard names.isEmpty else { return nil }
        let add = buttons.filter { $0.matches("+","＋","添加","add","添加app","addapp") }
        return add.count == 1 ? add[0].hint("add") : nil
    }
}

private extension CGRect {
    var centerPoint: CGPoint { CGPoint(x: midX, y: midY) }
}
