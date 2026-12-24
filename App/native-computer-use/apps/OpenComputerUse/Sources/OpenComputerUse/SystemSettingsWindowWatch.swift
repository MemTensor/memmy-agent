import AppKit
import CoreGraphics
import Foundation

/// Legacy watchers emit only bounds. SideDive can opt in to sanitized
/// control hints for Settings. Neither reader requests new permissions.
enum SystemSettingsWindowWatch {
    private struct Frame: Equatable {
        let x: Int
        let y: Int
        let width: Int
        let height: Int

        var json: String { "{\"x\":\(x),\"y\":\(y),\"width\":\(width),\"height\":\(height)}" }

        init(_ rect: CGRect) {
            x = Int(rect.minX.rounded())
            y = Int(rect.minY.rounded())
            width = Int(rect.width.rounded())
            height = Int(rect.height.rounded())
        }
    }

    @MainActor static func run(watch: Bool) {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        if watch, version.majorVersion == 27, version.minorVersion == 3,
           let kind = ProcessInfo.processInfo.environment["MEMMY_SIDE_DIVE_GUIDE"],
           ["control","screen"].contains(kind) {
            observeControls(kind)
            return
        }
        var previous: Frame?
        var emitted = false
        repeat {
            let current = visibleWindow()
            if !emitted || current != previous {
                let line = (current?.json ?? "null") + "\n"
                FileHandle.standardOutput.write(Data(line.utf8))
                previous = current
                emitted = true
            }
            if watch { Thread.sleep(forTimeInterval: 0.12) }
        } while watch
    }

    @MainActor private static func observeControls(_ kind: String) {
        let vision = kind == "control" ? SideDiveGuideVision() : nil
        if vision != nil { _ = NSApplication.shared.setActivationPolicy(.prohibited) }
        var previous = ""
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        var lastRead = 0.0
        var axHint: SideDiveSettingsGuide.Hint?
        var lastBounds: Frame?
        while true {
            autoreleasepool {
                let frame = visibleWindow()
                var line = "null"
                if frame != lastBounds || frame == nil {
                    lastBounds = frame
                    lastRead = 0
                    axHint = nil
                    vision?.clear()
                }
                if let frame {
                    var hint: SideDiveSettingsGuide.Hint?
                    if let app = NSWorkspace.shared.frontmostApplication, app.bundleIdentifier == "com.apple.systempreferences" {
                        let time = ProcessInfo.processInfo.systemUptime
                        let bounds = CGRect(x: frame.x, y: frame.y, width: frame.width, height: frame.height)
                        if time - lastRead >= 0.30 {
                            lastRead = time
                            axHint = SideDiveSettingsGuide.read(pid: app.processIdentifier, bounds: bounds, kind: kind)
                        }
                        hint = axHint
                        if axHint == nil || (axHint?.step == "review" && axHint?.checked == nil) {
                            let visual = vision?.read(pid: app.processIdentifier, bounds: bounds)
                            if axHint == nil || visual?.step == "review" { hint = visual ?? axHint }
                        } else { vision?.clear() }
                    } else {
                        axHint = nil
                        lastRead = 0
                        vision?.clear()
                    }
                    let json = (try? encoder.encode(hint)).flatMap { String(data: $0, encoding: .utf8) } ?? "null"
                    line = "{\"window\":\(frame.json),\"hint\":\(json)}"
                }
                if line != previous {
                    FileHandle.standardOutput.write(Data((line + "\n").utf8))
                    previous = line
                }
            }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.12))
        }
    }

    private static func visibleWindow() -> Frame? {
        let pids = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences")
            .map(\.processIdentifier))
        guard !pids.isEmpty,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }

        // The privacy list is the largest normal Settings window. Sheets and
        // transient overlays must not pull the accessory away from that list.
        let candidates = windows.compactMap { info -> CGRect? in
            guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pids.contains(pid),
                  let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
                  let dictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary),
                  bounds.width >= 500, bounds.height >= 400,
                  bounds.origin.x.isFinite, bounds.origin.y.isFinite,
                  bounds.width.isFinite, bounds.height.isFinite else { return nil }
            return bounds
        }
        guard let largest = candidates.max(by: { $0.width * $0.height < $1.width * $1.height }) else { return nil }
        return Frame(largest)
    }
}
