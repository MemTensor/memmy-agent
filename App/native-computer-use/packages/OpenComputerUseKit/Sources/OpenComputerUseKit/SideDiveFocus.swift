import AppKit
import ApplicationServices
import Foundation
import CryptoKit

// Only the revision is retained with an editor observation. The full document
// does not escape the action or bypass text_limit in a response.
struct EditorRevision: Equatable {
    private let digest: SHA256.Digest

    init(_ value: String) {
        digest = SHA256.hash(data: Data(value.utf8))
    }

    func requireUnchanged(_ text: String?) throws {
        guard let text, self == EditorRevision(text) else {
            throw SideDiveInputWithheld("The observed editor text changed or became unreadable. Observe the editor again before editing.")
        }
    }
}

// Keep names, hints and the input path available, even if a protected
// control's accessibility provider incorrectly exposes its contents.
enum AXTextPrivacy {
    static func protected(role: String?, subrole: String?, containsProtectedContent: @autoclosure () -> Bool) -> Bool {
        role == kAXSecureTextFieldSubrole as String || subrole == kAXSecureTextFieldSubrole as String
            || containsProtectedContent()
    }

    static func protected(_ element: AXUIElement) -> Bool {
        func read(_ name: String) -> CFTypeRef? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
            return value
        }
        return protected(role: read(kAXRoleAttribute) as? String, subrole: read(kAXSubroleAttribute) as? String,
                         containsProtectedContent: read(NSAccessibility.Attribute.containsProtectedContent.rawValue) as? Bool == true)
    }

    static func permits(_ attribute: String, protected: @autoclosure () -> Bool) -> Bool {
        switch attribute {
        case kAXValueAttribute, kAXSelectedTextAttribute, kAXSelectedTextRangeAttribute:
            return !protected()
        default:
            return true
        }
    }
}

var sideDiveSession: Bool { ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1" }

enum SideDiveFocus {
    static func describes(role: String, subrole: String?, traits: [String], focusedRange: CFRange?) -> Bool {
        guard subrole != kAXSecureTextFieldSubrole as String else { return false }
        return [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role)
            || (traits.contains("settable") && traits.contains("string"))
            || focusedRange != nil
    }
    static func focusedElement(pid: pid_t) -> AXUIElement? {
        let application = AXUIElementCreateApplication(pid)
        return AXWindowIdentity.copyElement(application, attribute: kAXFocusedUIElementAttribute)
    }

    static func hasSelfReportedFocus(_ element: AXUIElement) -> Bool {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXFocusedAttribute as CFString, &raw) == .success,
              let raw, CFGetTypeID(raw) == CFBooleanGetTypeID() else { return false }
        return CFBooleanGetValue(unsafeDowncast(raw, to: CFBoolean.self))
    }

    static func focusProofMatches(_ destination: AXUIElement, reported: [AXUIElement], selfProof: Bool?) -> Bool {
        guard reported.allSatisfy({ CFEqual($0, destination) }) else { return false }
        return selfProof ?? !reported.isEmpty
    }

    static func unchangedTarget(observed: AppSnapshot, current: AppSnapshot) -> Bool {
        switch (observed.focusedElement, current.focusedElement) {
        case (nil, nil): return true
        case let (before?, after?):
            guard CFEqual(before, after),
                  selectionMatches(expected: observed.focusedTextRange, actual: current.focusedTextRange) else { return false }
            // A selection can still occupy the same offsets after a live edit.
            if let prior = observed.focusedTextRevision { return prior == current.focusedTextRevision }
            if let selected = observed.selectedText {
                return current.selectedText.map { selected.utf16.elementsEqual($0.utf16) } == true
            }
            return true
        default: return false
        }
    }

    static func selectionMatches(expected: CFRange?, actual: CFRange?) -> Bool {
        guard let expected else { return true }
        guard let actual else { return false }
        return actual.location == expected.location && actual.length == expected.length
    }

    static func text(in element: AXUIElement) -> String? {
        guard !AXTextPrivacy.protected(element) else { return nil }
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &raw) == .success else {
            return nil
        }
        return raw as? String
    }

    static func selectedRange(in element: AXUIElement) -> CFRange? {
        guard !AXTextPrivacy.protected(element) else { return nil }
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
              let raw, CFGetTypeID(raw) == AXValueGetTypeID() else {
            return nil
        }
        var range = CFRange(location: 0, length: 0)
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range),
              range.location >= 0, range.length >= 0 else {
            return nil
        }
        return range
    }

}

struct SideDiveExpectedValue {
    let previous: String
    let expected: String

    init(previous: String, range: CFRange, replacement: String) {
        self.previous = previous
        expected = (previous as NSString).replacingCharacters(
            in: NSRange(location: range.location, length: range.length), with: replacement)
    }

    init(previous: String, wholeValue: String) {
        self.previous = previous
        expected = wholeValue
    }

    var shouldObserveChange: Bool { !previous.utf16.elementsEqual(expected.utf16) }
}
