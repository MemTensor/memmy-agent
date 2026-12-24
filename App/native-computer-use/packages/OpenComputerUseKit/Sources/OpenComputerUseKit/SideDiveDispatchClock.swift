
import ApplicationServices
import Foundation
import os

// Local to a single live tool call. The worker may outlive the panel or handle
// a second input. Neither the timestamp nor the last action is process-global.
enum SideDiveDispatchClock {
    private struct Edge: Sendable {
        let source: String
        let at: UInt64
    }

    private struct Scope: Sendable {
        let now: @Sendable () -> UInt64
        let first = OSAllocatedUnfairLock(initialState: Optional<Edge>.none)
        let reveal = OSAllocatedUnfairLock(initialState: Optional<(Int, Int)>.none)

        func record(_ source: String, _ at: UInt64) {
            first.withLock { edge in
                if edge == nil { edge = Edge(source: source, at: at) }
            }
        }
    }

    @TaskLocal private static var scope: Scope?

    static func revealed(pid: pid_t, window: CGWindowID) {
        guard pid > 0, window > 0 else { return }
        scope?.reveal.withLock { $0 = (Int(pid), Int(window)) }
    }

    static var hasPostedEvent: Bool? {
        scope?.first.withLock { $0?.source == "event_post" }
    }

    static func microseconds(_ ns: UInt64) -> UInt64 {
        ns / 1000 + (ns % 1000 >= 500 ? 1 : 0)
    }

    static func measure(action: String, live: Bool,
                        now: @escaping @Sendable () -> UInt64 = { DispatchTime.now().uptimeNanoseconds },
                        _ operation: () -> ToolCallResult) -> ToolCallResult {
        guard live, action != "list_apps", action != "get_app_state" else {
            return scope == nil ? operation() : $scope.withValue(nil, operation: operation)
        }
        let clock = Scope(now: now)
        let started = now()
        let result = $scope.withValue(clock, operation: operation)
        guard !result.isError, var metadata = result.metadata,
              var native = metadata["memmyComputerUse"] as? [String: Any],
              native["actionDispatched"] as? Bool == true else { return result }
        let edge = clock.first.withLock { $0 }
        let stamp = edge.flatMap { $0.at >= started ? $0 : nil }
        native["liveDispatchTime"] = [
            "action": action,
            "startUs": microseconds(started),
            "issuedUs": microseconds(stamp?.at ?? started),
            "source": stamp?.source ?? "native_start",
        ] as [String: Any]
        if let (pid, window) = clock.reveal.withLock({ $0 }),
           (native["pid"] as? NSNumber)?.intValue == pid,
           (native["targetWindowID"] as? NSNumber)?.intValue == window {
            native["liveRevealedWindow"] = window
        }
        metadata["memmyComputerUse"] = native
        return ToolCallResult(content: result.content, isError: result.isError, metadata: metadata)
    }

    // Read before calling the OS, retain only after a successful return.
    // A release, readback, or later character must not replace the first edge.
    static func post(_ send: () throws -> Void) rethrows {
        guard let scope else { return try send() }
        let at = scope.now()
        try send()
        scope.record("event_post", at)
    }

    static func accessibility(_ send: () -> AXError) -> AXError {
        guard let scope else { return send() }
        let at = scope.now()
        let result = send()
        if result == .success { scope.record("ax_request", at) }
        return result
    }
}
