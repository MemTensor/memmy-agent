import AppKit
import Carbon.HIToolbox
import MemmyComputerUseKit
@preconcurrency import ScreenCaptureKit
import Vision
import CoreML

/// AX cannot read Settings before the first device-control grant. If screen
/// recording is already allowed, inspect only the foreground permission pane.
/// Capture is restricted to verified Settings windows. No audio, disk,
/// model calls or permission requests.
@MainActor
final class SideDiveGuideVision {
    typealias Control = SideDiveGuideControl
    typealias Hint = SideDiveGuideHint
    private var pending: Task<Void, Never>?
    private var last: (hint: Hint?, time: Double)?
    private var generation: UInt = 0
    private var nextRead = 0.0

    func clear() {
        if (pending != nil && pending?.isCancelled == false) || last != nil {
            generation &+= 1
            pending?.cancel()
            last = nil
            nextRead = 0
        }
    }

    private static func allowed(_ pid: pid_t) -> Bool {
        guard let app = NSWorkspace.shared.frontmostApplication,
              app.processIdentifier == pid, app.bundleIdentifier == "com.apple.systempreferences",
              !IsSecureEventInputEnabled() else { return false }
        return CGPreflightScreenCaptureAccess()
    }

    func read(pid: pid_t, bounds: CGRect) -> Hint? {
        guard Self.allowed(pid) else { clear(); return nil }
        let now = ProcessInfo.processInfo.systemUptime
        if pending == nil, now >= nextRead {
            let stamp = generation
            nextRead = now + 0.48
            pending = Task { [weak self] in
                let hint = try? await Self.capture(pid: pid, bounds: bounds)
                guard let self else { return }
                self.pending = nil
                guard self.generation == stamp, Self.allowed(pid) else { return }
                self.last = (hint, now)
            }
        }
        guard let last, now - last.time < 1.25 else { return nil }
        return last.hint
    }

