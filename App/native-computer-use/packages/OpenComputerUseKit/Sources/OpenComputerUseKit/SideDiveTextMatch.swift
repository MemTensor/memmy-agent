import ApplicationServices
import Foundation

// Extra evidence for a live text-only result. Do not trigger AX reads, keep
// document content, or change dispatch/normal Computer Use for this check.
enum SideDiveTextMatch {
    static func versions(_ before: EditorRevision?, _ current: EditorRevision?, _ after: EditorRevision?,
                         _ expected: SideDiveExpectedValue?) -> Bool {
        guard let before, before == current, let after, let expected,
              expected.shouldObserveChange, before != after else { return false }
        return before == EditorRevision(expected.previous) && after == EditorRevision(expected.expected)
    }

    static func verified(source: AppSnapshot, current: AppSnapshot, after: AppSnapshot,
                         sourceIndex: String?, element: AXUIElement?,
                         expected: SideDiveExpectedValue?) -> Bool {
        guard let element, let window = source.targetWindowID, window > 0,
              let original = source.observationID, let updated = after.observationID, original != updated,
              let index = sourceIndex.map({ Int($0) }) ?? source.focusedElementIndex,
              let start = source.elements[index], let field = start.element, CFEqual(element, field),
              let root = source.targetWindowElement else { return false }

        func revision(_ view: AppSnapshot) -> EditorRevision? {
            guard view.mode == .accessibility, view.targetWindowID == window, view.app.pid == source.app.pid,
                  let other = view.targetWindowElement, CFEqual(root, other) else { return nil }
            var found: ElementRecord?
            for record in view.elements.values {
                guard let candidate = record.element, CFEqual(element, candidate) else { continue }
                guard found == nil, !record.controlDisabled, !record.isSyntheticText, record.webAreaDepth == nil,
                      record.role == start.role,
                      record.role == kAXTextAreaRole as String || record.role == kAXTextFieldRole as String else { return nil }
                found = record
            }
            return found?.textRevision
        }

        return versions(revision(source), revision(current), revision(after), expected)
    }
}
