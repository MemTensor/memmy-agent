import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

package enum SideDiveControlPermissions {
    // Always execute in the caller's process. A cached History agent may
    // have been launched with different grants or before a Settings change.
    package static func current() -> [String: Any] {
        payload(requestAccessibility: false) { _ in
            ["accessibility": AXIsProcessTrusted(),
             "screenRecording": CGPreflightScreenCaptureAccess()]
        }
    }

    package static func payload(requestAccessibility: Bool, history: (Bool) -> [String: Any]) -> [String: Any] {
        let scoped: Bool
        if #available(macOS 27.3, *) { scoped = true } else { scoped = false }
        return payload(requestAccessibility: requestAccessibility, history: history, scoped: scoped,
                       isTrusted: AXIsProcessTrustedWithOptions, canPost: CGPreflightPostEventAccess)
    }

    static func payload(requestAccessibility: Bool, history: (Bool) -> [String: Any], scoped: Bool,
                        isTrusted: (CFDictionary?) -> Bool, canPost: () -> Bool) -> [String: Any] {
        // Keep History's general AX result for clients with access to selected apps.
        // Only one of the general and all-applications checks may ever prompt.
        var result = history(requestAccessibility && !scoped)
        if scoped {
            // An unavailable SDK symbol gives us no evidence of a limited grant.
            result["allApplications"] = allApplicationsOptions(prompt: requestAccessibility).map(isTrusted)
        } else {
            result["allApplications"] = result["accessibility"] as? Bool == true
        }
        result["postEventAccess"] = canPost()
        return result
    }

    private static func allApplicationsOptions(prompt: Bool) -> CFDictionary? {
        // The build also supports SDKs before 27.3. Resolve the public AXUIElement.h
        // constants at runtime, never guess their values or fall back to general trust.
        func constant(_ name: String) -> CFString? {
            guard let address = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else { return nil }
            return address.load(as: Unmanaged<CFString>?.self)?.takeUnretainedValue()
        }
        guard let promptKey = constant("kAXTrustedCheckOptionPrompt"),
              let target = constant("kAXTrustedCheckOptionTargetBundleIdentifier"),
              let all = constant("kAXTrustedCheckTargetAllApplications") else { return nil }
        let options: [String: Any] = [target as String: all, promptKey as String: prompt]
        return options as CFDictionary
    }
}