    private static func capture(pid: pid_t, bounds: CGRect) async throws -> Hint? {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        let windows = content.windows.filter { $0.owningApplication?.processID == pid && $0.isOnScreen }
        let panes = windows.filter { $0.windowLayer == 0 && $0.frame.equalTo(bounds) &&
            Control.isControlPane($0.title ?? "") }
        guard panes.count == 1, let pane = panes.first, allowed(pid), !Task.isCancelled else { return nil }
        // A menu or a modal sheet can have its own window. Never annotate a
        // button in the background if an unrecognised dialog is above it.
        let front = windows.prefix(while: { $0.windowID != pane.windowID }).first {
            $0.frame.width >= 90 && $0.frame.height >= 24 && bounds.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY))
        }
        let window = front ?? pane
        let frame = window.frame
        guard frame.width <= 2400, frame.height <= 1800,
              front == nil || (window.title ?? "").isEmpty || Control.isControlPane(window.title ?? "") ||
                Control.isRequest(Control.normalize(window.title ?? "")) else { return nil }
        guard let display = content.displays.first(where: { $0.frame.contains(CGPoint(x: frame.midX, y: frame.midY)) }) else {
            return nil
        }
        // Window-style capture can return the parent composition for a sheet
        // even when SCWindow.frame describes just the sheet. Use a fixed crop
        // in display coordinates and include only the verified Settings windows.
        let rect = frame.intersection(display.frame)
        guard !rect.isEmpty else { return nil }
        let filter = SCContentFilter(display: display, including: front == nil ? [pane] : [pane, window])
        let scale = CGFloat(filter.pointPixelScale)
        let config = SCStreamConfiguration()
        config.sourceRect = rect.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
        config.width = Int((rect.width * scale).rounded())
        config.height = Int((rect.height * scale).rounded())
        config.ignoreShadowsDisplay = true
        config.showsCursor = false
        config.capturesAudio = false
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard !Task.isCancelled, allowed(pid) else { return nil }
        let isPane = front == nil
        return await Task.detached(priority: .userInitiated) {
            autoreleasepool { recognize(image, in: rect, isPane: isPane) }
        }.value
    }

    nonisolated static func recognize(_ image: CGImage, in rect: CGRect, isPane: Bool) -> Hint? {
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        request.usesLanguageCorrection = false
        request.recognitionLevel = .accurate
        // Avoid a multi-second model compilation on the first permission dialog.
        if let devices = try? request.supportedComputeStageDevices {
            for (stage, candidates) in devices {
                if let cpu = candidates.first(where: { if case .cpu = $0 { return true }; return false }) {
                    request.setComputeDevice(cpu, for: stage)
                }
            }
        }
        request.customWords = ["Memmy", "Memmy.app", "覆盖系统保护", "允许系统与App保护覆盖", "撤销"]
        do { try VNImageRequestHandler(cgImage: image).perform([request]) }
        catch { return nil }
        let labels: [Control] = (request.results ?? []).compactMap { result in
            guard let text = result.topCandidates(1).first, text.confidence >= 0.3 else { return nil }
            let box = result.boundingBox
            let frame = CGRect(x: rect.minX + box.minX * rect.width, y: rect.minY + (1 - box.maxY) * rect.height,
                               width: box.width * rect.width, height: box.height * rect.height)
            return Control(text.string, frame.insetBy(dx: -3, dy: -2))
        }
        if let hint = Control.visibleControls(labels, isPane: isPane, bounds: rect) { return hint }
        guard isPane, labels.contains(where: { Control.isControlPane($0.label) }),
              !labels.contains(where: { $0.isMemmy || $0.label.contains("取消") || $0.label == "cancel" ||
                  $0.label.contains("允许系统") || $0.label.contains("覆盖系统保护") }) else { return nil }
        return addGlyph(image, in: rect).map { Hint(step: "add", frame: $0) }
    }

    // Vision often skips the single '+' character. Require a unique cross
    // with a matching minus on the same baseline. Never use a fixed position.
    nonisolated static func addGlyph(_ image: CGImage, in rect: CGRect) -> CGRect? {
        let w = Int(rect.width), h = Int(rect.height)
        guard w >= 500, h >= 400, w <= 2400, h <= 1800 else { return nil }
        var pixels = [UInt8](repeating: 0, count: w * h)
        let rendered = pixels.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(data: bytes.baseAddress, width: w, height: h, bitsPerComponent: 8,
                bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard rendered else { return nil }
        var match: CGPoint?
        for y in 80..<(h - 8) {
            for x in 8..<(w - 40) {
                let i = y*w + x
                let base = Int(pixels[i - 4*w - 4])
                let center = Int(pixels[i])
                guard abs(center - base) > 54 else { continue }
                let sign = center > base ? 1 : -1
                func ink(_ dx: Int, _ dy: Int) -> Int { (Int(pixels[i + dy*w + dx]) - base) * sign }
                guard min(ink(3,0),ink(-3,0),ink(0,3),ink(0,-3)) > 32,
                      max(abs(ink(3,3)),abs(ink(-3,3)),abs(ink(3,-3)),abs(ink(-3,-3)),
                          abs(ink(6,0)),abs(ink(-6,0)),abs(ink(0,6)),abs(ink(0,-6))) < 24,
                      (23...27).contains(where: { d in
                          min(ink(d-3,0),ink(d,0),ink(d+3,0)) > 16 &&
                          max(abs(ink(d,-2)), abs(ink(d,2)), abs(ink(d-6,0)), abs(ink(d+6,0))) < 20
                      }) else { continue }
                let point = CGPoint(x: x, y: y)
                if let other = match, abs(other.x-point.x) > 2 || abs(other.y-point.y) > 2 { return nil }
                match = point
            }
        }
        return match.map { CGRect(x: rect.minX + $0.x - 5, y: rect.minY + $0.y - 5, width: 11, height: 11) }
    }
}
