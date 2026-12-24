import AppKit
import ApplicationServices

// The item is addressed by the observed AX object, not by its name, row
// number or the word "selected" in a tree. A selected descendant in a
// different row and an unreported/partial selection both fail closed.
enum FileSelectionPolicy {
    static func exact<Item>(_ item: Item, reports: [[Item]], selected: Bool?,
                            equal: (Item, Item) -> Bool) -> Bool {
        !reports.isEmpty && selected != false &&
            reports.allSatisfy { $0.count == 1 && equal($0[0], item) }
    }

    static func eligible(role: String?, enabled: Bool, direct: Bool, title: String?, frame: CGRect?,
                         actions: [String], window: CGRect) -> Bool {
        guard enabled, direct, let title, !title.isEmpty, title.utf8.count <= 256,
              let role, ["AXRow", "AXCell", "AXImage", "AXStaticText"].contains(role),
              !actions.contains(kAXPressAction as String), let frame, !frame.isEmpty, !frame.isInfinite,
              !window.isInfinite, !window.isEmpty, CGRect(origin: .zero, size: window.size).contains(frame)
        else { return false }
        return true
    }

    static func request(_ raw: Any?, live: Bool) -> Bool {
        guard live, let flag = raw as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { return false }
        return flag.boolValue
    }
}

// Retain a single probe for the very next key request. The public result
// contains only the two observation/index pairs. No filename, URL or AX
// references cross the bridge. Neither a probe nor a receipt sends input.
struct SideDiveFileSelection {
    let source: String
    let from: String
    let pid: pid_t
    let id: CGWindowID
    let window: AXUIElement
    let bounds: CGRect
    let title: String?
    let target: AXUIElement
    let owner: AXUIElement
    let role: String
    let label: String
    let frame: CGRect
    let filename: String
    private(set) var observed = ""
    private(set) var index = -1
    var presence = SideDiveGesture.UserPresence(live: true)

