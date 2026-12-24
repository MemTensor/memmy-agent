import Darwin
import Foundation

// The short-lived MCP client can exit before its AppAgent sends the last
// key-up or mouse-up. Separate turns may run in separate agent processes.
// Hold one per-user kernel lock in the agent doing the actual input.
enum SideDiveInputLease {
    static func perform<T>(action: String, _ operation: () throws -> T) throws -> T {
        guard action != "get_app_state", action != "list_apps",
              let live = getenv("OPEN_COMPUTER_USE_SIDE_DIVE"), String(cString: live) == "1" else {
            return try operation()
        }

        let fd = try acquire()
        // The operation unwinds its gesture and focus defers before this
        // close. Never unlink the file or reclaim another process's lock.
        defer { _ = Darwin.close(fd) }
        var status = stat()
        guard Darwin.fstat(fd, &status) == 0, status.st_uid == geteuid(), status.st_nlink == 1,
              status.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG), status.st_mode & 0o077 == 0 else {
            throw SideDiveInputWithheld("SideDive could not reserve input. No action was sent.")
        }
        try checkRequest()
        return try operation()
    }

    private static func checkRequest() throws {
        do {
            try Task.checkCancellation()
            try SideDiveGesture.checkLiveRequest()
        } catch {
            throw SideDiveInputWithheld("SideDive input was cancelled before dispatch.")
        }
    }

    private static func acquire() throws -> Int32 {
        // Unlike the socket path, this path must never depend on the worker,
        // session or temporary directory. The lock file contains no data.
        guard let directory = FileManager.default.urls(for: .applicationSupportDirectory,
                                                       in: .userDomainMask).first else {
            throw SideDiveInputWithheld("SideDive could not reserve input. No action was sent.")
        }
        // All installed versions must contend for the same cross-process input lease.
        let path = directory.appendingPathComponent(".ai.memtensor.memmate.sky-dive-input.lock").path
        let flags = O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_EXLOCK | O_NONBLOCK
        // Give a cancelled gesture a few ticks to release. Timing out only
        // rejects this new request. It never permits unlocked execution.
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(250))
        repeat {
            try checkRequest()
            let fd = Darwin.open(path, flags, mode_t(0o600))
            if fd >= 0 { return fd }
            let failure = errno
            guard failure == EWOULDBLOCK || failure == EINTR else {
                throw SideDiveInputWithheld("SideDive could not reserve input. No action was sent.")
            }
            usleep(10_000)
        } while ContinuousClock.now < deadline
        throw SideDiveInputWithheld("Previous SideDive input is still active. No new action was sent.")
    }
}
