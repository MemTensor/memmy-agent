import AppKit
import ApplicationServices

/// A background, per-window input may be perfectly valid and still invisible.
/// Activate only the observed window when it is already the app's key
/// window. Keep a receipt scoped to that one action and that exact target.
enum SideDiveReveal {
    static func obscured(_ bounds: CGRect, by windows: [[String: Any]]) -> Bool {
        guard !bounds.isEmpty, !bounds.isInfinite else { return false }
        return windows.contains { row in
            guard row[kCGWindowLayer as String] as? Int == 0,
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
                  row[kCGWindowIsOnscreen as String] as? Bool != false,
                  let raw = row[kCGWindowBounds as String] as? NSDictionary,
                  let other = CGRect(dictionaryRepresentation: raw) else { return false }
            return !bounds.intersection(other).isEmpty
        }
    }

    static func perform(covered: Bool, validate: () throws -> Bool, raise: () -> AXError) throws -> Bool {
        guard covered else { return false }
        guard try validate() else { throw SideDiveInputWithheld("The observed window changed before reveal.") }
        let result = raise()
        guard try validate() else { throw SideDiveInputWithheld("The observed window changed during reveal.") }
        // A window that has no raise action can still support targeted input.
        // A timed out provider may have processed the raise. Check it again.
        return result != .actionUnsupported && result != .notImplemented
    }

    // AXRaise can report success yet leave a background app below an
    // unrelated active app. Activate only our observed key window's owner.
    // Never retry activation or fight a third app for focus.
    static func acquire(pid: pid_t, front: () -> pid_t?, check: () throws -> Void,
                        activate: () -> Bool, wait: () -> Void) throws {
        guard let before = front() else { throw InputSimulation.UserInputYield(dispatched: false) }
        try check()
        if before == pid { return }
        guard front() == before, activate() else { throw InputSimulation.UserInputYield(dispatched: false) }
        for _ in 0..<15 {
            try check()
            let current = front()
            if current == pid { return }
            guard current == nil || current == before else { break }
            wait()
        }
        throw InputSimulation.UserInputYield(dispatched: false)
    }

    static func reveal(_ snapshot: AppSnapshot, presence: inout SideDiveGesture.UserPresence) throws -> Bool {
        guard presence.live, snapshot.mode == .accessibility,
              let window = snapshot.targetWindowElement, let id = snapshot.targetWindowID, id > 0,
              let bounds = snapshot.windowBounds, AXWindowIdentity.windowID(of: window) == id,
              let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], id)
                as? [[String: Any]] else { return false }
        guard obscured(bounds, by: above) else { return false }
        let pid = snapshot.app.pid
        let running = snapshot.app.runningApplication
        let app = AXUIElementCreateApplication(pid)
        let front = { NSWorkspace.shared.frontmostApplication?.processIdentifier }
        var activated = false
        if front() != pid, snapshot.targetWindowLayer == 0,
           let current = AXWindowIdentity.copyElement(app, attribute: kAXFocusedWindowAttribute),
           CFEqual(window, current) {
            try acquire(pid: pid, front: front, check: {
                guard !running.isTerminated, running.processIdentifier == pid,
                      AXWindowIdentity.windowID(of: window) == id,
                      let key = AXWindowIdentity.copyElement(app, attribute: kAXFocusedWindowAttribute),
                      CFEqual(window, key) else { throw SideDiveInputWithheld("The observed key window changed.") }
                try presence.check(pid: pid)
            }, activate: { running.activate(options: []) }, wait: { Thread.sleep(forTimeInterval: 0.012) })
            activated = true
        }
        let raised = try perform(covered: true, validate: {
            if activated && front() != pid { return false }
            var owner: pid_t = 0
            guard AXUIElementGetPid(window, &owner) == .success, owner == pid, pid > 0,
                  AXWindowIdentity.windowID(of: window) == id,
                  onScreenWindowCaptureCandidates(pid: pid).contains(where: { $0.windowID == id && $0.bounds == bounds })
            else { return false }
            try presence.check(pid: pid)
            return true
        }, raise: { AXUIElementPerformAction(window, kAXRaiseAction as CFString) })
        if activated && front() == pid {
            SideDiveDispatchClock.revealed(pid: pid, window: id)
        }
        return activated || raised
    }
}