    private static func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
        case .success: if let value { return value }
        case .attributeUnsupported: return nil
        default: break
        }
        throw SideDiveInputWithheld("The selection is unavailable.")
    }

    // The focused selection container itself must report exactly one
    // selected child/row. AXSelected alone cannot exclude a second item.
    private static func container(_ element: AXUIElement, window: AXUIElement) -> AXUIElement? {
        var current = element
        for _ in 0..<12 {
            guard let parent = AXWindowIdentity.copyElement(current, attribute: kAXParentAttribute),
                  !CFEqual(parent, current), !CFEqual(parent, window),
                  let role = try? attribute(parent, kAXRoleAttribute) as? String else { return nil }
            if ["AXList", "AXGrid", "AXTable", "AXOutline"].contains(role) { return parent }
            guard ["AXGroup", "AXRow", "AXCell", "AXLayoutItem"].contains(role) else { return nil }
            current = parent
        }
        return nil
    }

    static func begin(_ prior: AppSnapshot?, checked: AppSnapshot, record: ElementRecord,
                      source: String, from: String) -> Self? {
        guard let prior, prior.observationID == source, !source.isEmpty, let n = Int(from),
              let original = prior.elements[n], let target = original.element, let role = original.role,
              let label = original.controlLabel, let frame = original.localFrame,
              let window = prior.targetWindowElement, let id = prior.targetWindowID, let bounds = prior.windowBounds,
              !AXTextPrivacy.protected(target), let owner = container(target, window: window),
              let filename = try? attribute(target, "AXFilename") as? String, !filename.isEmpty,
              filename.utf8.count <= 1024 else { return nil }
        var probe = Self(source: source, from: from, pid: prior.app.pid, id: id, window: window, bounds: bounds,
                         title: prior.windowTitle, target: target, owner: owner, role: role, label: label,
                         frame: frame, filename: filename)
        guard probe.item(in: prior)?.index == n, probe.item(in: checked) === record,
              probe.foreground(), (try? probe.presence.check(pid: probe.pid)) != nil else { return nil }
        return probe
    }

    private func foreground() -> Bool {
        guard !Task.isCancelled, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              let key = AXWindowIdentity.copyElement(AXUIElementCreateApplication(pid), attribute: kAXFocusedWindowAttribute)
        else { return false }
        guard CFEqual(key, window), AXWindowIdentity.windowID(of: key) == id,
              let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], id)
                as? [[String: Any]], !SideDiveReveal.obscured(bounds, by: above) else { return false }
        do {
            if let sheets = try Self.attribute(window, "AXSheets") {
                guard let list = sheets as? [AnyObject], list.isEmpty else { return false }
            }
            return true
        } catch { return false }
    }

    private func item(in state: AppSnapshot) -> ElementRecord? {
        guard state.mode == .accessibility, state.liveSheet == nil, state.app.pid == pid, state.targetWindowID == id, state.windowBounds == bounds,
              state.windowTitle == title, state.screenshotPNGData != nil, let root = state.targetWindowElement,
              CFEqual(root, window), !state.elements.values.contains(where: {
                  $0.visibleMenuCommand != nil || $0.role == "AXSheet" || $0.role == "AXMenu"
              })
        else { return nil }
        let same = state.elements.values.filter { e in e.element.map { CFEqual($0, target) } == true }
        guard same.count == 1, let record = same.first, (0..<2500).contains(record.index),
              record.controlLabel == label, record.role == role, record.localFrame == frame,
              FileSelectionPolicy.eligible(role: role, enabled: !record.controlDisabled,
                  direct: !record.isSyntheticText && record.webAreaDepth == nil, title: label,
                  frame: frame, actions: record.rawActions, window: bounds) else { return nil }
        return record
    }

    mutating func observe(_ state: AppSnapshot) -> [String: String]? {
        guard let id = state.observationID, !id.isEmpty, id != source, let record = item(in: state),
              (try? check(state)) != nil else { return nil }
        observed = id
        index = record.index
        return ["source": source, "from": from, "observed": id, "index": String(index)]
    }

    func retained(by prior: AppSnapshot?, observation: String?, windowID: CGWindowID?) -> Bool {
        guard !observed.isEmpty, observed == observation, id == windowID, let prior,
              prior.observationID == observed, item(in: prior)?.index == index else { return false }
        return foreground()
    }

    private func exactFrame() throws -> Bool {
        var point = CGPoint.zero
        var size = CGSize.zero
        guard let pos = try Self.attribute(target, kAXPositionAttribute),
              let dim = try Self.attribute(target, kAXSizeAttribute),
              CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(dim) == AXValueGetTypeID(),
              AXValueGetValue(unsafeDowncast(pos, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeDowncast(dim, to: AXValue.self), .cgSize, &size)
        else { return false }
        return windowRelativeFrame(elementFrame: CGRect(origin: point, size: size), windowBounds: bounds) == frame
    }

    // First on the post-click observation; again against the freshly
    // validated key snapshot before *each* down and before issuing a receipt.
    mutating func check(_ state: AppSnapshot) throws {
        let failure = SideDiveInputWithheld("The current file selection could not be verified.")
        guard foreground(), item(in: state) != nil, state.focusedTextRange == nil, !state.usesSelfReportedTextFocus,
              let focus = state.focusedElement, CFEqual(focus, owner) || CFEqual(focus, target),
              let current = Self.container(target, window: window), CFEqual(current, owner),
              AXWindowIdentity.contains(owner, in: window), AXWindowIdentity.contains(target, in: window),
              !AXTextPrivacy.protected(target), try exactFrame(),
              try Self.attribute(target, "AXFilename") as? String == filename,
              try Self.attribute(target, kAXRoleAttribute) as? String == role else { throw failure }
        if let enabled = try Self.attribute(target, kAXEnabledAttribute) {
            guard CFGetTypeID(enabled) == CFBooleanGetTypeID(), enabled as? Bool == true else { throw failure }
        }
        var reports: [[AXUIElement]] = []
        for key in [kAXSelectedChildrenAttribute, kAXSelectedRowsAttribute] {
            guard let value = try Self.attribute(owner, key) else { continue }
            guard let items = value as? [AnyObject], items.count == 1, let item = items.first,
                  CFGetTypeID(item) == AXUIElementGetTypeID() else { throw failure }
            reports.append([unsafeDowncast(item, to: AXUIElement.self)])
        }
        let selected = try Self.attribute(target, kAXSelectedAttribute)
        if let selected, CFGetTypeID(selected) != CFBooleanGetTypeID() { throw failure }
        guard FileSelectionPolicy.exact(target, reports: reports, selected: selected as? Bool, equal: { CFEqual($0, $1) }),
              let liveFocus = AXWindowIdentity.copyElement(AXUIElementCreateApplication(pid),
                                                           attribute: kAXFocusedUIElementAttribute),
              CFEqual(liveFocus, focus), foreground() else { throw failure }
        try presence.check(pid: pid)
    }
}
