import AppKit
import ApplicationServices

/// Local continuity of one native insertion point. Never serialize the AX
/// element, its value or its text revision. The random identifier carries
/// no authority: each type_text still needs a new observation and PID check.
struct SideDiveEditor {
    struct Caret {
        let pid: pid_t
        let window: CGWindowID
        let element: AXUIElement
        let token: String
    }
    private var previous: Caret?

    static func eligible(role: String?, disabled: Bool, synthetic: Bool, web: Bool,
                         readable: Bool, selection: CFRange?) -> Bool {
        guard let selection, selection.location >= 0, selection.length == 0 else { return false }
        return role == kAXTextAreaRole as String && !disabled && !synthetic && !web && readable
    }

    mutating func observe(_ snapshot: AppSnapshot) -> [String: Any]? {
        let old = previous
        previous = nil
        guard snapshot.mode == .accessibility, let id = snapshot.targetWindowID,
              let root = snapshot.targetWindowElement, let index = snapshot.focusedElementIndex,
              let record = snapshot.elements[index],
              Self.eligible(role: record.role, disabled: record.controlDisabled,
                            synthetic: record.isSyntheticText, web: record.webAreaDepth != nil,
                            readable: record.textRevision != nil, selection: snapshot.focusedTextRange),
              let range = snapshot.focusedTextRange, let focus = snapshot.focusedElement,
              let field = record.element, CFEqual(focus, field),
              !AXTextPrivacy.protected(field), AXWindowIdentity.contains(field, in: root)
        else { return nil }
        let pid = snapshot.app.pid
        let caret: Caret
        if let old, old.pid == pid, old.window == id, CFEqual(old.element, field) {
            caret = old
        } else {
            caret = Caret(pid: pid, window: id, element: field, token: UUID().uuidString)
        }
        previous = caret
        return ["token": caret.token, "start": range.location]
    }
}
