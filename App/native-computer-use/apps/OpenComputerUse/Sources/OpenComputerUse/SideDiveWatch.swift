import AppKit
@preconcurrency import AVFoundation
import Carbon.HIToolbox
import SwiftUI
import CoreImage
import QuartzCore
import CryptoKit
import Vision
import NaturalLanguage
import CoreMedia
import Foundation
import MemmyComputerUseKit
@preconcurrency import ScreenCaptureKit

// One instance per capture generation. Keep the timing of observations sent to
// the host, never another pixel buffer. A newer video frame can arrive while a
// command for an earlier observation is still being prepared.
private struct SideDivePictures {
    enum Source { case stream, inspection }
    private struct Picture: Equatable {
        let captureTime: Int64
        let capturedAt: Double
        let revision: Int
        var source: Source?
    }
    private static let limit = 1_024
    private var pictures = [Picture]()
    private var oldest = 0
    private(set) var retiredCaptureTime: Int64?
    private(set) var latestPixelTime: Int64 = 0

    // Diagnostic wall-clock estimate only. It can differ from the picture ID
    // by a millisecond at an exact boundary and must never authorize input.
    static func ntpMilliseconds(capturedAt: Double, now: Double, unixSeconds: Double) -> Int64? {
        guard capturedAt.isFinite, capturedAt >= 0, now.isFinite, now >= capturedAt else { return nil }
        let value = ((unixSeconds + 2_208_988_800 - (now - capturedAt)) * 1_000).rounded(.down)
        guard value > 0, value <= 9_007_199_254_740_991 else { return nil }
        return Int64(value)
    }

    // One host-clock / wall-clock pair per distinct presentation. Keep the
    // original 32.32 label so repeated reads cannot acquire a new identity.
    struct Timestamp {
        let presentation: CMTime
        let ntp: UInt64
        let milliseconds: Int64

        init?(presentation: CMTime, host: CMTime, unixNanoseconds: UInt64) {
            guard presentation.isNumeric, host.isNumeric, presentation.value >= 0,
                  presentation.epoch == host.epoch, presentation <= host,
                  let wall = Int64(exactly: unixNanoseconds) else { return nil }
            let delta = CMTimeConvertScale(CMTimeSubtract(presentation, host), timescale: 1_000_000_000,
                                           method: .roundHalfAwayFromZero)
            guard delta.isNumeric, delta.timescale == 1_000_000_000 else { return nil }
            let (time, overflow) = wall.addingReportingOverflow(delta.value)
            guard !overflow, time >= 0 else { return nil }
            let unit: UInt64 = 1_000_000_000, epoch: UInt64 = 2_208_988_800
            let seconds = UInt64(time) / unit + epoch
            let fraction = ((UInt64(time) % unit) << 32) / unit
            let raw = (seconds << 32) | fraction

            // The seconds word wraps in 2036. A signed offset relative to
            // the sampled wall clock recovers the era before truncating ms.
            let reference = unixNanoseconds / unit + epoch
            let relative = Int64(bitPattern: raw &- (reference << 32)) >> 32
            let whole = Int64(reference) + relative
            guard whole == Int64(seconds) else { return nil }
            self.presentation = presentation
            ntp = raw
            milliseconds = whole * 1000 + Int64(((raw & 0xffff_ffff) * 1000) >> 32)
        }
    }

    mutating func record(captureTime: Int64?, capturedAt: Double, revision: Int) {
        guard let captureTime, captureTime > (retiredCaptureTime ?? 0), revision > 0 else { return }
        let picture = Picture(captureTime: captureTime, capturedAt: capturedAt, revision: revision)
        let latest = oldest == 0 ? pictures.last : pictures[oldest - 1]
        guard latest?.captureTime != picture.captureTime || latest?.capturedAt != picture.capturedAt ||
              latest?.revision != picture.revision else { return }
        if pictures.count < Self.limit {
            pictures.append(picture)
        } else {
            retiredCaptureTime = max(retiredCaptureTime ?? 0, pictures[oldest].captureTime)
            pictures[oldest] = picture
            oldest = (oldest + 1) % Self.limit
        }
    }

    // Geometry samples may authorize a stale check, but only a picture actually
    // written to the host can be the source of a higher-resolution inspection.
    mutating func delivered(_ source: Source, captureTime: Int64, revision: Int) {
        guard let i = pictures.lastIndex(where: { $0.captureTime == captureTime && $0.revision == revision })
        else { return }
        pictures[i].source = source
        latestPixelTime = max(latestPixelTime, captureTime)
    }

    func source(captureTime: Int64, revision: Int, afterInput: Double?) -> Source? {
        guard captureTime > (retiredCaptureTime ?? 0) else { return nil }
        return pictures.first {
            $0.captureTime == captureTime && $0.revision == revision && $0.capturedAt > (afterInput ?? -.infinity) &&
                $0.source != nil
        }?.source
    }

    func accepts(captureTime: Int64?, revision: Int, currentRevision: Int, afterInput: Double? = nil) -> Bool {
        guard revision > 0, revision <= currentRevision else { return false }
        guard let captureTime else { return revision == currentRevision }
        return captureTime > (retiredCaptureTime ?? 0) &&
            pictures.contains {
                $0.captureTime == captureTime && $0.revision == revision && $0.capturedAt > (afterInput ?? -.infinity)
            }
    }
}

// The MCP agent and this monitor are different invocations of the same
// executable. Other Memmy components can share a bundle ID, and a command
// line process can have no bundle ID at all. Unknown sources count as input.
private enum SideDiveEventSource {
    private static func executable(_ pid: pid_t) -> [UInt8]? {
        var path = [UInt8](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let length = path.withUnsafeMutableBytes { proc_pidpath(pid, $0.baseAddress, UInt32($0.count)) }
        guard length > 0, length < path.count else { return nil }
        return Array(path.prefix(Int(length)))
    }

    private static let helper = executable(getpid())

    static func isHelper(_ source: Int64, at timestamp: Double, now: Double) -> Bool {
        guard source > 0, let pid = pid_t(exactly: source) else { return false }
        if pid == getpid() { return true }
        guard timestamp > 0, timestamp <= now, let helper, executable(pid) == helper else { return false }
        var info = proc_bsdinfo()
        let length = Int32(MemoryLayout.size(ofValue: info))
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, length) == length,
              info.pbi_pid == UInt32(pid), info.pbi_uid == geteuid() else { return false }
        // A PID reused after the event was posted does not establish origin.
        let launch = Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000
        return launch > 0 && launch <= Date().timeIntervalSince1970 - (now - timestamp)
    }
}

// Keep the identities of held keys and buttons local, only until release.
// Activity timestamps share the host clock used for frame presentation.
private struct SideDiveInputBoundary {
    private var heldKeys = Set<UInt16>()
    private var heldButtons = Set<Int>()
    private var heldModifiers: NSEvent.ModifierFlags = []
    private var lastEscape: Double?
    private var motionAt: Double?
    private var keyAt: Double?
    private var pointerInputAt: Double?
    private(set) var revision = 0
    private(set) var inputAt: Double?
    private var observedUpAt: Double?
    var keysDown: Bool { !heldModifiers.isEmpty || !heldKeys.isEmpty }
    var held: Bool { keysDown || !heldButtons.isEmpty }

    mutating func record(_ event: NSEvent, at time: Double) -> (kind: String, edge: String)? {
        let kind: String
        let edge: String
        switch event.type {
        case .keyDown, .keyUp, .flagsChanged:
            observedUpAt = nil
            keyAt = max(time, keyAt ?? 0)
            let modifiers: NSEvent.ModifierFlags = [.shift, .control, .option, .command]
            // Arrow and function key events may carry .function even when
            // Fn itself is up. Only flagsChanged updates the Fn hold.
            let fnHeld = event.type == .flagsChanged ? event.modifierFlags.contains(.function) :
                heldModifiers.contains(.function)
            heldModifiers = event.modifierFlags.intersection(modifiers)
            if fnHeld { heldModifiers.insert(.function) }
            if event.type == .flagsChanged {
                edge = "flags"
            } else if event.type == .keyDown {
                heldKeys.insert(event.keyCode)
                edge = event.isARepeat ? "repeat" : "down"
            } else {
                heldKeys.remove(event.keyCode)
                edge = "up"
            }
            if event.type == .keyDown, event.keyCode == 53, !event.isARepeat,
               event.modifierFlags.intersection(modifiers).isEmpty,
               time > (lastEscape ?? -.infinity) {
                let stop = lastEscape.map { time - $0 <= 1 } ?? false
                lastEscape = stop ? nil : time
                kind = stop ? "stop" : "key"
            } else {
                kind = "key"
            }
        case .mouseMoved:
            guard event.deltaX != 0 || event.deltaY != 0 else { return nil }
            motionAt = max(time, motionAt ?? 0)
            kind = "motion"
            edge = "move"
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            heldButtons.insert(event.buttonNumber)
            kind = "input"
            edge = "down"
        case .leftMouseUp, .rightMouseUp, .otherMouseUp:
            heldButtons.remove(event.buttonNumber)
            kind = "input"
            edge = "up"
        case .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            heldButtons.insert(event.buttonNumber)
            kind = "input"
            edge = "drag"
        case .scrollWheel:
            kind = "input"
            edge = "scroll"
        default: return nil
        }
        if kind == "input" { pointerInputAt = max(time, pointerInputAt ?? 0) }
        inputAt = max(time, inputAt ?? 0)
        revision += 1
        return (kind, edge)
    }

    // Flags only identify a modifier family. When that family was held,
    // neither side may still be pressed, even if the aggregate flag is gone.
    private static let modifierKeys: [(NSEvent.ModifierFlags, [Int])] = [
        (.shift, [kVK_Shift, kVK_RightShift]), (.control, [kVK_Control, kVK_RightControl]),
        (.option, [kVK_Option, kVK_RightOption]), (.command, [kVK_Command, kVK_RightCommand]),
        (.function, [kVK_Function]),
    ]

    // NSEvent can miss a keyUp or flagsChanged. Absence of events, elapsed
    // time and a single snapshot are never sufficient evidence of release.
    @MainActor private func keyboardIsUp() -> Bool {
        guard AXIsProcessTrusted(), CGPreflightListenEventAccess(), !IsSecureEventInputEnabled(),
              let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              ((session["CGSSessionScreenIsLocked"] ?? false) as? Bool) == false,
              ((session[kCGSessionOnConsoleKey as String] ?? session["kCGSSessionOnConsoleKey"]) as? Bool) == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true else { return false }
        var keys = heldKeys
        for (flag, codes) in Self.modifierKeys where heldModifiers.contains(flag) {
            keys.formUnion(codes.map { UInt16($0) })
        }
        let flags: CGEventFlags = [.maskShift, .maskControl, .maskAlternate, .maskCommand, .maskSecondaryFn]
        for state in [CGEventSourceStateID.hidSystemState, .combinedSessionState] {
            guard CGEventSource.flagsState(state).intersection(flags).isEmpty,
                  keys.allSatisfy({ $0 < 128 && !CGEventSource.keyState(state, key: $0) }) else { return false }
        }
        return true
    }

    @MainActor mutating func recoverKeys(monitored: Bool) -> String? {
        guard keysDown, monitored, keyboardIsUp() else { observedUpAt = nil; return nil }
        let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        guard now.isFinite, let inputAt, now > inputAt else { observedUpAt = nil; return nil }
        guard let first = observedUpAt else { observedUpAt = now; return nil }
        guard now > first else { observedUpAt = nil; return nil }
        let edge = heldKeys.isEmpty ? "flags" : "up"
        observedUpAt = nil
        heldKeys.removeAll()
        heldModifiers = []
        keyAt = now
        self.inputAt = now
        revision += 1
        return edge
    }

    func add(to message: inout [String: Any]) {
        message["inputRevision"] = revision
        message["keysDown"] = keysDown
        message["buttonsDown"] = !heldButtons.isEmpty
        if let inputAt { message["inputAt"] = inputAt }
        if let motionAt { message["motionAt"] = motionAt }
        if let keyAt { message["keyAt"] = keyAt }
        if let pointerInputAt { message["pointerInputAt"] = pointerInputAt }
    }
}

// Rectangles are in global Quartz points. Keep only the owner's remaining
// visible parts. No screenshot, text or identity of a covering window leaves
// this process. Excessively fragmented regions stay hidden.
private enum SideDiveMarkRegion {
    // A spanning window has no unique display clock.
    static func maximumFPS(_ rect: CGRect, screens: [(bounds: CGRect, hz: Int)]) -> Int? {
        let matches = screens.filter { $0.bounds.intersects(rect) }
        return matches.count == 1 ? matches[0].hz : nil
    }

    // Desktop ink considers the normal through popup menu window levels.
    // A display-sized Dock surface at the Dock level is a backing layer.
    // Smaller Dock panels and actual covering windows still mask the ink.
    static func covers(_ rect: CGRect, level: Int32?, pid: pid_t?, docks: Set<pid_t>, displays: [CGRect]) -> Bool {
        guard let level else { return true }
        guard level >= CGWindowLevelForKey(.normalWindow), level <= CGWindowLevelForKey(.popUpMenuWindow) else {
            return false
        }
        if level == CGWindowLevelForKey(.dockWindow), let pid, docks.contains(pid), displays.contains(rect) {
            return false
        }
        return true
    }

    static func subtract(_ cover: CGRect, from parts: [CGRect]) -> [CGRect] {
        var result: [CGRect] = []
        for p in parts {
            let cut = p.intersection(cover)
            if cut.isEmpty { result.append(p); continue }
            let pieces = [
                CGRect(x: p.minX, y: p.minY, width: p.width, height: cut.minY - p.minY),
                CGRect(x: p.minX, y: cut.maxY, width: p.width, height: p.maxY - cut.maxY),
                CGRect(x: p.minX, y: cut.minY, width: cut.minX - p.minX, height: cut.height),
                CGRect(x: cut.maxX, y: cut.minY, width: p.maxX - cut.maxX, height: cut.height)
            ]
            result.append(contentsOf: pieces.filter { !$0.isEmpty })
            if result.count > 64 { return [] }
        }
        return result.count > 64 ? [] : result
    }
}

// ScreenCaptureKit can inherit the display profile. Keep the live stream,
// single-frame fallback and inspection in the same colour space end to end.
private enum SideDiveImage {
    static func configure(_ config: SCStreamConfiguration) {
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.colorSpaceName = CGColorSpace.sRGB
    }

    static func jpeg(_ pixel: CVPixelBuffer, using ci: CIContext) -> Data? {
        guard let rgb = CGColorSpace(name: CGColorSpace.sRGB),
              let bytes = ci.jpegRepresentation(of: CIImage(cvPixelBuffer: pixel), colorSpace: rgb, options: [
                CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.78
              ]), !bytes.isEmpty, bytes.count < 2_000_000 else { return nil }
        return bytes
    }
}

// Capture can produce two samples per delivery interval. Maintain one
// deadline on the host clock, never a count of missed frames.
private struct SideDiveVideoCadence {
    let fps: Int
    let interval: Double
    let earlyAllowance: Double
    private(set) var nextTime: Double?

    init(displayHz: Int?) {
        let hz = max(1, displayHz ?? 60)
        // Use the unconfigured desktop cadence. A slower display is
        // the upper bound even when the capture API can run faster.
        fps = min(60, hz)
        interval = 1 / Double(fps)
        earlyAllowance = 0.5 / Double(hz)
    }

    func configure(_ config: SCStreamConfiguration) {
        config.minimumFrameInterval = CMTime(seconds: 0.5 / Double(fps), preferredTimescale: 1_000_000)
        config.queueDepth = 8
    }

    mutating func delay(now: Double, arrived: Bool) -> Double {
        let due = nextTime ?? now
        if now < due - (arrived ? earlyAllowance : 0) { return due - now }
        nextTime = max(due, now - earlyAllowance) + interval
        return 0
    }
}

// The parent supplies a private fourth pipe in addition to the command
// streams. Never make the input monitor compete with JPEG encoding or with
// a slow consumer. Only a single image can be in flight. The SCStream sink
// itself retains the latest replacement, so there is no frame backlog.
private final class SideDiveVideoWriter: @unchecked Sendable {
    // A retained ScreenCaptureKit sample is read-only until ARC drops it.
    private struct Job: @unchecked Sendable {
        let pixel: CVPixelBuffer
        let header: Data
    }
    private let pipe = FileHandle(fileDescriptor: 3, closeOnDealloc: false)
    private let worker = DispatchQueue(label: "ai.memtensor.sidedive.video", qos: .userInitiated)
    private let ci = CIContext(options: [.cacheIntermediates: false])

    static func open() -> SideDiveVideoWriter? {
        guard ProcessInfo.processInfo.environment["MEMMATE_SIDE_DIVE_VIDEO"] == "1" else { return nil }
        var descriptor = stat()
        guard fstat(3, &descriptor) == 0, [S_IFIFO, S_IFSOCK].contains(descriptor.st_mode & S_IFMT)
        else { return nil }
        return SideDiveVideoWriter()
    }
    func deliver(_ buffer: CVPixelBuffer, header: Data, completion: @escaping @MainActor @Sendable (Bool, Bool) -> Void) {
        let job = Job(pixel: buffer, header: header)
        worker.async { [self] in
            let result = autoreleasepool { self.write(job) }
            DispatchQueue.main.async { completion(result.connected, result.sent) }
        }
    }
    private func write(_ job: Job) -> (connected: Bool, sent: Bool) {
        guard job.header.count <= 4096, let bytes = SideDiveImage.jpeg(job.pixel, using: ci)
        else { return (true, false) }
        // Network byte order, length of the JSON header then length of the
        // JPEG. The JSON control stream carries neither pixels nor base64.
        let lengths = [UInt32(job.header.count).bigEndian, UInt32(bytes.count).bigEndian]
        var packet = Data(capacity: 8 + job.header.count + bytes.count)
        lengths.withUnsafeBytes { packet.append(contentsOf: $0) }
        packet.append(job.header)
        packet.append(bytes)
        do { try pipe.write(contentsOf: packet); return (true, true) }
        catch { return (false, false) }
    }
}

// The window server can briefly place an application's title-bar controls
// in their own layer-zero surface above the document. Resolve only a tight
// match to the actual buttons of the very next, focused window. Never
// search behind an unrelated surface or infer identity from size alone.
private enum SideDiveTitleControls {
    static func matches(_ top: CGRect, window: CGRect, buttons: [CGRect]) -> Bool {
        guard buttons.count == 3, window.contains(top),
              buttons.allSatisfy({ !$0.isEmpty && top.contains($0) }) else { return false }
        let group = buttons.reduce(CGRect.null) { $0.union($1) }
        let slack = max(1, group.height / 4)
        return group.insetBy(dx: -slack, dy: -slack).contains(top) &&
            zip(buttons, buttons.dropFirst()).allSatisfy { a, b in
                a.maxX <= b.minX && abs(a.midY - b.midY) <= slack
            }
    }

    private static func attribute(_ node: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(node, name as CFString, &value) == .success ? value : nil
    }
    private static func frame(_ node: AXUIElement) -> CGRect? {
        guard let pos = attribute(node, kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID(),
              let size = attribute(node, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero, extent = CGSize.zero
        guard AXValueGetValue(pos as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }

    static func owner(_ pid: pid_t, top: CGRect, underlying: [String: Any]) -> CGWindowID? {
        guard top.width > top.height, underlying[kCGWindowOwnerPID as String] as? Int32 == pid,
              let value = underlying[kCGWindowBounds as String] as? NSDictionary,
              let full = CGRect(dictionaryRepresentation: value), full.contains(top),
              let id = underlying[kCGWindowNumber as String] as? CGWindowID, id > 0,
              AXIsProcessTrusted() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.05)
        guard let target = attribute(app, kAXFocusedWindowAttribute),
              CFGetTypeID(target) == AXUIElementGetTypeID() else { return nil }
        let window = target as! AXUIElement
        AXUIElementSetMessagingTimeout(window, 0.05)
        typealias ResolveWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
        var focusedID: CGWindowID = 0
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow"),
              unsafeBitCast(symbol, to: ResolveWindow.self)(window, &focusedID) == .success, focusedID == id,
              attribute(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
              attribute(window, kAXModalAttribute) as? Bool != true,
              (attribute(window, "AXSheets") as? [AXUIElement] ?? []).isEmpty,
              frame(window) == full else { return nil }
        var buttons: [CGRect] = []
        for name in [kAXCloseButtonAttribute, kAXMinimizeButtonAttribute, kAXZoomButtonAttribute] {
            guard let raw = attribute(window, name), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            let button = raw as! AXUIElement
            AXUIElementSetMessagingTimeout(button, 0.05)
            guard let box = frame(button) else { return nil }
            buttons.append(box)
        }
        return matches(top, window: full, buttons: buttons) ? id : nil
    }
}

// The first callback after a button release can still show a pressed
// control and the previous page. Use presentation time, not callback
// arrival, and give the compositor one full stream interval. An idle
// screen may emit no second update. Ask for a still in that case.
private enum SideDiveDesktopPresentation {
    static let fps: Int32 = 20
    static let periodMs = (1_000 + Int64(fps) - 1) / Int64(fps)

    static func eligible(_ stamp: Int64, afterInput input: Int64) -> Bool {
        input == 0 || (stamp > input && stamp - input >= periodMs)
    }

    static func needsStill(now: Int64, afterInput input: Int64, latest: Int64?) -> Bool {
        guard input > 0, now > input, now - input >= 2 * periodMs else { return false }
        return latest.map { !eligible($0, afterInput: input) } ?? true
    }
}

// Desktop input can use an emitted primary picture only while its display
// generation is current. A display picture never authorizes a window tool.
@MainActor
private final class SideDiveDesktopFrames: NSObject, @preconcurrency SCStreamOutput, SCStreamDelegate {
    struct Frame {
        let pixel: CVPixelBuffer
        let captureTime: Int64
        let revision: Int

        var size: [Int] { [CVPixelBufferGetWidth(pixel), CVPixelBufferGetHeight(pixel)] }
    }

    private(set) var latest: Frame?
    private(set) var failed = false

    // A complete stream frame can beat a still requested on an idle
    // display. Wake readers on either result, on invalidation or timeout.
    private var readers = [UUID: CheckedContinuation<Void, Never>]()

    func wakeReaders() {
        let pending = readers
        readers.removeAll()
        for reader in pending.values { reader.resume() }
    }

    func waitForUpdate(until deadline: ContinuousClock.Instant) async {
        guard !failed, !Task.isCancelled, ContinuousClock.now < deadline else { return }
        let id = UUID()
        let timer = Task { @MainActor [weak self] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            self?.readers.removeValue(forKey: id)?.resume()
        }
        defer { timer.cancel() }
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in readers[id] = continuation }
        } onCancel: {
            Task { @MainActor [weak self] in self?.readers.removeValue(forKey: id)?.resume() }
        }
    }

    static func presentation(_ sample: CMSampleBuffer, still: Bool) -> (CVPixelBuffer, Int64)? {
        guard sample.isValid, let pixel = sample.imageBuffer,
              CVPixelBufferGetPixelFormatType(pixel) == kCVPixelFormatType_32BGRA else { return nil }
        let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first
        if !still || info?[.status] != nil {
            guard let raw = info?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return nil }
        }
        let time = sample.presentationTimeStamp.seconds
        let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        guard time.isFinite, time > 0, time <= now, time < Double(Int64.max / 1000) else { return nil }
        return (pixel, Int64(time * 1000))
    }

    func receive(_ sample: CMSampleBuffer, still: Bool = false) {
        guard !failed, let (pixel, time) = Self.presentation(sample, still: still),
              time > (latest?.captureTime ?? 0) else { return }
        latest = Frame(pixel: pixel, captureTime: time, revision: (latest?.revision ?? 0) + 1)
        wakeReaders()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        if type == .screen { receive(sample) }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: any Error) {
        Task { @MainActor in invalidate() }
    }

    func invalidate() {
        failed = true
        latest = nil
        wakeReaders()
    }
}

private final class SideDiveDesktopJPEG: @unchecked Sendable {
    // CaptureKit's frame remains read-only and retained while the encoder
    // reads it on the worker queue. No writer shares this buffer.
    struct Image: @unchecked Sendable { let buffer: CVPixelBuffer }
    private let queue = DispatchQueue(label: "ai.memtensor.sidedive.desktop-jpeg", qos: .userInitiated)
    private let context = CIContext(options: [.cacheIntermediates: false])

    func encode(_ image: Image, limit: Int) async -> String? {
        await withCheckedContinuation { completion in
            queue.async { [self] in
                let encoded = autoreleasepool {
                    guard let rgb = CGColorSpace(name: CGColorSpace.sRGB) else { return nil as String? }
                    let source = CIImage(cvPixelBuffer: image.buffer)
                    for quality in [0.72, 0.50, 0.30] {
                        if let bytes = context.jpegRepresentation(of: source, colorSpace: rgb, options: [
                            CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality
                        ]), !bytes.isEmpty, bytes.count <= limit { return bytes.base64EncodedString() }
                    }
                    return nil
                }
                completion.resume(returning: encoded)
            }
        }
    }
}

// Only return matches for a planner-requested label here. The read-only
// transcript below never contributes action targets. Vision's origin is bottom-left. The
// host projects these normalized centres onto the main tile (not previews).
@MainActor
private final class SideDiveVisibleText {
    private var job: Task<Void, Never>?

    func cancel() { job?.cancel() }

    func centers(in jpeg: String, matching title: String, budgetMs: Int64) async -> [[Double]]? {
        // Vision may compile a model on its first call. Never let it hold
        // the capture stream or queue another frame behind a late result.
        guard job == nil, budgetMs > 0, !Task.isCancelled else { return nil }
        let deadline = ContinuousClock.now + .milliseconds(budgetMs)
        var finished = false
        var result: [[Double]]?
        let request = Task { @MainActor in
            defer {
                finished = true
                job = nil
            }
            let matches = await Self.recognize(jpeg, title)
            if !Task.isCancelled && ContinuousClock.now < deadline { result = matches }
        }
        job = request
        while !finished && !request.isCancelled && !Task.isCancelled && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(15))
        }
        if !finished { request.cancel() }
        return result
    }

    nonisolated private static func recognize(_ jpeg: String, _ title: String) async -> [[Double]]? {
        await Task.detached(priority: .userInitiated) { () -> [[Double]]? in
            guard let data = Data(base64Encoded: jpeg) else { return nil }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            // A display can contain several languages. Prefer the language
            // of the requested label over the dominant one on the desktop.
            if let hint = NLLanguageRecognizer.dominantLanguage(for: title)?.rawValue,
               let supported = try? request.supportedRecognitionLanguages(),
               let language = Bundle.preferredLocalizations(from: supported, forPreferences: [hint]).first,
               supported.contains(language),
               Locale(identifier: language).language.languageCode == Locale(identifier: hint).language.languageCode {
                request.recognitionLanguages = [language] + supported.filter { $0 == "en-US" && $0 != language }
            } else {
                request.automaticallyDetectsLanguage = true
            }
            request.minimumTextHeight = 0.005
            do { try VNImageRequestHandler(data: data, options: [:]).perform([request]) }
            catch { return nil }
            func key(_ text: String) -> String {
                text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
            }
            let expected = key(title)
            guard !expected.isEmpty else { return nil }
            var hits: [[Double]] = []
            for observation in request.results ?? [] {
                guard let word = observation.topCandidates(1).first, word.confidence >= 0.5,
                      key(word.string) == expected else { continue }
                let box = observation.boundingBox
                let x = Double(box.midX), y = 1 - Double(box.midY)
                guard x >= 0, x < 1, y >= 0, y < 1 else { continue }
                // A partial list must not make a repeated label appear unique.
                guard hits.count < 24 else { return nil }
                hits.append([x, y])
            }
            return hits
        }.value
    }
}

// Read the exact already-published main picture, never an AX tree or a new
// capture. Keep this off the input and screen queues, including Vision's
// cold start. An observation belongs to one picture even after navigation.
private actor SideDivePictureReader {
    struct Region: Sendable {
        let text: String
        let box: [Double]
        var fields: [String: Any] { ["text": text, "box": box] }
    }
    struct Line: Sendable {
        let text: String
        let box: [Double]
        let runs: [Region]
        var fields: [String: Any] {
            var value: [String: Any] = ["text": text, "box": box]
            if !runs.isEmpty { value["runs"] = runs.map(\.fields) }
            return value
        }
    }

    // Vision sometimes reads an entire row of distinct controls as one
    // line. Keep the exact reading for history. For pointing, separate
    // only runs with a measured gap AND a Vision word boundary nearby.
    // This pass sees only the JPEG already supplied to the reader.
    private struct Raster {
        let width: Int
        let height: Int
        let pixels: [UInt8]

        init?(_ image: CGImage) {
            let w = image.width, h = image.height
            guard w > 0, h > 0, w <= 8192, h <= 8192, w * h <= 16_777_216 else { return nil }
            var bytes = [UInt8](repeating: 0, count: w * h)
            let ready = bytes.withUnsafeMutableBytes { buffer -> Bool in
                guard let context = CGContext(data: buffer.baseAddress, width: w, height: h, bitsPerComponent: 8,
                        bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
                else { return false }
                context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
                return true
            }
            guard ready else { return nil }
            width = w
            height = h
            pixels = bytes
        }

        func runs(_ candidate: VNRecognizedText, _ rect: CGRect) -> [Region] {
            let left = max(0, Int(rect.minX * Double(width))), right = min(width, Int(rect.maxX * Double(width)))
            let top = max(0, Int((1 - rect.maxY) * Double(height))), bottom = min(height, Int((1 - rect.minY) * Double(height)))
            let size = bottom - top
            guard size > 2, right - left > 2 * size, !Task.isCancelled else { return [] }
            // Use contrast relative to this particular line. A space inside
            // ordinary typesetting is usually much smaller than a full em.
            var contrast: [Int] = []
            for x in left..<right {
                var low = 255, high = 0
                for y in top..<bottom {
                    let value = Int(pixels[y * width + x])
                    low = min(low, value)
                    high = max(high, value)
                }
                contrast.append(high - low)
            }
            guard let peak = contrast.max(), peak > 0 else { return [] }
            var gaps: [Range<Int>] = []
            var start = left
            for (i, value) in contrast.enumerated() where value > peak / 4 {
                let end = left + i
                if start > left && (end - start) * 3 >= size * 2 { gaps.append(start..<end) }
                start = end + 1
            }
            guard !gaps.isEmpty else { return [] }
            let value = candidate.string
            var words: [(String.Index, Double)] = []
            value.enumerateSubstrings(in: value.startIndex..<value.endIndex, options: .byWords) { _, range, _, _ in
                guard !value[range].allSatisfy(\.isWhitespace),
                      let box = try? candidate.boundingBox(for: range), !box.boundingBox.isEmpty else { return }
                words.append((range.lowerBound, box.boundingBox.midX * Double(width)))
            }
            guard words.count > 1 else { return [] }
            var regions: [Region] = []
            var position = value.startIndex, begin = left
            for gap in gaps {
                let middle = (gap.lowerBound + gap.upperBound) / 2
                guard let next = words.firstIndex(where: { $0.1 >= Double(middle) }), next > 0,
                      words[next - 1].1 >= Double(begin), words[next].0 > position else { continue }
                let word = String(value[position..<words[next].0]).trimmingCharacters(in: .whitespaces)
                guard !word.isEmpty else { return [] }
                regions.append(Region(text: word, box: [Double(begin) / Double(width), 1 - rect.maxY,
                    Double(gap.lowerBound - begin) / Double(width), rect.height]))
                position = words[next].0
                begin = gap.upperBound
            }
            guard !regions.isEmpty, begin < right else { return [] }
            let tail = String(value[position...]).trimmingCharacters(in: .whitespaces)
            guard !tail.isEmpty else { return [] }
            regions.append(Region(text: tail, box: [Double(begin) / Double(width), 1 - rect.maxY,
                Double(right - begin) / Double(width), rect.height]))
            return regions
        }
    }

    // Vision can spend tens of seconds compiling on a new binary.
    // Warm the regular recognition path once, off the main actor, using
    // only locally drawn glyphs. Never take a screenshot or retain lines.
    func prepare() -> Bool {
        let w = 480, h = 160
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
        ctx.setFillColor(gray: 1, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.setFillColor(gray: 0, alpha: 1)
        let attr = [NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 26, nil)]
        let label = NSAttributedString(string: "Aa 123   文字", attributes: attr)
        ctx.textPosition = CGPoint(x: 80, y: 64)
        CTLineDraw(CTLineCreateWithAttributedString(label), ctx)
        let data = NSMutableData()
        guard let image = ctx.makeImage(), let writer = CGImageDestinationCreateWithData(
            data, "public.jpeg" as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(writer, image, nil)
        guard CGImageDestinationFinalize(writer) else { return false }
        return lines((data as Data).base64EncodedString()) != nil
    }

    // A supplementary read can recover small groups that Vision omits
    // at overview resolution. Use only the published JPEG for this exact
    // revision. Boxes remain fractions of the original image. No live
    // capture, orientation change or new input coordinate space.
    private func enlarged(_ image: CGImage) -> CGImage? {
        let width = image.width, height = image.height
        guard width > 0, height > 0, max(width, height) <= 1280 else { return nil }
        let w = width * 2, h = height * 2
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage()
    }

    func lines(_ jpeg: String, detail: Bool = false, requested: ContinuousClock.Instant = .now) -> [Line]? {
        // The caller has an 18 s desktopRead deadline. A first use of
        // Vision can compile for longer than that. Never spend time on
        // queued pictures after the corresponding reader has gone away.
        guard ContinuousClock.now - requested < .seconds(18) else { return nil }
        guard !Task.isCancelled, let data = Data(base64Encoded: jpeg) else { return nil }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.automaticallyDetectsLanguage = true
        if let supported = try? request.supportedRecognitionLanguages() {
            let preferred = Bundle.preferredLocalizations(from: supported, forPreferences: Locale.preferredLanguages)
            request.recognitionLanguages = preferred + supported.filter { $0 == "en-US" && !preferred.contains($0) }
        }
        request.minimumTextHeight = 0.004
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        guard let sourceImage = detail ? enlarged(image) : image else { return nil }
        do { try VNImageRequestHandler(cgImage: sourceImage, options: [:]).perform([request]) }
        catch { return nil }
        let raster = Raster(image)
        var bytes = 0
        var lines: [Line] = []
        for observation in request.results ?? [] {
            guard let candidate = observation.topCandidates(1).first, !candidate.string.isEmpty else { continue }
            let rect = observation.boundingBox.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
            guard !rect.isEmpty else { continue }
            // If the IPC reply would be incomplete, keep the original picture.
            let runs = raster?.runs(candidate, rect) ?? []
            bytes += candidate.string.utf8.count + 120 + runs.reduce(0) { $0 + $1.text.utf8.count + 120 }
            guard bytes < 256_000 else { return nil }
            lines.append(Line(text: candidate.string, box: [rect.minX, 1 - rect.maxY, rect.width, rect.height], runs: runs))
        }
        return lines
    }
}

@MainActor
private final class SideDiveDesktopCapture {
    fileprivate struct Display: Equatable {
        let id: CGDirectDisplayID
        let bounds: CGRect
        let uuid: String?
        let pixelWidth: Int
        let pixelHeight: Int
        let rotation: Double
    }
    private struct ThumbnailSource {
        let display: Display
        let filter: SCContentFilter
    }
    private struct Thumbnail {
        let jpeg: String
        let captureTime: Int64
        let size: [Int]
    }
    private struct EncodedPrimary {
        let revision: Int
        let captureTime: Int64
        let jpeg: String
    }
    private struct Snapshot {
        let jpeg: String
        let captureTime: Int64
        let size: [Int]
    }

    // The realtime operator sees a fixed canvas across displays. Keep
    // the primary capture as the sole authority for native input.
    private let unified = ProcessInfo.processInfo.environment["MEMMATE_SIDE_DIVE_ALL_DISPLAYS"] == "1"
    private var topology = 0
    private let encoder = SideDiveDesktopJPEG()
    private let visibleText = SideDiveVisibleText()
    private var layout = [Display]()
    private var selected: CGDirectDisplayID?
    private var hostWindow: CGWindowID?
    private var canvasWindows: [CGWindowID]?
    private var generation = 0
    private var stream: SCStream?
    private var sink: SideDiveDesktopFrames?
    private var prepare: Task<Void, Never>?
    private var thumbnails = [CGDirectDisplayID: Thumbnail]()
    private var thumbnailJob: Task<Void, Never>?
    private var primaryJPEG: EncodedPrimary?
    private var primaryFilter: SCContentFilter?
    private var inspectionJob: Task<Void, Never>?
    private let pictureReader = SideDivePictureReader()
    func prepareReading() async -> Bool { await pictureReader.prepare() }
    private var publishedImage: String?
    private var publishedAt: Int64 = 0
    private var publishedRevision = 0
    private var publishedInspection = false
    // Tie keyboard delivery to the actual receiver observed in the frame,
    // independent of any preceding pointer action. Never export AX handles.
    struct KeyboardWindow: Equatable {
        let pid: pid_t
        let launch: Double
        let id: CGWindowID
    }
    private struct InputPicture {
        let time: Int64
        let otherScreens: [CGRect]
        var keyboardApp: SideDiveKeyboardApp?
        var receiverDisplay: CGRect?
        var receiver: AXUIElement?
        var keyboardWindow: KeyboardWindow?
    }
    private var inputPictures = [Int: InputPicture]()
    private var lastInputMs: Int64 = 0
    private var still: (@MainActor () async throws -> CMSampleBuffer)?
    private var refreshJob: Task<Void, Never>?
    private var reading: Int?
    private var lease: Timer?
    private var lastUseAt: Int64 = 0
    private var startFailure: (reason: String, code: Int?)?

    fileprivate static func displays() -> [Display] {
        NSScreen.screens.compactMap { screen in
            guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
                  id.uint32Value > 0, CGDisplayIsActive(id.uint32Value) != 0,
                  CGDisplayMirrorsDisplay(id.uint32Value) == kCGNullDirectDisplay else { return nil }
            let bounds = CGDisplayBounds(id.uint32Value)
            guard !bounds.isEmpty, bounds.width > 1, bounds.height > 1 else { return nil }
            let physical = CGDisplayCopyDisplayMode(id.uint32Value)
            let uuid = CGDisplayCreateUUIDFromDisplayID(id.uint32Value)?.takeRetainedValue()
            let rotation = CGDisplayRotation(id.uint32Value)
            return Display(id: id.uint32Value, bounds: bounds,
                uuid: uuid.flatMap { CFUUIDCreateString(nil, $0) as String? },
                pixelWidth: physical?.pixelWidth ?? CGDisplayPixelsWide(id.uint32Value),
                pixelHeight: physical?.pixelHeight ?? CGDisplayPixelsHigh(id.uint32Value),
                rotation: rotation.isFinite ? rotation : 0)
        }
    }

    private static func now() -> Int64 {
        Int64(CMClockGetTime(CMClockGetHostTimeClock()).seconds * 1000)
    }

    fileprivate static func captureRefusal() -> String? {
        guard CGPreflightScreenCaptureAccess() else { return "screen_recording_denied" }
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return "no_console_session" }
        if session["CGSSessionScreenIsLocked"] as? Bool == true { return "screen_locked" }
        if (session[kCGSessionOnConsoleKey as String] ?? session["kCGSSessionOnConsoleKey"]) as? Bool != true {
            return "not_on_console"
        }
        return nil
    }

    private static func configuration(_ bounds: CGRect, maxEdge: CGFloat) -> SCStreamConfiguration {
        let scale = min(1, maxEdge / max(bounds.width, bounds.height))
        let config = SCStreamConfiguration()
        config.width = max(2, Int((bounds.width * scale).rounded()))
        config.height = max(2, Int((bounds.height * scale).rounded()))
        config.preservesAspectRatio = true
        config.showsCursor = false
        config.capturesAudio = false
        SideDiveImage.configure(config)
        return config
    }

    private func current(_ epoch: Int) -> Bool {
        generation == epoch && selected != nil && Self.captureRefusal() == nil && Self.displays() == layout
    }

    // Menu bar and Dock changes also post the screen-parameters notification.
    // Retain a live full-desktop stream only with exactly the same displays,
    // physical pixels, rotation, bounds and capture permissions.
    var unchangedDisplayGrid: Bool {
        unified && canvasWindows != nil && sink?.failed == false && stream != nil && current(generation)
    }

    func stop() {
        generation &+= 1
        selected = nil
        hostWindow = nil
        canvasWindows = nil
        layout = []
        prepare?.cancel()
        prepare = nil
        // Keep the cancelled task as a barrier for the next generation.
        thumbnailJob?.cancel()
        thumbnails.removeAll()
        primaryJPEG = nil
        primaryFilter = nil
        inspectionJob?.cancel()
        visibleText.cancel()
        publishedImage = nil
        publishedAt = 0
        publishedRevision = 0
        publishedInspection = false
        inputPictures.removeAll()
        startFailure = nil
        still = nil
        refreshJob?.cancel()
        refreshJob = nil
        reading = nil
        lease?.invalidate()
        lease = nil
        sink?.invalidate()
        sink = nil
        let old = stream
        stream = nil
        if let old { Task { try? await old.stopCapture() } }
    }

    private func start(_ display: Display, layout: [Display], hostWindow: CGWindowID?, canvasWindows: [CGWindowID]?) {
        let time = Self.now()
        // Changing the visible drawing windows refreshes the capture and
        // input leases, without changing the native model's coordinate grid.
        let sameDesktop = self.hostWindow == hostWindow && self.layout == layout && selected != nil
        if !sameDesktop { topology &+= 1 }
        let continuous = sameDesktop && self.canvasWindows == canvasWindows
        var retained = continuous && selected != display.id
            ? thumbnails.filter { $0.value.captureTime <= time && time - $0.value.captureTime <= 2500 } : [:]
        // Hand off the last confirmed main picture as a read-only tile
        // until its new secondary capture arrives. Never retain across a
        // change of hardware, window exclusion or authorization context.
        if unified, continuous, let old = selected, old != display.id, !publishedInspection,
           let jpeg = publishedImage, let size = sink?.latest?.size,
           publishedAt > 0, time - publishedAt < 1200 {
            retained[old] = Thumbnail(jpeg: jpeg, captureTime: publishedAt, size: size)
        }
        stop()
        selected = display.id
        self.hostWindow = hostWindow
        self.canvasWindows = canvasWindows
        self.layout = layout
        thumbnails = retained
        let epoch = generation
        prepare = Task { [weak self] in
            guard let self else { return }
            await configure(display, layout: layout, epoch: epoch)
            if generation == epoch { prepare = nil }
        }
    }

    // A model may spend longer than the idle grace period on one frame.
    // A heartbeat cannot create a stream, replace a picture or grant input.
    func retainCapture(epoch: Int) -> Bool {
        guard sink?.failed == false, current(epoch) else { return false }
        renewLease()
        return true
    }

    private func renewLease() {
        lastUseAt = Self.now()
        guard lease == nil else { return }
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, Self.now() - self.lastUseAt >= 6000 else { return }
                self.stop()
            }
        }
        lease = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func configure(_ display: Display, layout: [Display], epoch: Int) async {
        do {
            // The panel may still be opening while the main window is hidden.
            // Include offscreen owners in the catalogue so the filter can
            // exclude Memmy even then. The stream still captures a display,
            // never the contents of an offscreen window.
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard current(epoch), !Task.isCancelled else { return }
            guard let physical = content.displays.first(where: { $0.displayID == display.id }) else {
                startFailure = ("display_not_shareable", nil)
                return
            }
            let parent = getppid(), helper = getpid()
            let excluded = content.applications.filter { $0.processID == parent || $0.processID == helper }
            // The watcher must be able to exclude its actual launcher, even
            // when the launcher or annotation windows have not appeared yet.
            guard excluded.contains(where: { $0.processID == parent }) else {
                startFailure = ("capture_parent_missing", nil)
                return
            }
            // The standalone reference excludes its own process. Our
            // panel and the ordinary employee window share one Electron PID.
            // Keep the latter in the desktop picture at its actual z-order.
            // The window ID is supplied by the main process only. Neither
            // capture nor these exceptions confer authority to type or click.
            var exceptions = [SCWindow]()
            if let hostWindow {
                guard let host = content.windows.first(where: {
                    $0.windowID == hostWindow && $0.owningApplication?.processID == parent
                }) else {
                    startFailure = ("capture_host_missing", nil)
                    return
                }
                exceptions.append(host)
            }
            // Only the main process supplies these IDs. Keep the launcher
            // and transparent annotations excluded, including on other screens.
            for id in canvasWindows ?? [] {
                guard let canvas = content.windows.first(where: {
                    $0.windowID == id && $0.owningApplication?.processID == parent && $0.windowLayer == 0
                }) else {
                    startFailure = ("capture_host_missing", nil)
                    return
                }
                exceptions.append(canvas)
            }
            let filter = SCContentFilter(display: physical, excludingApplications: excluded, exceptingWindows: exceptions)
            let config = Self.configuration(display.bounds, maxEdge: 1280)
            config.minimumFrameInterval = CMTime(value: 1, timescale: SideDiveDesktopPresentation.fps)
            config.queueDepth = 3
            let output = SideDiveDesktopFrames()
            let next = SCStream(filter: filter, configuration: config, delegate: output)
            try next.addStreamOutput(output, type: .screen, sampleHandlerQueue: .main)
            stream = next
            sink = output
            try await next.startCapture()
            guard current(epoch), !Task.isCancelled else {
                try? await next.stopCapture()
                return
            }
            primaryFilter = filter
            still = { try await SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config) }
            let secondarySources = layout.compactMap { secondary -> ThumbnailSource? in
                guard secondary.id != display.id,
                      let screen = content.displays.first(where: { $0.displayID == secondary.id }) else { return nil }
                let source = SCContentFilter(display: screen, excludingApplications: excluded, exceptingWindows: exceptions)
                return ThumbnailSource(display: secondary, filter: source)
            }
            captureThumbnails(secondarySources, epoch: epoch)
        } catch {
            if generation == epoch {
                let native = error as NSError
                stop()
                startFailure = ("capture_start_failed", native.domain == SCStreamErrorDomain ? native.code : nil)
            }
        }
    }

    private func captureThumbnails(_ sources: [ThumbnailSource], epoch: Int) {
        guard !sources.isEmpty else { return }
        let previous = thumbnailJob
        previous?.cancel()
        thumbnailJob = Task { [weak self] in
            // ScreenCaptureKit may finish an outstanding screenshot after
            // cancellation. The next batch waits without blocking primary video.
            await previous?.value
            guard let self else { return }
            let clock = ContinuousClock()
            let batch = sources.map { ($0, Self.configuration($0.display.bounds, maxEdge: unified ? 1280 : 280)) }
            // Secondary frames share a bounded payload without starving
            // the live stream or silently omitting later display IDs.
            let limit = unified ? min(420_000, 1_200_000 / max(1, sources.count)) : 48_000
            while !Task.isCancelled && current(epoch) {
                let next = clock.now + .milliseconds(unified ? 250 : 700)
                for (source, config) in batch {
                    guard current(epoch), !Task.isCancelled else { return }
                    if let sample = try? await SCScreenshotManager.captureSampleBuffer(contentFilter: source.filter,
                                                                                       configuration: config),
                       current(epoch), !Task.isCancelled,
                       let (pixel, time) = SideDiveDesktopFrames.presentation(sample, still: true),
                       let jpeg = await encoder.encode(.init(buffer: pixel), limit: limit),
                       current(epoch), !Task.isCancelled {
                        thumbnails[source.display.id] = Thumbnail(jpeg: jpeg, captureTime: time,
                            size: [CVPixelBufferGetWidth(pixel), CVPixelBufferGetHeight(pixel)])
                    }
                }
                try? await clock.sleep(until: max(next, clock.now + .milliseconds(80)))
            }
        }
    }

    private func encodePrimary(_ stamp: SideDiveDesktopFrames.Frame, epoch: Int) async -> String? {
        if let cached = primaryJPEG, cached.revision == stamp.revision, cached.captureTime == stamp.captureTime {
            return cached.jpeg
        }
        guard let jpeg = await encoder.encode(.init(buffer: stamp.pixel), limit: 420_000), current(epoch) else { return nil }
        primaryJPEG = EncodedPrimary(revision: stamp.revision, captureTime: stamp.captureTime, jpeg: jpeg)
        return jpeg
    }

    // A single still serves all readers in this generation. Keep the job
    // alive when the stream wins. A later callback cannot roll time back.
    private func refresh(_ output: SideDiveDesktopFrames, epoch: Int,
                         until deadline: ContinuousClock.Instant,
                         ready: (SideDiveDesktopFrames.Frame) -> Bool) async {
        guard let still else { return }
        // An in-flight still can have been captured before this reader's
        // input. If that happens, start at most one new shot for this
        // request, sharing the original deadline with the inherited job.
        var requested = false
        while generation == epoch, !output.failed, !Task.isCancelled, ContinuousClock.now < deadline {
            if let stamp = output.latest, ready(stamp) { return }
            if refreshJob == nil {
                guard !requested, current(epoch), sink === output else { return }
                requested = true
                refreshJob = Task { @MainActor [weak self] in
                    defer {
                        if self?.generation == epoch { self?.refreshJob = nil }
                        output.wakeReaders()
                    }
                    guard !Task.isCancelled, let sample = try? await still(), !Task.isCancelled,
                          let self, current(epoch), sink === output else { return }
                    output.receive(sample, still: true)
                }
            }
            await output.waitForUpdate(until: deadline)
        }
    }

    private func inspect(_ output: SideDiveDesktopFrames, target: Display, epoch: Int, after: Int64,
                         inputCurrent: @escaping @MainActor () -> Bool) async -> Snapshot? {
        guard inspectionJob == nil, let filter = primaryFilter, let normal = output.latest,
              inputCurrent() else { return nil }
        let density = CGFloat(filter.pointPixelScale)
        let logical = filter.contentRect.size
        guard density.isFinite, density > 0,
              abs(logical.width - target.bounds.width) < 1,
              abs(logical.height - target.bounds.height) < 1 else { return nil }
        // Request real backing pixels of the same full display, including
        // Retina pixels when the physical source has more than 1280.
        let physical = CGRect(origin: .zero, size: CGSize(width: logical.width * density,
                                                          height: logical.height * density))
        let config = Self.configuration(physical, maxEdge: 2048)
        let size = [config.width, config.height]
        guard size[0] >= normal.size[0], size[1] >= normal.size[1], size != normal.size else { return nil }

        var snapshot: Snapshot?
        var finished = false
        let requestedAt = Self.now()
        let deadline = ContinuousClock.now + .milliseconds(1_200)
        // A delayed system callback cannot keep a normal frame request open.
        // Retain the cancelled job until it settles so stills cannot pile up.
        let job = Task { @MainActor in
            defer {
                finished = true
                inspectionJob = nil
                output.wakeReaders()
            }
            guard !Task.isCancelled, current(epoch), sink === output, inputCurrent() else { return }
            guard let sample = try? await SCScreenshotManager.captureSampleBuffer(contentFilter: filter,
                           configuration: config), !Task.isCancelled, current(epoch), sink === output, inputCurrent(),
                  let (pixel, capturedAt) = SideDiveDesktopFrames.presentation(sample, still: true),
                  capturedAt > max(requestedAt, after, lastInputMs, publishedAt),
                  CVPixelBufferGetWidth(pixel) == size[0], CVPixelBufferGetHeight(pixel) == size[1],
                  let jpeg = await encoder.encode(.init(buffer: pixel), limit: 800_000),
                  !Task.isCancelled, ContinuousClock.now < deadline, current(epoch), sink === output, inputCurrent()
            else { return }
            snapshot = Snapshot(jpeg: jpeg, captureTime: capturedAt, size: size)
        }
        inspectionJob = job
        while !finished && !output.failed && !Task.isCancelled && ContinuousClock.now < deadline {
            await output.waitForUpdate(until: deadline)
        }
        if !finished { job.cancel() }
        return snapshot
    }

    func frame(displayID: CGDirectDisplayID?, hostWindow: CGWindowID?, canvasWindows: [CGWindowID]?,
               afterMs: Int64?, inspect requestedInspection: Bool,
               expectedTitle: String?, inputCurrent: @escaping @MainActor () -> Bool) async -> (frame: [String: Any]?, reason: String?, nativeCode: Int?) {
        if let reason = Self.captureRefusal() { stop(); return (nil, reason, nil) }
        let available = Self.displays()
        let target: Display?
        if let displayID {
            target = available.first { $0.id == displayID }
        } else {
            let cursor = CGEvent(source: nil)?.location
            target = cursor.flatMap { point in available.first { $0.bounds.contains(point) } } ??
                available.first { $0.id == CGMainDisplayID() } ?? available.first
        }
        guard let target else { return (nil, "display_unavailable", nil) }
        if selected != target.id || self.hostWindow != hostWindow || self.canvasWindows != canvasWindows ||
            layout != available || sink?.failed == true || (sink == nil && prepare == nil) {
            start(target, layout: available, hostWindow: hostWindow, canvasWindows: canvasWindows)
        }
        renewLease()
        let epoch = generation
        guard reading == nil else { return (nil, "capture_busy", nil) }
        reading = epoch
        let startedAt = Self.now()
        defer { if reading == epoch { reading = nil } }
        func ready(_ stamp: SideDiveDesktopFrames.Frame?) -> Bool {
            guard let stamp else { return false }
            return stamp.captureTime > (afterMs ?? 0) &&
                SideDiveDesktopPresentation.eligible(stamp.captureTime, afterInput: lastInputMs) &&
                (stamp.captureTime > publishedAt || (stamp.captureTime == publishedAt && !publishedInspection))
        }
        // Both resolutions use the same input and publication boundaries.
        // An inspection needs a live stream and its size, not a second,
        // newly captured normal image of the same display.
        let started = ContinuousClock.now
        let streamDeadline = started + .milliseconds(6 * SideDiveDesktopPresentation.periodMs)
        while !ready(sink?.latest), generation == epoch, !Task.isCancelled,
              ContinuousClock.now < streamDeadline {
            if requestedInspection, primaryFilter != nil, sink?.latest != nil,
               SideDiveDesktopPresentation.eligible(Self.now(), afterInput: lastInputMs) { break }
            if still != nil, SideDiveDesktopPresentation.needsStill(
                now: Self.now(), afterInput: lastInputMs, latest: sink?.latest?.captureTime
            ) { break }
            let next = min(streamDeadline, ContinuousClock.now + .milliseconds(SideDiveDesktopPresentation.periodMs / 2))
            if let output = sink {
                if output.failed { break }
                await output.waitForUpdate(until: next)
            } else {
                try? await Task.sleep(until: next, clock: .continuous)
            }
        }
        guard current(epoch), !Task.isCancelled, let output = sink else {
            return (nil, startFailure?.reason ?? Self.captureRefusal() ?? "capture_stream_pending", startFailure?.code)
        }
        let inspection = requestedInspection
            ? await inspect(output, target: target, epoch: epoch, after: afterMs ?? 0, inputCurrent: inputCurrent) : nil
        guard current(epoch), sink === output, !Task.isCancelled else {
            return (nil, Self.captureRefusal() ?? "capture_generation_changed", nil)
        }
        let primary: Snapshot
        let inspected: Bool
        if let inspection, inputCurrent(), inspection.captureTime > publishedAt,
           SideDiveDesktopPresentation.eligible(inspection.captureTime, afterInput: lastInputMs) {
            primary = inspection
            inspected = true
        } else {
            if !ready(output.latest) || Self.now() - (output.latest?.captureTime ?? 0) > 1800 {
                // Leave time for encoding and the reply before the host IPC
                // expires, including when a preceding inspection timed out.
                let deadline = min(ContinuousClock.now + .milliseconds(1_200),
                                   started + .milliseconds(expectedTitle == nil ? 1_600 : 2_400))
                await refresh(output, epoch: epoch, until: deadline) {
                    ready($0) && Self.now() - $0.captureTime <= 1800
                }
                guard current(epoch), sink === output, !Task.isCancelled else {
                    return (nil, Self.captureRefusal() ?? "capture_generation_changed", nil)
                }
            }
            guard let stamp = output.latest, ready(stamp) else {
                return (nil, output.failed ? "capture_stream_failed" : "capture_frame_pending", nil)
            }
            guard Self.now() - stamp.captureTime <= 2500 else { return (nil, "capture_frame_stale", nil) }
            let jpeg = await encodePrimary(stamp, epoch: epoch)
            guard current(epoch) else { return (nil, Self.captureRefusal() ?? "capture_generation_changed", nil) }
            guard let jpeg else { return (nil, "capture_encoding_failed", nil) }
            guard ready(stamp) else { return (nil, "capture_frame_pending", nil) }
            primary = Snapshot(jpeg: jpeg, captureTime: stamp.captureTime, size: stamp.size)
            inspected = false
        }
        var centers: [[Double]]?
        if requestedInspection, let expectedTitle, inputCurrent() {
            // Reserve time for the frame age check and host IPC even when
            // the high resolution still capture used its full budget.
            let now = Self.now()
            let budget = min(1_000, 2_200 - (now - primary.captureTime), 2_850 - (now - startedAt))
            centers = await visibleText.centers(in: primary.jpeg, matching: expectedTitle, budgetMs: budget)
            guard current(epoch), sink === output, inputCurrent(), primary.captureTime > lastInputMs else {
                return (nil, Self.captureRefusal() ?? "capture_generation_changed", nil)
            }
        }
        let time = Self.now()
        guard time - primary.captureTime <= 2500 else { return (nil, "capture_frame_stale", nil) }
        // The host limits a JSON response line to 3 MB. Send metadata for
        // additional monitors even if their thumbnails exceed the pixel budget.
        var remaining = 2_400_000 - primary.jpeg.utf8.count
        var otherScreens: [CGRect] = []
        let displays: [[String: Any]] = available.map { display in
            let r = display.bounds
            let isPrimary = display.id == target.id
            let scale = min(1, 280 / max(r.width, r.height))
            let thumbnailSize = [max(2, Int((r.width * scale).rounded())), max(2, Int((r.height * scale).rounded()))]
            var descriptor: [String: Any] = ["displayID": Int(display.id),
                "bounds": [r.minX, r.minY, r.width, r.height], "size": isPrimary ? primary.size : thumbnailSize]
            if isPrimary {
                descriptor["jpeg"] = primary.jpeg
                descriptor["captureTime"] = primary.captureTime
            } else if let thumbnail = thumbnails[display.id], time - thumbnail.captureTime <= 2500,
                      thumbnail.jpeg.utf8.count <= remaining {
                descriptor["size"] = thumbnail.size
                descriptor["jpeg"] = thumbnail.jpeg
                descriptor["captureTime"] = thumbnail.captureTime
                remaining -= thumbnail.jpeg.utf8.count
                // Only full desktop tiles actually published after the last
                // input can contain the keyboard receiver. Never bridge a gap.
                if unified, thumbnail.captureTime > lastInputMs { otherScreens.append(r) }
            }
            return descriptor
        }
        // Stream and inspection share one publication sequence. A raw stream
        // revision is only used to key its encoder cache.
        if primary.captureTime > publishedAt {
            publishedAt = primary.captureTime
            publishedRevision += 1
            publishedInspection = inspected
        }
        publishedImage = primary.jpeg
        if inputPictures[publishedRevision] == nil {
            inputPictures[publishedRevision] = InputPicture(time: publishedAt, otherScreens: otherScreens)
        }
        if inputPictures.count > 128, let oldest = inputPictures.keys.min() { inputPictures.removeValue(forKey: oldest) }
        var response: [String: Any] = ["activeDisplayID": Int(target.id), "generation": epoch, "revision": publishedRevision,
            "captureTime": time, "displays": displays]
        if unified && (available.count > 1 || canvasWindows != nil) { response["topology"] = topology }
        if inspected { response["inspection"] = true }
        if let centers { response["titleCenters"] = centers }
        if let cursor = CGEvent(source: nil)?.location, let display = available.first(where: { $0.bounds.contains(cursor) }) {
            response["cursorDisplayID"] = Int(display.id)
            response["cursorPosition"] = [cursor.x, cursor.y]
        }
        return (response, nil, nil)
    }

    func readPicture(epoch: Int, revision: Int, detail: Bool) async -> [SideDivePictureReader.Line]? {
        guard current(epoch), publishedRevision == revision, let picture = publishedImage else { return nil }
        let lines = await pictureReader.lines(picture, detail: detail)
        return current(epoch) ? lines : nil
    }

    func observedReceiver(epoch: Int, revision: Int) -> AXUIElement? {
        guard current(epoch), publishedRevision == revision else { return nil }
        return inputPictures[revision]?.receiver
    }

    // A voice sampler can advance the latest frame between policy checks.
    // This reader only compares an existing responder, never authorizes input.
    func editorReceiver(epoch: Int, revision: Int) -> AXUIElement? {
        guard current(epoch), let picture = inputPictures[revision], picture.time > lastInputMs else { return nil }
        return picture.receiver
    }

    func observeKeyboardApp(_ app: SideDiveKeyboardApp, revision: Int) {
        if inputPictures[revision]?.keyboardApp == nil { inputPictures[revision]?.keyboardApp = app }
    }

    func keyboardApp(for revision: Int) -> SideDiveKeyboardApp? {
        inputPictures[revision]?.keyboardApp
    }

    func otherScreens(for revision: Int) -> [CGRect] {
        inputPictures[revision]?.otherScreens ?? []
    }

    func observeReceiver(_ receiver: AXUIElement, display: CGRect, revision: Int) {
        if inputPictures[revision]?.receiver == nil {
            inputPictures[revision]?.receiver = receiver
            inputPictures[revision]?.receiverDisplay = display
        }
    }

    func keyboardBounds(epoch: Int, revision: Int) -> CGRect? {
        guard let primary = launcherBounds(for: epoch) else { return nil }
        return inputPictures[revision]?.receiverDisplay ?? primary
    }

    func observeKeyboardWindow(_ window: KeyboardWindow, revision: Int) {
        if inputPictures[revision]?.keyboardWindow == nil { inputPictures[revision]?.keyboardWindow = window }
    }

    func keyboardWindow(for revision: Int) -> KeyboardWindow? {
        inputPictures[revision]?.keyboardWindow
    }

    func sameReceiver(_ command: SideDiveDesktopCommand, _ target: SideDiveDesktopTarget, requireEvidence: Bool = false) -> Bool {
        guard command.action.keyboard else { return true }
        if command.action == .hotkey {
            return keyboardApp(for: command.revision)?.matches(target) == true
        }
        guard let seen = inputPictures[command.revision]?.receiver else { return !requireEvidence }
        guard let now = target.responder else { return false }
        return CFEqual(seen, now)
    }

    func launcherBounds(for epoch: Int) -> CGRect? {
        guard current(epoch) else { return nil }
        return layout.first(where: { $0.id == selected })?.bounds
    }

    func recordInput(at time: Int64, observed: Bool) -> Int64 {
        // A streamed frame can arrive between an input and the final AX
        // read. A visual check of that result must be newer than both.
        lastInputMs = max(lastInputMs, time, observed ? Self.now() : time)
        return lastInputMs
    }

    // Static windows can stop producing complete ScreenCaptureKit frames.
    // Refresh the stream's liveness from the same filter, without publishing
    // a new proposal revision or extending the lifetime of a rejected one.
    func refreshInputStreamIfIdle(_ command: SideDiveDesktopCommand) async {
        guard let output = sink, !output.failed, let frame = output.latest,
              Self.now() - max(frame.captureTime, publishedAt) > 1800, selected == command.displayID,
              inputPictures[command.revision] != nil, current(command.generation),
              !Task.isCancelled else { return }
        await refresh(output, epoch: command.generation, until: ContinuousClock.now + .milliseconds(1_200)) {
            Self.now() - $0.captureTime <= 1800
        }
    }

    func inputBounds(_ command: SideDiveDesktopCommand, after physicalInput: Double?) -> CGRect? {
        guard current(command.generation), selected == command.displayID,
              let stamp = sink?.latest, Self.now() - max(stamp.captureTime, publishedAt) <= 2500,
              let pictured = inputPictures[command.revision]?.time, pictured > lastInputMs,
              Double(pictured) / 1000 > (physicalInput ?? -.infinity),
              let display = layout.first(where: { $0.id == command.displayID }),
              [command.point, command.destination].compactMap({ $0 }).allSatisfy(display.bounds.contains)
        else { return nil }
        // Every validated delivery batch is active use, even if the
        // caller is awaiting its receipt and requesting no new frames.
        renewLease()
        // A keyboard event follows the observed responder, not the pointer.
        // Keep the selected stream and pointer coordinates unchanged.
        if command.action == .key || command.action == .type,
           let focused = inputPictures[command.revision]?.receiverDisplay { return focused }
        return display.bounds
    }
}

#if MEMMY_SIDE_DIVE_DEVELOPMENT
private struct SideDiveRecordingTime: Sendable {
    let host: CMTime
    let utc: TimeInterval

    init() {
        host = CMClockGetTime(CMClockGetHostTimeClock())
        utc = Date().timeIntervalSince1970
    }

    func metadata(at time: CMTime? = nil) -> [String: Int64] {
        let time = time ?? host
        return ["utcMs": Int64(((utc + (time - host).seconds) * 1000).rounded(.down)),
                "monotonicMs": Int64((time.seconds * 1000).rounded(.down))]
    }
}

// Development recordings retain the original streams even if the optional
// playback copy cannot be exported. Only the panel's authorized microphone
// spans are added. Silent gaps never replace or alter any recorded samples.
private struct SideDiveVoiceTrack: Decodable, Sendable {
    struct Span: Decodable, Sendable {
        let utcMs: Int64
        let offsetSamples: Int64
        let samples: Int64
    }
    let sampleRate: Int32
    let channels: Int
    let samples: Int64
    let spans: [Span]
    let incomplete: Bool

    static func load(_ directory: URL) -> Self? {
        let index = directory.appendingPathComponent("microphone.json")
        let wave = directory.appendingPathComponent("microphone.wav")
        guard let data = try? Data(contentsOf: index),
              let track = try? JSONDecoder().decode(Self.self, from: data),
              !track.incomplete, track.channels == 1, track.sampleRate == 16_000,
              track.samples > 0, track.samples <= Int64(UInt32.max) / 2,
              let info = try? FileManager.default.attributesOfItem(atPath: wave.path),
              info[.type] as? FileAttributeType == .typeRegular,
              (info[.size] as? NSNumber)?.int64Value == 44 + track.samples * 2 else { return nil }
        var offset: Int64 = 0
        for span in track.spans {
            guard span.utcMs > 0, span.utcMs < Int64.max / 16,
                  span.offsetSamples == offset, span.samples > 0,
                  span.samples <= track.samples - offset else { return nil }
            offset += span.samples
        }
        return offset == track.samples ? track : nil
    }

    // Empty edit lists between PCM ranges are interpreted inconsistently
    // across players. In the review copy only, use zero-filled sparse holes.
    private func align(_ input: URL, at output: URL) throws -> Int64 {
        let source = try FileHandle(forReadingFrom: input)
        defer { try? source.close() }
        guard var header = try source.read(upToCount: 44), header.count == 44,
              let first = spans.first else { throw CocoaError(.fileReadCorruptFile) }
        let fd = open(output.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var cursor: Int64 = 0
        for span in spans {
            cursor = max(cursor, (span.utcMs - first.utcMs) * 16)
            guard cursor <= (Int64(UInt32.max) - 36) / 2 - span.samples else {
                throw CocoaError(.fileWriteOutOfSpace)
            }
            try file.seek(toOffset: UInt64(44 + cursor * 2))
            var left = Int(span.samples * 2)
            while left > 0 {
                guard let chunk = try source.read(upToCount: min(left, 262_144)), !chunk.isEmpty else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                try file.write(contentsOf: chunk)
                left -= chunk.count
            }
            cursor += span.samples
        }
        for (index, length) in [(4, cursor * 2 + 36), (40, cursor * 2)] {
            withUnsafeBytes(of: UInt32(length).littleEndian) { header.replaceSubrange(index..<index + 4, with: $0) }
        }
        try file.seek(toOffset: 0)
        try file.write(contentsOf: header)
        return cursor
    }

    func playback(directory: URL, video: String, videoStartMs: Int64) async -> String? {
        guard let first = spans.first else { return nil }
        let picture = AVURLAsset(url: directory.appendingPathComponent(video))
        let input = directory.appendingPathComponent("microphone.wav")
        let aligned = directory.appendingPathComponent(".\(UUID().uuidString).wav")
        defer { if spans.count > 1 { try? FileManager.default.removeItem(at: aligned) } }
        let movie = AVMutableComposition()
        let output = directory.appendingPathComponent(video).deletingPathExtension()
            .appendingPathExtension("review.mov")
        let start = min(videoStartMs, first.utcMs)
        func elapsed(_ time: Int64) -> CMTime { CMTime(value: time - start, timescale: 1000) }
        do {
            let count = spans.count > 1 ? try align(input, at: aligned) : samples
            let speech = AVURLAsset(url: spans.count > 1 ? aligned : input)
            guard let source = try await picture.loadTracks(withMediaType: .video).first,
                  let mic = try await speech.loadTracks(withMediaType: .audio).first,
                  let visual = movie.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid),
                  let voice = movie.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
            else { return nil }
            let range = try await source.load(.timeRange)
            try visual.insertTimeRange(range, of: source, at: elapsed(videoStartMs))
            let slice = CMTimeRange(start: .zero, duration: CMTime(value: count, timescale: sampleRate))
            try voice.insertTimeRange(slice, of: mic, at: elapsed(first.utcMs))
            guard let writer = AVAssetExportSession(asset: movie, presetName: AVAssetExportPresetPassthrough),
                  writer.supportedFileTypes.contains(.mov) else { return nil }
            if #available(macOS 15.0, *) {
                try await writer.export(to: output, as: .mov)
            } else {
                writer.outputURL = output
                writer.outputFileType = .mov
                await writer.export()
                guard writer.status == .completed else { return nil }
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: output.path)
            return output.lastPathComponent
        } catch { return nil }
    }
}

private struct SideDiveRecordingClip: Sendable {
    let status: String
    let frames: Int
    let file: String?
    let bytes: Int?
    let origin: [String: Int64]?
    let first: [String: Int64]?
    let last: [String: Int64]?
}

private final class SideDiveRecordingWriter: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let queue: DispatchQueue
    private let file: URL
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let pixels: AVAssetWriterInputPixelBufferAdaptor
    private let clock: SideDiveRecordingTime
    private let onFailure: @Sendable () -> Void
    // Writer state is confined to the sample queue. The stop flag can be set
    // directly by the main actor before waiting for CaptureKit or the writer.
    private let gate = NSLock()
    private var stopped = false
    private var origin: CMTime?
    private var first: CMTime?
    private var last: CMTime?
    private var frames = 0
    private var failed = false

    init(file: URL, width: Int, height: Int, clock: SideDiveRecordingTime,
         onFailure: @escaping @Sendable () -> Void) throws {
        self.file = file
        self.clock = clock
        self.onFailure = onFailure
        queue = DispatchQueue(label: "ai.memtensor.sidedive.dev-recording", qos: .utility)
        writer = try AVAssetWriter(outputURL: file, fileType: .mp4)
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: 1_600_000,
                AVVideoExpectedSourceFrameRateKey: 10,
                AVVideoMaxKeyFrameIntervalKey: 20
            ]
        ])
        input.expectsMediaDataInRealTime = true
        pixels = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input)
        guard writer.canAdd(input) else { throw CocoaError(.fileWriteUnknown) }
        writer.add(input)
        super.init()
    }

    func stopAcceptingFrames() {
        gate.withLock { stopped = true }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !gate.withLock({ stopped }), !failed,
              let buffer = CMSampleBufferGetImageBuffer(sample),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int,
              SCFrameStatus(rawValue: raw) == .complete else { return }
        let time = CMSampleBufferGetPresentationTimeStamp(sample)
        guard time.isNumeric, time >= clock.host, last.map({ time > $0 }) ?? true else { return }
        if origin == nil {
            guard writer.startWriting() else { reportFailure(); return }
            writer.startSession(atSourceTime: time)
            origin = time
        }
        guard input.isReadyForMoreMediaData else { return }
        guard pixels.append(buffer, withPresentationTime: time) else { reportFailure(); return }
        if first == nil { first = time }
        last = time
        frames += 1
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        if !gate.withLock({ stopped }) { onFailure() }
    }

    private func reportFailure() {
        failed = true
        onFailure()
    }

    func finish(at time: SideDiveRecordingTime) async -> SideDiveRecordingClip {
        await withCheckedContinuation { result in
            queue.async { [self] in
                guard !failed, frames > 0, let last, writer.status == .writing else {
                    let status = failed || writer.status == .failed ? "encode_failed" : "empty"
                    if writer.status == .writing { writer.cancelWriting() }
                    result.resume(returning: discard(status: status))
                    return
                }
                // An inactive monitor may only send one frame. Hold its last
                // frame through the stop time to keep per-display clips aligned.
                writer.endSession(atSourceTime: max(time.host, last + CMTime(value: 1, timescale: 10)))
                input.markAsFinished()
                writer.finishWriting { [self] in
                    queue.async { [self] in
                        guard writer.status == .completed,
                              let bytes = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, bytes > 0 else {
                            result.resume(returning: discard(status: "encode_failed"))
                            return
                        }
                        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
                        result.resume(returning: SideDiveRecordingClip(status: "written", frames: frames,
                            file: file.lastPathComponent, bytes: bytes,
                            origin: origin.map { clock.metadata(at: $0) },
                            first: first.map { clock.metadata(at: $0) }, last: clock.metadata(at: last)))
                    }
                }
            }
        }
    }

    private func discard(status: String) -> SideDiveRecordingClip {
        try? FileManager.default.removeItem(at: file)
        return SideDiveRecordingClip(status: status, frames: frames, file: nil, bytes: nil, origin: nil,
                                    first: nil, last: nil)
    }
}

@MainActor
private final class SideDiveDeveloperRecording {
    private struct Stream {
        let display: SideDiveDesktopCapture.Display
        let dimensions: [Int]
        let stream: SCStream
        let writer: SideDiveRecordingWriter
    }

    private struct Result {
        let displayCount: Int
        let clipCount: Int
        let manifestWritten: Bool

        var response: [String: Any] {
            if !manifestWritten { return ["ok": false, "reason": "filesystem"] }
            return ["ok": true, "displayCount": displayCount, "clipCount": clipCount]
        }
    }

    private final class Session {
        let id: UUID
        let directory: URL
        let clock = SideDiveRecordingTime()
        let layout: [SideDiveDesktopCapture.Display]
        var tracks: [Stream] = []
        var started: [CGDirectDisplayID: SideDiveRecordingTime] = [:]
        var preparation: Task<String?, Never>?
        var completion: Task<Result, Never>?

        init(id: UUID, directory: URL, layout: [SideDiveDesktopCapture.Display]) {
            self.id = id
            self.directory = directory
            self.layout = layout
        }
    }

    private let root: URL? = {
        guard let value = ProcessInfo.processInfo.environment["MEMMATE_DEV_SIDE_DIVE_RECORDINGS"],
              value.hasPrefix("/") else { return nil }
        let url = URL(fileURLWithPath: value, isDirectory: true).standardizedFileURL
        let canonical = url.resolvingSymlinksInPath()
        guard url.path == canonical.path, url.path != "/",
              let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
              attributes[.type] as? FileAttributeType == .typeDirectory,
              (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
              let mode = (attributes[.posixPermissions] as? NSNumber)?.intValue, mode & 0o777 == 0o700 else { return nil }
        return url
    }()
    private var active: Session?
    private var previous: (id: UUID, result: Result)?
    var onInterrupted: ((String) -> Void)?

    var enabled: Bool { root != nil }

    func start(_ id: UUID, reply: @escaping @MainActor ([String: Any]) -> Void) {
        guard let root else { reply(["ok": false, "reason": "disabled"]); return }
        guard active == nil else { reply(["ok": false, "reason": "busy"]); return }
        if let reason = SideDiveDesktopCapture.captureRefusal() { reply(["ok": false, "reason": reason]); return }
        let layout = SideDiveDesktopCapture.displays()
        guard !layout.isEmpty else { reply(["ok": false, "reason": "no_displays"]); return }
        let directory = root.appendingPathComponent(id.uuidString.lowercased(), isDirectory: true)
        guard directory.path.withCString({ Darwin.mkdir($0, 0o700) }) == 0 else {
            reply(["ok": false, "reason": "filesystem"])
            return
        }
        let session = Session(id: id, directory: directory, layout: layout)
        active = session
        let prepare = Task { await configure(session) }
        session.preparation = prepare
        Task {
            if let error = await prepare.value {
                if session.completion == nil { _ = await completing(session, reason: error).value }
                reply(["ok": false, "reason": error])
            } else if session.completion != nil {
                reply(["ok": false, "reason": "stopped"])
            } else {
                reply(["ok": true, "displayCount": layout.count])
            }
        }
    }

    private func configure(_ session: Session) async -> String? {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard !Task.isCancelled else { return "stopped" }
            if let reason = SideDiveDesktopCapture.captureRefusal() { return reason }
            guard session.layout == SideDiveDesktopCapture.displays() else { return "capture_setup" }
            for display in session.layout {
                guard let available = content.displays.first(where: { $0.displayID == display.id }) else {
                    return "capture_setup"
                }
                let bounds = display.bounds
                let scale = min(1, 1280 / max(bounds.width, bounds.height))
                let config = SCStreamConfiguration()
                config.width = max(2, Int((bounds.width * scale / 2).rounded()) * 2)
                config.height = max(2, Int((bounds.height * scale / 2).rounded()) * 2)
                config.preservesAspectRatio = true
                config.minimumFrameInterval = CMTime(value: 1, timescale: 10)
                config.queueDepth = 3
                config.showsCursor = true
                config.capturesAudio = false
                if #available(macOS 15.0, *) { config.captureMicrophone = false }
                SideDiveImage.configure(config)
                let file = session.directory.appendingPathComponent("display-\(display.id).mp4")
                let id = session.id
                let writer = try SideDiveRecordingWriter(file: file, width: config.width, height: config.height,
                    clock: session.clock) { [weak self] in
                    Task { @MainActor in
                        guard let self, let active = self.active, active.id == id else { return }
                        _ = self.completing(active, reason: "capture_failed")
                    }
                }
                let filter = SCContentFilter(display: available, excludingApplications: [], exceptingWindows: [])
                let stream = SCStream(filter: filter, configuration: config, delegate: writer)
                try stream.addStreamOutput(writer, type: .screen, sampleHandlerQueue: writer.queue)
                session.tracks.append(Stream(display: display, dimensions: [config.width, config.height],
                                             stream: stream, writer: writer))
            }
            // Start separately on each physical monitor. Capture each initial
            // frame, including when the inactive monitor is static.
            for track in session.tracks {
                guard !Task.isCancelled else { return "stopped" }
                try await track.stream.startCapture()
                session.started[track.display.id] = SideDiveRecordingTime()
            }
            guard !Task.isCancelled else { return "stopped" }
            return nil
        } catch {
            return Task.isCancelled ? "stopped" : "capture_setup"
        }
    }

    func stop(_ id: UUID, reply: @escaping @MainActor ([String: Any]) -> Void) {
        guard enabled else { reply(["ok": false, "reason": "disabled"]); return }
        if let session = active, session.id == id {
            let task = completing(session, reason: "panel_closed")
            Task { reply(await task.value.response) }
        } else if let previous, previous.id == id {
            reply(previous.result.response)
        } else {
            reply(["ok": false, "reason": "session_not_found"])
        }
    }

    func retire(reason: String) {
        if let active { _ = completing(active, reason: reason) }
    }

    func finishBeforeExit() async {
        if let active { _ = await completing(active, reason: "host_quit").value }
    }

    var isActive: Bool { active != nil }

    private func completing(_ session: Session, reason: String) -> Task<Result, Never> {
        if let completion = session.completion { return completion }
        let end = SideDiveRecordingTime()
        for track in session.tracks { track.writer.stopAcceptingFrames() }
        session.preparation?.cancel()
        let completion = Task {
            _ = await session.preparation?.value
            for track in session.tracks { try? await track.stream.stopCapture() }
            let directory = session.directory
            let microphone = SideDiveVoiceTrack.load(directory)
            var clips = [[String: Any]]()
            var clipCount = 0
            for display in session.layout {
                let bounds = display.bounds
                var entry: [String: Any] = ["displayID": Int(display.id),
                    "bounds": [bounds.minX, bounds.minY, bounds.width, bounds.height], "status": "not_configured"]
                if let track = session.tracks.first(where: { $0.display.id == display.id }) {
                    let clip = await track.writer.finish(at: end)
                    entry["size"] = track.dimensions
                    entry["status"] = clip.status
                    entry["frames"] = clip.frames
                    entry["file"] = clip.file
                    entry["bytes"] = clip.bytes
                    entry["firstFrame"] = clip.first
                    entry["lastFrame"] = clip.last
                    entry["start"] = clip.first
                    entry["timelineStart"] = clip.origin
                    entry["startedAtMs"] = session.started[display.id]?.metadata()["utcMs"]
                    entry["firstFrameAtMs"] = clip.first?["utcMs"]
                    entry["timelineStartAtMs"] = clip.origin?["utcMs"]
                    if let file = clip.file {
                        entry["end"] = end.metadata()
                        clipCount += 1
                        if let microphone, let start = clip.origin?["utcMs"] {
                            entry["playback"] = await Task.detached(priority: .utility) {
                                await microphone.playback(directory: directory, video: file, videoStartMs: start)
                            }.value
                        }
                    }
                }
                clips.append(entry)
            }
            var manifest: [String: Any] = ["version": 1, "sessionID": session.id.uuidString.lowercased(),
                "start": session.clock.metadata(), "end": end.metadata(), "reason": reason,
                "frameUtcEstimated": true, "displays": clips]
            if FileManager.default.fileExists(atPath: session.directory.appendingPathComponent("microphone.json").path) {
                manifest["microphone"] = ["file": "microphone.wav", "index": "microphone.json"]
            }
            let file = session.directory.appendingPathComponent("manifest.json")
            let written: Bool
            do {
                let data = try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
                try data.write(to: file, options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
                written = true
            } catch {
                written = false
            }
            let result = Result(displayCount: session.layout.count, clipCount: clipCount, manifestWritten: written)
            previous = (session.id, result)
            self.active = nil
            return result
        }
        session.completion = completion
        if ["display_topology_changed", "screen_unavailable", "capture_failed"].contains(reason) {
            onInterrupted?(reason)
        }
        return completion
    }
}

#endif
// Keep the old hit-test grid, including the exact destination. Only the
// last verified point of a group needs a mouse-dragged event. At fast
// speed macOS receivers saw about 20 events over an 800-point drag.
private struct SideDiveDesktopDrag {
    let start: CGPoint
    let end: CGPoint
    let probes: Int
    let samples: Int

    init(from start: CGPoint, to end: CGPoint, spacing: Double) {
        self.start = start
        self.end = end
        let distance = hypot(end.x - start.x, end.y - start.y)
        probes = Int(min(72, max(8, distance / 14)))
        samples = Int(min(Double(probes), max(8, (distance / spacing).rounded(.up))))
    }

    func points(for sample: Int) -> ClosedRange<Int> {
        let previous = (sample - 1) * probes / samples
        return (previous + 1)...(sample * probes / samples)
    }

    func point(at index: Int) -> CGPoint {
        if index == probes { return end }
        let progress = CGFloat(index) / CGFloat(probes)
        return CGPoint(x: start.x + (end.x - start.x) * progress, y: start.y + (end.y - start.y) * progress)
    }

    // Include the AX work in the sample interval. After a stall rebase
    // instead of sending a burst or skipping a section of the path.
    static func next(_ previous: ContinuousClock.Instant, now: ContinuousClock.Instant) -> ContinuousClock.Instant {
        max(previous + .milliseconds(10), now + .milliseconds(4))
    }
}

// One request over the signed helper's private pipe. Display actions and
// window observations have separate identifiers and authorization paths.
private struct SideDiveDesktopCommand: Equatable {
    enum Action: String {
        case click, move, scroll, drag, key, type, hotkey
        case openApp = "open_app"

        var keyboard: Bool { self == .key || self == .type || self == .hotkey }
    }

    enum Button: String {
        case left, right, middle

        var quartz: CGMouseButton {
            switch self {
            case .left: .left
            case .right: .right
            case .middle: .center
            }
        }

        var events: (down: CGEventType, up: CGEventType, drag: CGEventType) {
            switch self {
            case .left: (.leftMouseDown, .leftMouseUp, .leftMouseDragged)
            case .right: (.rightMouseDown, .rightMouseUp, .rightMouseDragged)
            case .middle: (.otherMouseDown, .otherMouseUp, .otherMouseDragged)
            }
        }
    }

    let displayID: CGDirectDisplayID
    let generation: Int
    let revision: Int
    let inputRevision: Int
    let action: Action
    let panelRevision: Int?
    let point: CGPoint?
    let destination: CGPoint?
    let button: Button
    let count: Int
    let dx: Int32
    let dy: Int32
    let key: String?
    let text: String?
    let modifiers: [String]
    let applicationID: String?
    let applicationExecutable: String?
    let documentBreak: Bool
    let expectedTitle: String?
    let pointerRate: Double
    let dragSpacing: Double

    init?(_ item: [String: Any]) {
        func number(_ field: String) -> Double? {
            guard let value = item[field] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
                  value.doubleValue.isFinite else { return nil }
            return value.doubleValue
        }
        func integer<T: FixedWidthInteger>(_ field: String, fallback: T? = nil) -> T? {
            item[field] == nil ? fallback : number(field).flatMap(T.init(exactly:))
        }
        func point(_ x: String, _ y: String) -> CGPoint? {
            guard let x = number(x), let y = number(y) else { return nil }
            return CGPoint(x: x, y: y)
        }
        guard let displayID: UInt32 = integer("displayID"), displayID > 0,
              let generation: Int = integer("generation"), generation > 0,
              let revision: Int = integer("revision"), revision > 0,
              let inputRevision: Int = integer("inputRevision"), inputRevision >= 0,
              let action = (item["action"] as? String).flatMap(Action.init(rawValue:)),
              let button = (item["button"] == nil ? "left" : item["button"] as? String).flatMap(Button.init(rawValue:)),
              let count: Int = integer("count", fallback: 1), (1...3).contains(count),
              let dx: Int32 = integer("dx", fallback: 0),
              let dy: Int32 = integer("dy", fallback: 0),
              let modifiers = item["modifiers"] == nil ? [] : item["modifiers"] as? [String], modifiers.count <= 4,
              modifiers.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 15 && !$0.contains("+") })
        else { return nil }
        if item["panelRevision"] != nil {
            guard action == .type || action == .key,
                  let earlier: Int = integer("panelRevision"), earlier > 0, earlier < revision else { return nil }
            panelRevision = earlier
        } else { panelRevision = nil }
        let at = point("x", "y")
        let to = point("toX", "toY")
        let key = item["key"] as? String
        let text = item["text"] as? String
        if let value = item["lineBreak"] {
            guard action == .type, value as? String == "shift+enter",
                  let text, text.contains("\n"), !text.contains("\r"),
                  text.unicodeScalars.allSatisfy({ $0.value == 10 || !CharacterSet.newlines.contains($0) }),
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            documentBreak = true
        } else { documentBreak = false }
        // The name is never a path. Only the trusted host may attach
        // the bundle and executable determined by the installed-app resolver.
        applicationID = action == .openApp ? item["app"] as? String : nil
        applicationExecutable = action == .openApp ? item["executable"] as? String : nil
        expectedTitle = item["expectedTitle"] as? String
        if item["expectedTitle"] != nil {
            guard action == .click, let expectedTitle, !expectedTitle.isEmpty,
                  expectedTitle.utf16.count <= 160, !expectedTitle.contains("\0") else { return nil }
        }
        switch action {
        case .openApp:
            guard let applicationID, !applicationID.isEmpty, applicationID.utf8.count <= 256,
                  let applicationExecutable, applicationExecutable.hasPrefix("/"), applicationExecutable.utf8.count <= 4096,
                  ["text", "key", "x", "y", "toX", "toY", "dx", "dy", "modifiers", "button", "count"].allSatisfy({ item[$0] == nil })
            else { return nil }
        case .hotkey:
            guard let key, SideDiveGesture.SystemShortcut.ids[key] != nil,
                  item["text"] == nil, modifiers.isEmpty, at == nil, to == nil else { return nil }
        case .key:
            guard let key, !key.isEmpty, key.utf16.count <= 80, item["text"] == nil else { return nil }
        case .type:
            // Match the desktop protocol's UTF-16 string length. UTF-8 byte
            // counts would silently give different limits to different scripts.
            guard let text, !text.isEmpty, text.utf16.count <= 16_000, modifiers.isEmpty, item["key"] == nil else { return nil }
        default:
            guard item["key"] == nil, item["text"] == nil, at != nil,
                  action != .drag || to != nil, action != .scroll || dx != 0 || dy != 0 else { return nil }
        }
        self.displayID = displayID
        self.generation = generation
        self.revision = revision
        self.inputRevision = inputRevision
        self.action = action
        switch item["speed"] as? String {
        // Fast travel still emits visible move samples and permits takeover.
        case "fast":
            pointerRate = 10400
            dragSpacing = 40
        case "deliberate":
            pointerRate = 2600
            dragSpacing = 14
        default:
            pointerRate = 5200
            dragSpacing = 28
        }
        self.point = action.keyboard ? nil : at
        self.destination = action == .drag ? to : nil
        self.button = button
        self.count = count
        self.dx = dx
        self.dy = dy
        self.key = key
        self.text = text
        self.modifiers = modifiers
    }
}

private enum SideDiveLauncherKind: String {
    case application, folder, item

    init(subrole: String) {
        switch subrole {
        case "AXApplicationDockItem": self = .application
        case "AXFolderDockItem": self = .folder
        default: self = .item
        }
    }
}

// The launcher is a nonactivating panel. Its key view can change without
// changing the foreground application. Keep the process instance private.
private struct SideDiveKeyboardApp: Equatable {
    let pid: pid_t
    let launch: Double

    func matches(_ target: SideDiveDesktopTarget) -> Bool {
        pid == target.pid && launch == target.launch
    }
}

private struct SideDiveDesktopTarget {
    let pid: pid_t
    let app: String
    let launch: Double
    let executable: String
    let name: String
    let responder: AXUIElement?
    let label: String?
    let launcherKind: SideDiveLauncherKind?
    var applicationURL: URL?
    var titleVerified = false
    struct DropOwner: Equatable {
        let pid: pid_t
        let launch: Double
        let windowID: UInt32?
    }
    var dropOwner: DropOwner?
    var windowID: UInt32?
    var window: AXUIElement?
    var role: String?

    func matches(_ other: Self) -> Bool {
        guard pid == other.pid, app == other.app, launch == other.launch, executable == other.executable,
              label == other.label, launcherKind == other.launcherKind, titleVerified == other.titleVerified,
              applicationURL == other.applicationURL, dropOwner == other.dropOwner,
              role == other.role, window == other.window, windowID == other.windowID else { return false }
        guard let responder else { return other.responder == nil }
        guard let fresh = other.responder else { return false }
        return CFEqual(responder, fresh)
    }

    var publicFields: [String: Any] {
        var response: [String: Any] = ["ok": true, "pid": Int(pid), "app": app, "launch": launch,
                                      "executable": executable, "name": name]
        if let label { response["label"] = label }
        if let launcherKind { response["launcherKind"] = launcherKind.rawValue }
        if titleVerified { response["titleVerified"] = true }
        if applicationURL != nil && pid == 0 {
            response.removeValue(forKey: "pid")
            response.removeValue(forKey: "launch")
            response["unlaunched"] = true
        }
        return response
    }
}

// Equality evidence remains in this helper. The host only sees the random
// handle, not the digest, selection, element, window or contents.
private struct SideDiveEditorMark {
    let stamp = UUID()
    let identity: SideDiveDesktopTarget
    let window: AXUIElement
    let digest: SHA256.Digest
    let selection: CFRange

    func matches(_ other: Self) -> Bool {
        identity.matches(other.identity) && CFEqual(window, other.window) &&
            digest == other.digest && selection.location == other.selection.location && selection.length == other.selection.length
    }
}

private struct SideDiveDesktopRefusal: Error {
    let code: String
    init(_ code: String) { self.code = code }
}

@MainActor
private final class SideDiveDesktopDelivery {
    private let marker: UInt64
    private(set) var afterMs: Int64?
    var foregroundDisplayID: CGDirectDisplayID?
    var emitted: Bool { afterMs != nil }
    var toggle: (before: Bool, after: Bool)?
    var scrollPosition: (axis: String, before: Double, after: Double, area: CGRect)?
    var releases = [CGEvent]()

    var pointer: ((String, CGPoint) -> Void)?
    var progress: ((Int) -> Void)?
    var textEffect: String?
    init(marker: UInt64) { self.marker = marker }

    func post(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: Int64(bitPattern: marker))
        // Keep the wheel on the desktop so WindowServer hit-tests its point.
        // Pixel deltas are already in display units. Don't pass them through
        // device wheel acceleration or remapping a second time.
        event.post(tap: event.type == .scrollWheel ? .cgSessionEventTap : .cghidEventTap)
        switch event.type {
        case .mouseMoved: pointer?("move", event.location)
        case .leftMouseDown, .rightMouseDown, .otherMouseDown: pointer?("down", event.location)
        case .leftMouseDragged, .rightMouseDragged, .otherMouseDragged: pointer?("drag", event.location)
        case .leftMouseUp, .rightMouseUp, .otherMouseUp: pointer?("up", event.location)
        default: break
        }
        // Approaching a button isn't evidence the click was sent.
        if event.type != .mouseMoved { markSent() }
    }

    func markSent() {
        afterMs = Int64(CMClockGetTime(CMClockGetHostTimeClock()).seconds * 1000)
    }

    func release(atCurrentPointer: Bool = false) {
        let cleanup = releases
        releases = []
        for event in cleanup {
            if atCurrentPointer, [.leftMouseUp, .rightMouseUp, .otherMouseUp].contains(event.type),
               let point = CGEvent(source: nil)?.location { event.location = point }
            post(event)
        }
    }
}

@MainActor
final class SideDiveWatch: NSObject {
    private let applications = SideDiveAppDirectory()
    private var warmup: Task<Void, Never>?
    private var lookups: [Int: Task<Void, Never>] = [:]
    private var scanProgress: Int?
    private let pacing = ClickPacing()
    private var pacingID: Int?
    private var input = Data()
    private var monitor: Any?
    private var observers: [NSObjectProtocol] = []
    private var video = SideDiveVideoWriter.open()
    private var sendingVideo = false
    private var newerPicture = false
    private var videoCadence = SideDiveVideoCadence(displayHz: nil)
    private var videoPulse: DispatchSourceTimer?
    private var stream: SCStream?
    private var geometry: Timer?
    private var still: (@MainActor () async throws -> CMSampleBuffer)?
    private var inspectionSource: (filter: SCContentFilter, launch: Double, size: CGSize?)?
    private var inspectionTask: (id: Int, task: Task<Void, Never>)?
    private var refresh: (id: Int, image: Bool, after: Double, deadline: Double, task: Task<Void, Never>)?
    private var captureBounds: CGRect?
    private var generation = 0
    private var frames: SideDiveFrames?
    private var window: CGWindowID = 0
    private var pid: pid_t = 0
    private var lastMotion = -1.0
    private var activity = SideDiveInputBoundary()
    private var keyboardCheck: Task<Void, Never>?
    private let ci = CIContext(options: [.cacheIntermediates: false])
    private let desktop = SideDiveDesktopCapture()
    // Acknowledge our own Quartz events even if WindowServer does not
    // attach the source PID. The high word is the click-pacing marker family.
    private let desktopEventMarker = 0x534B_5942_0000_0000 | UInt64(UInt32.random(in: 1...UInt32.max))
    private var desktopLookup: Int?
    private var desktopApproval: (command: SideDiveDesktopCommand, target: SideDiveDesktopTarget)?
    // Physical input cancels approval. A review may still compare the old
    // receiver against a new hit, but can never restore the consumed grant.
    private var desktopReview: (stamp: UUID, target: SideDiveDesktopTarget)?
    private var editorMarks = [SideDiveEditorMark]()
    private var desktopGesture: (id: Int, delivery: SideDiveDesktopDelivery, task: Task<Void, Never>)?
    #if MEMMY_SIDE_DIVE_DEVELOPMENT
    private let developerRecording = SideDiveDeveloperRecording()
    #endif
    private var exiting = false

    static func run() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let watch = SideDiveWatch()
        watch.begin()
        withExtendedLifetime(watch) { app.run() }
    }

    private func send(_ object: [String: Any]) {
        guard !exiting else { return }
        guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
        data.append(10)
        do { try FileHandle.standardOutput.write(contentsOf: data) }
        catch { finishAndExit(0) }
    }

    private func finishAndExit(_ status: Int32) {
        guard !exiting else { return }
        warmup?.cancel()
        for task in lookups.values { task.cancel() }
        cancelDesktopInput()
        #if MEMMY_SIDE_DIVE_DEVELOPMENT
        if !developerRecording.isActive { exit(status) }
        exiting = true
        developerRecording.retire(reason: "host_quit")
        Task {
            await developerRecording.finishBeforeExit()
            exit(status)
        }
        Task {
            try? await Task.sleep(for: .seconds(20))
            exit(status)
        }
        #else
        exit(status)
        #endif
    }

    private func active() {
        guard let front = NSWorkspace.shared.frontmostApplication else { return }
        send(["kind": "active", "app": front.bundleIdentifier ?? "", "name": front.localizedName ?? "",
              "pid": Int(front.processIdentifier)])
    }

    private func begin() {
        preheatApplications()
        #if MEMMY_SIDE_DIVE_DEVELOPMENT
        // A disconnected development host should still let the writer finish
        // closing files. The normal helper retains its existing signal path.
        if developerRecording.enabled {
            signal(SIGPIPE, SIG_IGN)
            developerRecording.onInterrupted = { [weak self] reason in
                self?.send(["kind": "developerRecordingInterrupted", "reason": reason])
            }
        }
        #endif
        let center = NSWorkspace.shared.notificationCenter
        observers.append(center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.active() }
        })
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.suspend() }
            })
        }
        observers.append(DistributedNotificationCenter.default().addObserver(forName: NSNotification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.suspend() }
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                if let self, self.desktopGesture == nil, self.desktopApproval == nil,
                   self.desktopReview == nil, self.desktop.unchangedDisplayGrid {
                    self.send(["kind": "work-area"])
                    return
                }
                self?.releaseWindow()
                self?.cancelDesktopInput()
                self?.desktop.stop()
                #if MEMMY_SIDE_DIVE_DEVELOPMENT
                self?.developerRecording.retire(reason: "display_topology_changed")
                #endif
                self?.send(["kind": "displays"])
            }
        })
        // Observe presence only. No characters, key codes or pointer positions
        // leave this process. Ignore clicks generated by the automation worker.
        monitor = NSEvent.addGlobalMonitorForEvents(matching: [
            .keyDown, .keyUp, .flagsChanged, .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown,
            .leftMouseUp, .rightMouseUp, .otherMouseUp, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel
        ]) { [weak self] event in
            MainActor.assumeIsolated { self?.inputEvent(event) }
        }
        FileHandle.standardInput.readabilityHandler = { [weak self] source in
            let bytes = source.availableData
            DispatchQueue.main.async {
                if bytes.isEmpty { self?.finishAndExit(0) }
                else { self?.receive(bytes) }
            }
        }
        active()
        send(["kind": "ready", "monitor": monitor != nil])
        Task(priority: .utility) { [weak self] in
            guard let self else { return }
            let start = ProcessInfo.processInfo.systemUptime
            let prepared = await desktop.prepareReading()
            send(["kind": "desktopReadingPrepared", "ok": prepared,
                  "elapsedMs": Int((ProcessInfo.processInfo.systemUptime - start) * 1000)])
        }
    }

    private func inputEvent(_ event: NSEvent) {
        let cg = event.cgEvent
        let timestamp = cg.map { Double($0.timestamp) / 1_000_000_000 } ?? event.timestamp
        let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        if let cg, UInt64(bitPattern: cg.getIntegerValueField(.eventSourceUserData)) == desktopEventMarker ||
            SideDiveEventSource.isHelper(cg.getIntegerValueField(.eventSourceUnixProcessID), at: timestamp, now: now) { return }
        let at = timestamp.isFinite && timestamp > 0 && timestamp <= now ? timestamp : now
        guard let notice = activity.record(event, at: at) else { return }
        cancelDesktopInput()
        if notice.kind == "key" || notice.kind == "stop" { updateKeyboardCheck() }
        // Tab is consumed by ClickPacing's tap. All other physical activity
        // cancels an open review, even between throttled motion notifications.
        if pacingID != nil { pacing.finish() }
        if notice.kind == "stop" {
            desktop.stop()
            send(["kind": "stop"])
            return
        }
        // Suppress redundant motion messages only. Samples still report
        // the actual last movement, even between these notifications.
        if notice.kind == "motion" {
            guard now - lastMotion > 0.06 else { return }
            lastMotion = now
        }
        var message: [String: Any] = ["kind": notice.kind, "edge": notice.edge]
        activity.add(to: &message)
        send(message)
    }

    // Waiting for input can stop the stream. Keep this check independent
    // of capture and run only while an observed key remains outstanding.
    private func updateKeyboardCheck() {
        guard activity.keysDown else { keyboardCheck?.cancel(); keyboardCheck = nil; return }
        guard keyboardCheck == nil else { return }
        keyboardCheck = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                guard !Task.isCancelled, let self else { return }
                guard let edge = self.activity.recoverKeys(monitored: self.monitor != nil) else { continue }
                self.keyboardCheck = nil
                if self.pacingID != nil { self.pacing.finish() }
                var message: [String: Any] = ["kind": "key", "edge": edge]
                self.activity.add(to: &message)
                self.send(message)
                return
            }
        }
    }

    private func suspend() {
        desktopReview = nil
        editorMarks.removeAll()
        keyboardCheck?.cancel()
        keyboardCheck = nil
        releaseWindow()
        cancelDesktopInput()
        desktop.stop()
        #if MEMMY_SIDE_DIVE_DEVELOPMENT
        developerRecording.retire(reason: "screen_unavailable")
        #endif
        activity = SideDiveInputBoundary()
        lastMotion = -1
        send(["kind": "locked"])
    }

    // Revalidate the exact running instance after the first installation
    // lookup. Returning an absent/ambiguous process never authorizes input.
    private func launchTime(_ app: NSRunningApplication) -> Double? {
        // Applications launched directly may have no LaunchServices date.
        var info = proc_bsdinfo()
        let length = Int32(MemoryLayout.size(ofValue: info))
        if proc_pidinfo(app.processIdentifier, PROC_PIDTBSDINFO, 0, &info, length) == length {
            return Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000
        }
        return app.launchDate?.timeIntervalSince1970
    }

    private func probe(_ id: Int, _ app: String) {
        var result: [String: Any] = ["id": id, "accessibility": AXIsProcessTrusted(),
                                     "capture": CGPreflightScreenCaptureAccess()]
        let matches = NSRunningApplication.runningApplications(withBundleIdentifier: app)
            .filter { !$0.isTerminated && $0.bundleIdentifier == app && $0.activationPolicy == .regular }
        if matches.count == 1, let current = matches.first, let url = current.executableURL,
           let launch = launchTime(current) {
            result["pid"] = Int(current.processIdentifier)
            result["executable"] = url.resolvingSymlinksInPath().path
            result["launch"] = launch
            result["name"] = current.localizedName
        }
        send(result)
    }

    // The launcher is a floating panel. Pin the first ordinary window below
    // it before a canvas reference read, without collecting titles or pixels.
    private func referenceWindow(_ id: Int, _ item: [String: Any]) {
        guard let pid = item["pid"] as? Int32, pid > 0, pid != getppid(),
              let front = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              front == pid || front == getppid(),
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              app.activationPolicy == .regular, let bundle = app.bundleIdentifier,
              let launch = launchTime(app),
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                  as? [[String: Any]],
              let index = list.firstIndex(where: { row in
                  guard row[kCGWindowLayer as String] as? Int == 0,
                        (row[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                        let bounds = row[kCGWindowBounds as String] as? NSDictionary,
                        let rect = CGRect(dictionaryRepresentation: bounds) else { return false }
                  return rect.width > 1 && rect.height > 1
              }), list[index][kCGWindowOwnerPID as String] as? Int32 == pid,
              var window = list[index][kCGWindowNumber as String] as? UInt32, window > 0 else {
            send(["id": id, "ok": false])
            return
        }
        if let value = list[index][kCGWindowBounds as String] as? NSDictionary,
           let rect = CGRect(dictionaryRepresentation: value),
           let below = list.dropFirst(index + 1).first(where: {
               $0[kCGWindowLayer as String] as? Int == 0 && ($0[kCGWindowAlpha as String] as? Double ?? 1) > 0
           }), let selected = SideDiveTitleControls.owner(pid, top: rect, underlying: below) {
            window = selected
        }
        send(["id": id, "ok": true, "pid": Int(pid), "app": bundle, "launch": launch, "window": Int(window)])
    }

    private func preheatApplications() {
        scanProgress = 0
        let update: @Sendable (Int) -> Void = { [weak self] count in
            Task { @MainActor [weak self] in
                if self?.scanProgress != nil { self?.scanProgress = count }
            }
        }
        warmup = Task(priority: .utility) { [weak self, applications] in
            let metrics = await applications.warm(progress: update)
            guard !Task.isCancelled else { return }
            self?.scanProgress = nil
            self?.send(["kind": "appDirectory", "phase": "warm", "metrics": metrics])
        }
        Task { [weak self] in
            var previous = 0
            while let count = self?.scanProgress {
                try? await Task.sleep(for: .seconds(10))
                guard let current = self?.scanProgress else { return }
                if current == count && current == previous {
                    self?.send(["kind": "appDirectory", "phase": "waiting", "metrics": ["entries": current]])
                }
                previous = current
            }
        }
    }

    private func resolveApplication(_ id: Int, _ item: [String: Any]) {
        guard let name = item["name"] as? String, !name.isEmpty, name.count <= 256,
              lookups[id] == nil, lookups.count < 12 else {
            send(["id": id, "status": "unavailable", "platform": "darwin"])
            return
        }
        lookups[id] = Task { [weak self, applications] in
            let result = await applications.resolve(name)
            self?.lookups[id] = nil
            guard !Task.isCancelled else { return }
            let data = result.json.map { Data($0.utf8) }
            var response = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                ?? ["status": "unavailable", "platform": "darwin"]
            response["id"] = id
            response["metrics"] = result.metrics
            self?.send(response)
        }
    }

    private func receive(_ data: Data) {
        guard !exiting else { return }
        input.append(data)
        // A 16,000-unit command can exceed 32 KiB after UTF-8 encoding.
        // Account for JSON escapes and metadata, per line, even if the pipe
        // coalesces several complete requests into the same read.
        let maxWireLine = 128 * 1024
        while let end = input.firstIndex(of: 10) {
            guard end - input.startIndex <= maxWireLine else { finishAndExit(2); return }
            let line = Data(input[..<end])
            input.removeSubrange(...end)
            guard let item = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
                  let id = item["id"] as? Int, let op = item["op"] as? String else { continue }
            switch op {
            case "permissions":
                var result = SideDiveControlPermissions.current()
                result["id"] = id
                send(result)
            case "probe": probe(id, item["app"] as? String ?? "")
            case "referenceWindow": referenceWindow(id, item)
            case "desktopEditor": desktopEditor(id, item)
            case "resolveApplication": resolveApplication(id, item)
            case "desktopTarget": desktopTarget(id, item)
            case "desktopInput": desktopInput(id, item)
            case "desktopCancel":
                if let raw = item["ref"] {
                    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                          let ref = Int(exactly: number.doubleValue), ref > 0 else {
                        send(["id": id, "ok": false, "reason": "invalid_action"])
                        continue
                    }
                    cancelDesktopInput(ref: ref)
                } else {
                    cancelDesktopInput()
                }
                send(["id": id, "ok": true])
            case "desktopFrame":
                let hostWindow: CGWindowID?
                if let raw = item["hostWindow"] {
                    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                          let idValue = CGWindowID(exactly: number.doubleValue), idValue != kCGNullWindowID else {
                        send(["id": id, "ok": false, "reason": "capture_host_missing"])
                        continue
                    }
                    hostWindow = idValue
                } else {
                    hostWindow = nil
                }
                let canvasWindows: [CGWindowID]?
                if let raw = item["canvasWindows"] {
                    guard let ids = raw as? [NSNumber], ids.count <= 12,
                          ids.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() &&
                              $0.doubleValue > 0 && CGWindowID(exactly: $0.doubleValue) != nil }),
                          Set(ids).count == ids.count else {
                        send(["id": id, "ok": false, "reason": "capture_host_missing"])
                        continue
                    }
                    canvasWindows = ids.map { $0.uint32Value }
                } else {
                    canvasWindows = nil
                }
                let displayID: UInt32?
                if let raw = item["displayID"] {
                    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                          let requested = UInt32(exactly: number.doubleValue), requested > 0 else {
                        send(["id": id, "ok": false])
                        continue
                    }
                    displayID = requested
                } else {
                    displayID = nil
                }
                let afterMs: Int64?
                if let raw = item["afterMs"] {
                    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                          let requested = Int64(exactly: number.doubleValue), requested >= 0 else {
                        send(["id": id, "ok": false])
                        continue
                    }
                    afterMs = requested
                } else {
                    afterMs = nil
                }
                let inspect: Bool
                if let raw = item["inspect"] {
                    guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
                        send(["id": id, "ok": false])
                        continue
                    }
                    inspect = number.boolValue
                } else {
                    inspect = false
                }
                let expectedTitle = item["expectedTitle"] as? String
                if item["expectedTitle"] != nil {
                    guard inspect, let expectedTitle, !expectedTitle.isEmpty, expectedTitle.utf16.count <= 160,
                          !expectedTitle.contains("\0") else {
                        send(["id": id, "ok": false, "reason": "invalid_action"])
                        continue
                    }
                }
                Task { [weak self, displayID, hostWindow, afterMs, inspect, expectedTitle] in
                    guard let self else { return }
                    let boundary = activity.revision
                    let result = await desktop.frame(displayID: displayID, hostWindow: hostWindow, canvasWindows: canvasWindows, afterMs: afterMs,
                                                     inspect: inspect, expectedTitle: expectedTitle) { [weak self] in
                        guard let self else { return false }
                        return self.activity.revision == boundary && !self.activity.held
                    }
                    var response = result.frame ?? [:]
                    response["id"] = id
                    response["ok"] = result.frame != nil
                    response["reason"] = result.reason
                    response["nativeCode"] = result.nativeCode
                    if let epoch = result.frame?["generation"] as? Int {
                        activity.add(to: &response)
                        if let bounds = desktop.launcherBounds(for: epoch) {
                            if boundary == activity.revision && !activity.held,
                               let revision = result.frame?["revision"] as? Int {
                                if let front = NSWorkspace.shared.frontmostApplication, !front.isTerminated,
                                   let launch = launchTime(front), launch.isFinite, launch > 0 {
                                    desktop.observeKeyboardApp(.init(pid: front.processIdentifier, launch: launch), revision: revision)
                                }
                                if let focus = desktopKeyboardFocus(in: bounds, otherScreens: desktop.otherScreens(for: revision)) {
                                    desktop.observeReceiver(focus.node, display: focus.display, revision: revision)
                                    response["keyboardFocus"] = focus.fields
                                } else if desktop.keyboardWindow(for: revision) == nil,
                                          let front = NSWorkspace.shared.frontmostApplication,
                                          let window = foregroundKeyboardWindow(front, in: bounds) {
                                    desktop.observeKeyboardWindow(window, revision: revision)
                                }
                            }
                            if boundary == activity.revision && !activity.held {
                                let hints = desktopControlHints(in: bounds)
                                if !hints.isEmpty && boundary == activity.revision && !activity.held {
                                    response["controlHints"] = hints
                                }
                            }
                            let items = Self.desktopLauncherItems(in: bounds)
                            if !items.isEmpty { response["launcherItems"] = items }
                        }
                    }
                    send(response)
                }
            case "desktopShortcuts":
                let boundary = activity.revision
                guard !activity.held, let epoch = item["generation"] as? Int, let revision = item["revision"] as? Int,
                      let requested = item["titles"] as? [String], !requested.isEmpty,
                      let bounds = desktop.keyboardBounds(epoch: epoch, revision: revision),
                      let seen = desktop.observedReceiver(epoch: epoch, revision: revision),
                      let before = desktopKeyboardFocus(in: bounds), CFEqual(before.node, seen) else {
                    send(["id": id, "ok": false])
                    continue
                }
                let hints = desktopShortcuts(for: seen, matching: requested)
                guard !hints.isEmpty, let after = desktopKeyboardFocus(in: bounds), CFEqual(after.node, seen),
                      boundary == activity.revision, !activity.held else {
                    send(["id": id, "ok": false])
                    continue
                }
                send(["id": id, "ok": true, "hints": hints])
            case "desktopRead":
                guard let epoch = item["generation"] as? Int, let revision = item["revision"] as? Int else {
                    send(["id": id, "ok": false])
                    continue
                }
                let detail = item["detail"] as? Bool == true
                Task { [weak self] in
                    guard let self else { return }
                    guard let lines = await desktop.readPicture(epoch: epoch, revision: revision, detail: detail) else {
                        send(["id": id, "ok": false])
                        return
                    }
                    send(["id": id, "ok": true, "lines": lines.map(\.fields)])
                }
            case "desktopRetain":
                let kept = (item["generation"] as? Int).map { desktop.retainCapture(epoch: $0) } ?? false
                send(["id": id, "ok": kept])
            case "desktopStop":
                desktopReview = nil
                editorMarks.removeAll()
                cancelDesktopInput()
                desktop.stop()
                send(["id": id, "ok": true])
            #if MEMMY_SIDE_DIVE_DEVELOPMENT
            case "developerRecordingStart", "developerRecordingStop":
                guard let raw = item["sessionID"] as? String, let session = UUID(uuidString: raw) else {
                    send(["id": id, "ok": false, "reason": "invalid_session"])
                    continue
                }
                let reply: @MainActor ([String: Any]) -> Void = { [weak self] result in
                    var response = result
                    response["id"] = id
                    self?.send(response)
                }
                if op == "developerRecordingStart" { developerRecording.start(session, reply: reply) }
                else { developerRecording.stop(session, reply: reply) }
            #endif
            case "inspect": inspect(id: id, item: item)
            case "cancelInspection":
                if let ref = item["ref"] as? Int, inspectionTask?.id == ref { cancelInspection() }
                send(["id": id, "ok": true])
            case "markSurfaces": markSurfaces(id, item)
            case "locate":
                guard let target = item["window"] as? UInt32, target > 0, let process = item["pid"] as? Int32,
                      let r = Self.bounds(of: target, for: process) else {
                    send(["id": id, "ok": false])
                    continue
                }
                // A resting annotation only needs geometry. It must not keep a capture session running.
                send(["id": id, "ok": true, "pid": Int(process), "window": Int(target),
                      "rect": [r.minX, r.minY, r.width, r.height], "time": ProcessInfo.processInfo.systemUptime])
            case "watch":
                guard let target = item["window"] as? UInt32, target > 0, let process = item["pid"] as? Int32, process > 0 else {
                    send(["id": id, "ok": false])
                    continue
                }
                watch(id: id, process: process, target: target)
            case "confirm": confirm(id: id, item: item)
            case "cancelConfirmation":
                if let ref = item["ref"] as? Int, pacingID == ref { pacing.finish() }
                send(["id": id, "ok": true])
            case "sample":
                let image = item["image"] as? Bool == true
                if let raw = item["freshAfter"] {
                    guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
                          n.doubleValue.isFinite, n.doubleValue >= 0,
                          n.doubleValue <= ProcessInfo.processInfo.systemUptime,
                          item["generation"] as? Int == generation,
                          item["window"] as? UInt32 == window, item["pid"] as? Int32 == pid else {
                        send(["id": id, "ok": false])
                        continue
                    }
                    freshSample(id: id, image: image, after: n.doubleValue)
                } else { sample(id: id, image: image) }
            case "clear": releaseWindow(); send(["id": id, "ok": true])
            case "active": active(); send(["id": id, "ok": true, "time": ProcessInfo.processInfo.systemUptime])
            default: send(["id": id, "ok": false])
            }
        }
        if input.count > maxWireLine { finishAndExit(2) }
    }

    private func confirm(id: Int, item: [String: Any]) {
        let captureTime = item["captureTime"] as? Int64
        let inputRevision = activity.revision
        guard let process = item["pid"] as? Int32, process == pid,
              let target = item["window"] as? UInt32, target == window,
              let current = item["generation"] as? Int, current == generation,
              let revision = item["revision"] as? Int, let frames,
              item["captureTime"] == nil || captureTime != nil,
              !activity.held, frames.accepts(captureTime: captureTime, revision: revision, afterInput: activity.inputAt),
              let rect = bounds(), rect == captureBounds,
              let x = item["x"] as? Double, let y = item["y"] as? Double,
              rect.contains(CGPoint(x: x, y: y)),
              let ms = item["ms"] as? Double, ms > 0, ms <= 10_000,
              let action = item["action"] as? String, (1...32).contains(action.unicodeScalars.count),
              action.rangeOfCharacter(from: .controlCharacters) == nil else {
            send(["id": id, "phase": "cancelled"])
            return
        }
        pacing.finish()
        pacingID = id
        if !pacing.present(at: CGPoint(x: x, y: y), ms: ms, action: action, complete: { [weak self, weak frames] phase in
            guard let self, self.pacingID == id else { return }
            self.pacingID = nil
            let valid = self.generation == current && self.pid == process && self.window == target &&
                self.frames === frames && self.bounds() == rect &&
                self.activity.revision == inputRevision && !self.activity.held &&
                frames?.accepts(captureTime: captureTime, revision: revision, afterInput: self.activity.inputAt) == true
            self.send(["id": id, "phase": valid ? phase : "cancelled"])
        }) {
            pacingID = nil
            send(["id": id, "phase": "cancelled"])
        }
    }

    private func cancelInspection() {
        if let pending = inspectionTask {
            inspectionTask = nil
            pending.task.cancel()
            send(["id": pending.id, "ok": false, "reason": "stale_context"])
        }
    }

    private func releaseWindow() {
        pacing.finish()
        inspectionSource = nil
        cancelInspection()
        generation &+= 1
        still = nil
        if let pending = refresh {
            refresh = nil
            pending.task.cancel()
            send(["id": pending.id, "ok": false])
        }
        newerPicture = false
        videoPulse?.cancel()
        videoPulse = nil
        let old = stream
        geometry?.invalidate()
        geometry = nil
        captureBounds = nil
        stream = nil
        frames?.invalidate()
        frames = nil
        window = 0
        pid = 0
        if let old { Task { try? await old.stopCapture() } }
    }

    private func invalidateWindow() {
        guard window != 0, pid != 0 else { return }
        var message: [String: Any] = ["kind": "frame", "invalidated": true, "pid": Int(pid),
            "window": Int(window), "generation": generation, "revision": (frames?.revision ?? 0) + 1,
            "capturedAt": ProcessInfo.processInfo.systemUptime]
        frames?.addCaptureTimes(to: &message)
        activity.add(to: &message)
        releaseWindow()
        send(message)
    }

    private func bounds() -> CGRect? { Self.bounds(of: window, for: pid) }

    // One front-to-back geometry snapshot for all completed marks. An
    // off-screen window can return. An absent window retires its marks.
    private func markSurfaces(_ id: Int, _ item: [String: Any]) {
        guard let owners = item["owners"] as? [[String: Any]], (1...12).contains(owners.count),
              let overlays = item["overlays"] as? [UInt32], overlays.count <= 64,
              CGPreflightScreenCaptureAccess(),
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { send(["id": id, "ok": false]); return }
        func rect(_ entry: [String: Any]) -> CGRect? {
            guard let raw = entry[kCGWindowBounds as String] as? NSDictionary else { return nil }
            return CGRect(dictionaryRepresentation: raw)
        }
        func visible(_ entry: [String: Any]) -> Bool {
            entry[kCGWindowIsOnscreen as String] as? Bool == true &&
                (entry[kCGWindowAlpha as String] as? Double ?? 1) > 0
        }
        func box(_ r: CGRect) -> [CGFloat] { [r.minX, r.minY, r.width, r.height] }
        let docks = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock")
            .filter { !$0.isTerminated }.map(\.processIdentifier))
        let screens = NSScreen.screens.compactMap { screen -> (bounds: CGRect, hz: Int)? in
            guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
            return (CGDisplayBounds(id.uint32Value), screen.maximumFramesPerSecond)
        }
        let displays = screens.map(\.bounds)
        var surfaces: [[String: Any]] = []
        for owner in owners {
            guard let pid = owner["pid"] as? Int32, pid > 0,
                  let window = owner["window"] as? UInt32, window > 0,
                  let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
                  let launch = launchTime(app) else { continue }
            // Only the on-screen list is ordered front to back. An all-window
            // list can put a background app in front of the visible owner.
            // Check a missing owner's existence separately, without ever
            // using its geometry as evidence that it is currently visible.
            guard let index = list.firstIndex(where: {
                $0[kCGWindowNumber as String] as? UInt32 == window &&
                $0[kCGWindowOwnerPID as String] as? Int32 == pid
            }), let r = rect(list[index]), !r.isEmpty else {
                if let existing = CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [[String: Any]],
                   let match = existing.first, match[kCGWindowOwnerPID as String] as? Int32 == pid,
                   match[kCGWindowNumber as String] as? UInt32 == window,
                   let r = rect(match), !r.isEmpty {
                    surfaces.append(["pid": Int(pid), "window": Int(window), "launch": launch,
                                     "rect": box(r), "visible": [[CGFloat]]()])
                }
                continue
            }
            var parts = visible(list[index]) ? [r] : []
            for above in list.prefix(index) {
                if parts.isEmpty { break }
                if !visible(above) { continue }
                // Exclude only our own transparent display layers, not the
                // launcher, canvases or unrelated windows of the same app.
                if above[kCGWindowOwnerPID as String] as? Int32 == getppid(),
                   let number = above[kCGWindowNumber as String] as? UInt32, overlays.contains(number) { continue }
                guard let cover = rect(above) else { parts = []; break }
                guard cover.intersects(r), SideDiveMarkRegion.covers(cover,
                    level: above[kCGWindowLayer as String] as? Int32,
                    pid: above[kCGWindowOwnerPID as String] as? Int32,
                    docks: docks, displays: displays) else { continue }
                parts = SideDiveMarkRegion.subtract(cover, from: parts)
            }
            var surface: [String: Any] = ["pid": Int(pid), "window": Int(window), "launch": launch,
                                          "rect": box(r), "visible": parts.map(box)]
            if !parts.isEmpty, let hz = SideDiveMarkRegion.maximumFPS(r, screens: screens) {
                surface["maximumFramesPerSecond"] = hz
            }
            surfaces.append(surface)
        }
        send(["id": id, "ok": true, "surfaces": surfaces])
    }

    private static func bounds(of window: CGWindowID, for pid: pid_t) -> CGRect? {
        guard window > 0, pid > 0,
              let windows = CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [[String: Any]],
              let w = windows.first, w[kCGWindowOwnerPID as String] as? Int32 == pid,
              w[kCGWindowNumber as String] as? UInt32 == window,
              w[kCGWindowIsOnscreen as String] as? Bool == true,
              let raw = w[kCGWindowBounds as String] as? NSDictionary,
              let box = CGRect(dictionaryRepresentation: raw), box.width > 1, box.height > 1 else { return nil }
        return box
    }

    // The window is in Quartz points. Use display metadata only, never a
    // display capture. A spanning window has no unique display clock.
    private static func displayHz(for rect: CGRect) -> Int? {
        let rates = NSScreen.screens.compactMap { screen -> Int? in
            guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
                  CGDisplayBounds(id.uint32Value).intersects(rect) else { return nil }
            return screen.maximumFramesPerSecond
        }
        return rates.count == 1 ? rates.first : nil
    }

    private func watch(id: Int, process: pid_t, target: CGWindowID) {
        if window == target && pid == process && stream != nil && frames?.failed == false {
            sample(id: id, image: false, deliveryFPS: video == nil ? nil : videoCadence.fps)
            return
        }
        releaseWindow()
        window = target
        pid = process
        guard let rect = bounds() else { invalidateWindow(); send(["id": id, "ok": false]); return }
        captureBounds = rect
        let current = generation
        let launch = inspectionLaunch(process)
        if video != nil { videoCadence = SideDiveVideoCadence(displayHz: Self.displayHz(for: rect)) }
        sample(id: id, image: false, deliveryFPS: video == nil ? nil : videoCadence.fps)
        guard current == generation else { return }
        // A stationary image can be dragged, resized or minimized without
        // publishing a new SCStream frame. Invalidate the old generation
        // immediately, including when the next display has a different scale.
        let timer = Timer(timeInterval: 0.08, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, current == self.generation else { return }
                guard self.bounds() == rect else { self.invalidateWindow(); return }
                if let pending = self.refresh, ProcessInfo.processInfo.systemUptime >= pending.deadline {
                    self.finishRefresh()
                }
            }
        }
        geometry = timer
        RunLoop.main.add(timer, forMode: .common)
        Task { [weak self] in
            guard let self else { return }
            do {
                let shareable = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                guard current == generation else { return }
                guard let match = shareable.windows.first(where: { $0.windowID == target && $0.owningApplication?.processID == process }),
                      bounds() == rect else { invalidateWindow(); return }
                let filter = SCContentFilter(desktopIndependentWindow: match)
                if let launch, inspectionLaunch(process) == launch {
                    let size = SideDiveInspectionSize.proposed(contentSize: filter.contentRect.size,
                                                              pointPixelScale: filter.pointPixelScale)?.size
                    inspectionSource = (filter, launch, size)
                }
                let config = SCStreamConfiguration()
                let logical = filter.contentRect.size
                if self.video != nil, abs(logical.width - rect.width) < 1, abs(logical.height - rect.height) < 1,
                   let live = SideDiveInspectionSize.regular(contentSize: logical, pointPixelScale: filter.pointPixelScale) {
                    config.width = Int(live.width)
                    config.height = Int(live.height)
                } else {
                    // Keep the existing non-video path and geometry fallback.
                    let factor = min(1.5, 1280 / max(rect.width, rect.height))
                    config.width = max(2, Int(rect.width * factor))
                    config.height = max(2, Int(rect.height * factor))
                }
                if self.video != nil {
                    self.videoCadence.configure(config)
                } else {
                    config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
                    config.queueDepth = 3
                }
                config.showsCursor = false
                config.ignoreShadowsSingleWindow = true
                config.capturesAudio = false
                SideDiveImage.configure(config)
                let sink = SideDiveFrames()
                sink.changed = { [weak self] revision, capturedAt in
                    guard let self, current == self.generation, let frames = self.frames else { return }
                    var message: [String: Any] = ["kind": "frame", "pid": Int(process), "window": Int(target),
                        "generation": current, "revision": revision, "capturedAt": capturedAt]
                    frames.addCaptureTimes(to: &message)
                    self.activity.add(to: &message)
                    self.send(message)
                }
                sink.onPicture = { [weak self] in
                    guard let self, self.generation == current else { return }
                    self.publishPicture()
                    if let pending = self.refresh, let frames = self.frames, frames.capturedAt > pending.after {
                        // Let the receive callback release its pixel lock first.
                        Task { [weak self] in
                            guard self?.refresh?.id == pending.id else { return }
                            self?.finishRefresh()
                        }
                    }
                }
                sink.stopped = { [weak self] in
                    guard let self, current == self.generation else { return }
                    self.invalidateWindow()
                }
                let source = SCStream(filter: filter, configuration: config, delegate: sink)
                try source.addStreamOutput(sink, type: .screen, sampleHandlerQueue: .main)
                stream = source
                frames = sink
                // Reuse only the exact single-window filter and format that
                // have already been authorized for this capture generation.
                still = {
                    try await SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config)
                }
                try await source.startCapture()
                if current != generation { try? await source.stopCapture() }
            } catch {
                if current == generation { invalidateWindow() }
            }
        }
    }

    // Advertise an inspection only for a picture with a strictly larger
    // native alternative. The request revalidates the filter and geometry.
    private func advertiseDetail(_ buffer: CVPixelBuffer, to info: inout [String: Any]) {
        guard let size = inspectionSource?.size, Int(size.width) > CVPixelBufferGetWidth(buffer),
              Int(size.height) > CVPixelBufferGetHeight(buffer) else { return }
        info["inspectionSize"] = [Int(size.width), Int(size.height)]
    }

    // Only pace the video pipe. Inspect, invalidation, input boundaries and
    // freshAfter continue to observe every accepted source presentation.
    private func publishPicture(arrived: Bool = true) {
        guard arrived || newerPicture else { return }
        newerPicture = false
        guard let video, let frames, !frames.failed, frames.revision > 0,
              !frames.inspectionIsLatest, let pixel = frames.buffer, let r = captureBounds else { return }
        if sendingVideo { newerPicture = true; return }
        let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        guard now.isFinite else { return }
        let delay = videoCadence.delay(now: now, arrived: arrived)
        if delay > 0 {
            newerPicture = true
            if videoPulse == nil {
                let current = generation
                let pulse = DispatchSource.makeTimerSource(queue: .main)
                pulse.setEventHandler { [weak self] in
                    MainActor.assumeIsolated {
                        guard let self, self.generation == current else { return }
                        self.publishPicture(arrived: false)
                    }
                }
                pulse.activate()
                videoPulse = pulse
            }
            videoPulse?.schedule(deadline: .now() + delay, repeating: .never, leeway: .nanoseconds(0))
            return
        }
        // An early real frame can win a race with its scheduled wake.
        // No pending sample means an idle window consumes no more pulses.
        videoPulse?.schedule(deadline: .distantFuture)
        guard CGPreflightScreenCaptureAccess(), bounds() == r else { invalidateWindow(); return }
        var info: [String: Any] = [
            "pid": Int(pid), "window": Int(window), "generation": generation,
            "revision": frames.revision, "capturedAt": frames.capturedAt,
            "rect": [r.minX, r.minY, r.width, r.height],
            "time": ProcessInfo.processInfo.systemUptime,
            "pictureSize": [CVPixelBufferGetWidth(pixel), CVPixelBufferGetHeight(pixel)]
        ]
        advertiseDetail(pixel, to: &info)
        frames.addCaptureTimes(to: &info)
        activity.add(to: &info)
        guard let label = info["captureTime"] as? Int64, !frames.inspectionIsLatest,
              let header = try? JSONSerialization.data(withJSONObject: info) else { return }
        let revision = frames.revision
        frames.recordDelivery()
        sendingVideo = true
        video.deliver(pixel, header: header) { [weak self, weak frames] connected, sent in
            guard let self else { return }
            if sent { frames?.sentPicture(label, revision: revision) }
            if !connected { self.video = nil }
            self.sendingVideo = false
            if self.newerPicture { self.publishPicture(arrived: false) }
        }
    }

    // An idle SCStream does not advance the presentation timestamp. A
    // visual request may need one genuinely newer picture without discarding
    // the stream, input boundaries, or the existing observation ledger.
    private func freshSample(id: Int, image: Bool, after: Double) {
        guard let sink = frames, !sink.failed, sink.revision > 0,
              let still, let rect = captureBounds, bounds() == rect, CGPreflightScreenCaptureAccess() else {
            sample(id: id, image: false)
            return
        }
        guard sink.capturedAt <= after else { sample(id: id, image: image); return }
        guard refresh == nil, !activity.held else { sample(id: id, image: false); return }
        let current = generation, input = activity.revision
        let task = Task { [weak self, weak sink] in
            guard let self, let sink else { return }
            @MainActor func permitted() -> Bool {
                guard !Task.isCancelled, self.generation == current, self.frames === sink,
                      let pending = self.refresh, pending.id == id else { return false }
                guard self.bounds() == rect, CGPreflightScreenCaptureAccess() else {
                    self.invalidateWindow()
                    return false
                }
                guard !sink.failed, !self.activity.held, self.activity.revision == input,
                      sink.capturedAt <= after, ProcessInfo.processInfo.systemUptime < pending.deadline else {
                    self.finishRefresh()
                    return false
                }
                return true
            }
            guard permitted() else { return }
            let result = try? await still()
            guard permitted() else { return }
            if let result { sink.acceptStill(result, after: after) }
            if self.refresh?.id == id { self.finishRefresh() }
        }
        // The caller only substitutes a stream picture within its 120 ms
        // freshness window. Let the regular native observation win on delay.
        refresh = (id, image, after, ProcessInfo.processInfo.systemUptime + 0.12, task)
    }

    private func finishRefresh() {
        guard let pending = refresh else { return }
        refresh = nil
        pending.task.cancel()
        let fresh = (frames?.capturedAt ?? -.infinity) > pending.after
        sample(id: pending.id, image: pending.image && fresh)
    }

    private func sample(id: Int, image: Bool, deliveryFPS: Int? = nil) {
        guard CGPreflightScreenCaptureAccess(), let r = bounds(), r == captureBounds else {
            invalidateWindow()
            send(["id": id, "ok": false])
            return
        }
        var reply: [String: Any] = ["id": id, "ok": true, "pid": Int(pid), "window": Int(window), "generation": generation,
            "rect": [r.minX, r.minY, r.width, r.height], "time": ProcessInfo.processInfo.systemUptime]
        if let deliveryFPS { reply["deliveryFPS"] = deliveryFPS }
        activity.add(to: &reply)
        if let frames, !frames.failed, let buffer = frames.buffer {
            // A static window can retain an older stream buffer indefinitely.
            // Report the delivered inspection for continuity, never its time on old pixels.
            if frames.addInspectionIfLatest(to: &reply) { send(reply); return }
            frames.recordDelivery()
            reply["capturedAt"] = frames.capturedAt
            frames.addCaptureTimes(to: &reply)
            reply["revision"] = frames.revision
            if image, let bytes = SideDiveImage.jpeg(buffer, using: ci) {
                advertiseDetail(buffer, to: &reply)
                reply["jpeg"] = bytes.base64EncodedString()
                reply["pictureSize"] = [CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer)]
                if let label = reply["captureTime"] as? Int64 { frames.sentPicture(label, revision: frames.revision) }
            }
        }
        send(reply)
    }
}


// Optional review commands are separate from app access and safety decisions.
// Showing this window and finishing the timer never synthesize input.
private struct ClickPausePill: View {
    let duration: Double
    let action: String
    let showsTab: Bool
    @State private var appeared = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 0) {
            ZStack {
                Circle().stroke(.white.opacity(0.32), lineWidth: 2.2)
                Circle().trim(from: 0, to: appeared ? 1 : 0)
                    .stroke(.white, style: StrokeStyle(lineWidth: 2.2, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .animation(.linear(duration: duration), value: appeared)
            }
            .frame(width: 18, height: 18)
            .frame(width: 32, height: 32)
            if showsTab {
                Text(verbatim: "Tab to \(action) now")
                    .font(.system(size: 14, weight: .semibold))
                    .tracking(-0.14)
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .padding(.trailing, 13)
            }
        }
        .fixedSize()
        .background(.black, in: Capsule())
        .shadow(color: .black.opacity(0.33), radius: 1.3, y: 1)
        .shadow(color: .black.opacity(0.13), radius: 4, y: 4)
        .opacity(appeared ? 1 : 0)
        .scaleEffect(reduceMotion || appeared ? 1 : 0.95, anchor: .topLeading)
        .padding(16)
        .onAppear { withAnimation(.easeOut(duration: 0.16)) { appeared = true } }
    }
}

@MainActor
private final class ClickPacing {
    private var panel: NSPanel?
    private var monitor: Task<Void, Never>?
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var consumedTab = false
    private var report: ((String) -> Void)?
    private var deadline: ContinuousClock.Instant?
    private static weak var active: ClickPacing?

    // The event tap is installed on the main run loop only while this hint
    // is present. No other keystroke is modified, copied or reported.
    private func listen() -> Bool {
        guard AXIsProcessTrusted(), Self.active == nil else { return false }
        let mask = CGEventMask(1 << CGEventType.keyDown.rawValue) | CGEventMask(1 << CGEventType.keyUp.rawValue)
        guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
            options: .defaultTap, eventsOfInterest: mask, callback: { _, kind, event, _ in
                let passthrough = Unmanaged.passUnretained(event)
                guard kind == .keyDown || kind == .keyUp,
                      event.getIntegerValueField(.eventSourceUnixProcessID) == 0,
                      event.getIntegerValueField(.keyboardEventKeycode) == 48 else { return passthrough }
                // Forwarded Tab events can have a zero PID. Both synthetic
                // input markers only disqualify a Tab from continuing review.
                let marker = UInt64(bitPattern: event.getIntegerValueField(.eventSourceUserData))
                guard marker != 0x0053_4B59_4449_5645, marker >> 32 != 0x534B_5942 else { return passthrough }
                let down = kind == .keyDown
                let repeated = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
                let modified = !event.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).isEmpty
                let taken = MainActor.assumeIsolated {
                    ClickPacing.active?.tab(down: down, repeated: repeated, modified: modified) == true
                }
                return taken ? nil : passthrough
            }, userInfo: nil) else { return false }
        guard let runLoopSource = CFMachPortCreateRunLoopSource(nil, port, 0) else {
            CFMachPortInvalidate(port)
            return false
        }
        source = runLoopSource
        tap = port
        Self.active = self
        CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        guard CGEvent.tapIsEnabled(tap: port) else { detach(); return false }
        return true
    }

    private func tab(down: Bool, repeated: Bool, modified: Bool) -> Bool {
        if consumedTab {
            if !down {
                consumedTab = false
                detach()
            }
            return true
        }
        guard !modified, !repeated, down, report != nil, let deadline, .now < deadline else { return false }
        consumedTab = true
        finish("continued")
        return true
    }

    private func detach() {
        if Self.active === self { Self.active = nil }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap { CFMachPortInvalidate(tap) }
        source = nil
        tap = nil
        consumedTab = false
    }

    func finish(_ phase: String = "cancelled") {
        let callback = report
        report = nil
        monitor?.cancel()
        monitor = nil
        deadline = nil
        panel?.orderOut(nil)
        panel?.close()
        panel = nil
        if phase != "continued" || !consumedTab { detach() }
        callback?(phase)
    }

    // Convert the approved window's Quartz point once. Screen edges and
    // negative origins must not move the review target, only its pill.
    func present(at point: CGPoint, ms: Double, action: String, complete: @escaping (String) -> Void) -> Bool {
        guard let top = NSScreen.screens.first?.frame.maxY else { return false }
        let p = CGPoint(x: point.x, y: top - point.y)
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(p) }) else { return false }
        finish()
        let showTab = listen()
        let view = NSHostingView(rootView: ClickPausePill(duration: ms / 1000, action: action, showsTab: showTab))
        let visible = screen.visibleFrame.insetBy(dx: 4, dy: 4)
        let size = view.fittingSize
        let w = size.width - 32, h = size.height - 32
        var x = p.x + 12, y = p.y - 13 - h
        if x + w > visible.maxX { x = p.x - 12 - w }
        if y < visible.minY { y = p.y + 13 }
        let frame = CGRect(x: max(visible.minX, min(x, visible.maxX - w)),
                           y: max(visible.minY, min(y, visible.maxY - h)),
                           width: w, height: h).insetBy(dx: -16, dy: -16)
        let pill = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                           backing: .buffered, defer: false)
        pill.level = .init(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + 5)
        pill.isReleasedWhenClosed = false
        pill.isOpaque = false
        pill.backgroundColor = .clear
        pill.hasShadow = false
        pill.ignoresMouseEvents = true
        pill.hidesOnDeactivate = false
        pill.canHide = false
        pill.animationBehavior = .none
        pill.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        pill.isExcludedFromWindowsMenu = true
        pill.setAccessibilityHidden(true)
        pill.contentView = view
        pill.setFrame(frame, display: false)
        panel = pill
        report = complete
        pill.orderFrontRegardless()
        let until = ContinuousClock.now.advanced(by: .milliseconds(ms))
        deadline = until
        monitor = Task { @MainActor [weak self] in
            do { try await Task.sleep(until: until, clock: .continuous) } catch { return }
            guard let self, self.deadline == until else { return }
            self.finish("elapsed")
        }
        return true
    }
}

// SCStream delivers samples on .main. A sparse comparison suppresses caret
// blinking and codec noise while still detecting a window or document change.
@MainActor
private final class SideDiveFrames: NSObject, @preconcurrency SCStreamOutput, SCStreamDelegate {
    var changed: ((Int, Double) -> Void)?
    var onPicture: (() -> Void)?
    var stopped: (() -> Void)?
    var buffer: CVPixelBuffer?
    var revision = 0
    var capturedAt = 0.0
    private var timestamp: SideDivePictures.Timestamp?
    private var lastInspection: (stamp: SideDivePictures.Timestamp, displayTime: Double?)?
    private var captureTime: Int64? { timestamp?.milliseconds }
    private var displayTime: Double?
    private var pictures = SideDivePictures()
    var failed = false
    private var anchor = [SIMD3<Int16>]()
    private var axes = [SIMD4<Int32>]()

    func recordDelivery() {
        pictures.record(captureTime: captureTime, capturedAt: capturedAt, revision: revision)
    }

    func sentPicture(_ label: Int64, revision: Int) {
        pictures.delivered(.stream, captureTime: label, revision: revision)
    }

    func sourceForInspection(_ label: Int64, revision: Int, afterInput: Double?) -> SideDivePictures.Source? {
        guard !failed, buffer != nil, revision > 0, revision <= self.revision else { return nil }
        return pictures.source(captureTime: label, revision: revision, afterInput: afterInput)
    }

    var activeSize: CGSize? {
        guard !failed, revision > 0, let buffer else { return nil }
        return CGSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
    }

    var inspectionIsLatest: Bool {
        guard let lastInspection else { return false }
        return lastInspection.stamp.milliseconds >= (captureTime ?? 0)
    }

    func addInspectionIfLatest(to reply: inout [String: Any]) -> Bool {
        guard inspectionIsLatest, let lastInspection else { return false }
        reply["inspection"] = true
        reply["revision"] = revision
        reply["capturedAt"] = lastInspection.stamp.presentation.seconds
        reply["captureTime"] = lastInspection.stamp.milliseconds
        if let display = lastInspection.displayTime { reply["displayTime"] = display }
        if let retired = pictures.retiredCaptureTime { reply["retiredCaptureTime"] = retired }
        return true
    }

    // Keep only the receipt. A differently sized inspection must not replace
    // the stream's comparison grid or be passed to its ordinary video encoder.
    func recordInspection(_ stamp: SideDivePictures.Timestamp, displayTime: Double?) -> Bool {
        guard !failed, revision > 0, let previous = timestamp,
              stamp.presentation.epoch == previous.presentation.epoch,
              stamp.presentation > previous.presentation, stamp.milliseconds > previous.milliseconds,
              stamp.milliseconds > pictures.latestPixelTime,
              stamp.milliseconds > (pictures.retiredCaptureTime ?? 0) else { return false }
        if let lastInspection {
            guard stamp.presentation > lastInspection.stamp.presentation,
                  stamp.milliseconds > lastInspection.stamp.milliseconds else { return false }
        }
        lastInspection = (stamp, displayTime)
        pictures.record(captureTime: stamp.milliseconds, capturedAt: stamp.presentation.seconds, revision: revision)
        pictures.delivered(.inspection, captureTime: stamp.milliseconds, revision: revision)
        return true
    }

    func addCaptureTimes(to message: inout [String: Any]) {
        if let captureTime { message["captureTime"] = captureTime }
        if let displayTime { message["displayTime"] = displayTime }
        if let retired = pictures.retiredCaptureTime { message["retiredCaptureTime"] = retired }
    }

    func accepts(captureTime: Int64?, revision: Int, afterInput: Double? = nil) -> Bool {
        !failed && buffer != nil && capturedAt > (afterInput ?? -.infinity) &&
            pictures.accepts(captureTime: captureTime, revision: revision, currentRevision: self.revision,
                             afterInput: afterInput)
    }

    // The stream may still retain its output until stopCapture completes.
    func invalidate() {
        failed = true
        buffer = nil
        anchor.removeAll()
        axes.removeAll()
        pictures = SideDivePictures()
        timestamp = nil
        lastInspection = nil
        displayTime = nil
        changed = nil
        onPicture = nil
        stopped = nil
    }

    private func didStop() {
        guard !failed else { return }
        failed = true
        stopped?()
        invalidate()
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: any Error) {
        Task { @MainActor in didStop() }
    }
    private func absMax(_ difference: SIMD3<Int16>) -> Int16 {
        max(abs(difference.x), abs(difference.y), abs(difference.z))
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        receive(sample, type: type)
    }

    func acceptStill(_ sample: CMSampleBuffer, after: Double) {
        guard !failed, sample.isValid, let current = buffer, let next = sample.imageBuffer,
              capturedAt <= after, sample.presentationTimeStamp.seconds > after,
              CVPixelBufferGetWidth(current) == CVPixelBufferGetWidth(next),
              CVPixelBufferGetHeight(current) == CVPixelBufferGetHeight(next) else { return }
        receive(sample, type: .screen, still: true)
    }

    private func receive(_ sample: CMSampleBuffer, type: SCStreamOutputType, still: Bool = false) {
        guard !failed, type == .screen, sample.isValid else { return }
        let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first
        // A screenshot is not a stream callback and may lack stream status.
        // An explicit idle, suspended, stopped or blank sample is never valid.
        if !still || info?[.status] != nil {
            guard let raw = info?[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
            if status == .stopped && !still { didStop(); return }
            guard status == .complete else { return }
        }
        guard let pixel = sample.imageBuffer, CVPixelBufferGetPixelFormatType(pixel) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(pixel, .readOnly) == kCVReturnSuccess else { return }
        defer { CVPixelBufferUnlockBaseAddress(pixel, .readOnly) }
        guard let start = CVPixelBufferGetBaseAddress(pixel) else { return }
        let stamp = sample.presentationTimeStamp
        guard stamp.isNumeric else { return }
        if let timestamp {
            guard stamp.epoch == timestamp.presentation.epoch, stamp >= timestamp.presentation else { return }
        }
        if let lastInspection, stamp <= lastInspection.stamp.presentation { return }
        if timestamp?.presentation != stamp {
            let host = CMClockGetTime(CMClockGetHostTimeClock())
            let wall = clock_gettime_nsec_np(CLOCK_REALTIME)
            guard let bound = SideDivePictures.Timestamp(presentation: stamp, host: host, unixNanoseconds: wall)
            else { return }
            if still, let previous = timestamp, bound.milliseconds <= previous.milliseconds { return }
            if let lastInspection, bound.milliseconds <= lastInspection.stamp.milliseconds { return }
            timestamp = bound
        }
        displayTime = (info?[.displayTime] as? UInt64).flatMap {
            let seconds = CMClockMakeHostTimeFromSystemUnits($0).seconds
            return seconds.isFinite ? seconds : nil
        }
        capturedAt = stamp.seconds
        buffer = pixel
        let stride = CVPixelBufferGetBytesPerRow(pixel)
        let w = CVPixelBufferGetWidth(pixel), h = CVPixelBufferGetHeight(pixel)
        // Compare against the last *published* frame so gradual changes add
        // up. A caret may blink in one column. A small moving button should
        // invalidate a proposal even on a large display.
        let cols = 144, rows = 96
        var grid = [SIMD3<Int16>]()
        grid.reserveCapacity(cols * rows)
        // A tall text caret next to an attachment can straddle several
        // staggered cells. Use the original two-cell separation in actual
        // pixels, both for sampled colors and for the column projections.
        let horizontalSpan = max(2, 2 * w / cols)
        var changedCells = 0, minX = w, maxX = -1, peak = 0
        // Low-pass before subsampling. A one-pixel animated outline may
        // coincide with a whole row of sample centers, making an unchanged
        // selection appear to move every frame. Average at most 7x7 pixels
        // around each center. Small windows retain single-pixel resolution.
        let radius = min(3, min(w / (cols * 2), h / (rows * 2)))
        let count = Int16((2 * radius + 1) * (2 * radius + 1))
        // Stagger the centers over a fixed sequence of sub-cell phases
        // to keep horizontal and vertical rules from aliasing in unison.
        let phases = 17
        for y in 0..<rows {
            let dx = 2 * ((y * 7) % phases) + 1
            for x in 0..<cols {
                let dy = 2 * ((x * 5) % phases) + 1
                let row = max(radius, min(h - radius - 1, (2 * phases * y + dy) * h / (2 * phases * rows)))
                let col = max(radius, min(w - radius - 1, (2 * phases * x + dx) * w / (2 * phases * cols)))
                var sum = SIMD4<Int16>.zero
                for dy in -radius...radius {
                    let line = start.advanced(by: (row + dy) * stride).assumingMemoryBound(to: SIMD4<UInt8>.self)
                    for dx in -radius...radius {
                        sum &+= SIMD4<Int16>(truncatingIfNeeded: line[col + dx])
                    }
                }
                // A change of status or selection can preserve brightness.
                // Compare all three colour channels, ignoring alpha.
                let value = SIMD3(sum.x / count, sum.y / count, sum.z / count)
                let delta = anchor.isEmpty ? 0 : Int(absMax(value &- anchor[grid.count]))
                peak = max(peak, delta)
                if delta > 28 {
                    changedCells += 1
                    minX = min(minX, col)
                    maxX = max(maxX, col)
                }
                grid.append(value)
            }
        }
        // A thin feature can disappear in a cell average. Corroborate
        // weaker changes using row and column sums. Marching dashes
        // redistribute pixels along a line; moving the line shifts its sum.
        if !anchor.isEmpty && peak <= 28 / (2 * radius + 1) {
            onPicture?()
            return
        }
        var profile = [SIMD4<Int32>](repeating: .zero, count: w + h)
        for y in 0..<h {
            let line = start.advanced(by: y * stride).assumingMemoryBound(to: SIMD4<UInt8>.self)
            var row = SIMD4<Int32>.zero
            for x in 0..<w {
                let p = SIMD4<Int32>(truncatingIfNeeded: line[x])
                profile[x] &+= p
                row &+= p
            }
            profile[w + y] = row
        }
        func shifted(_ range: Range<Int>, spacing: Int) -> Bool {
            // Support equivalent to 12 five-pixel spans changing by 28.
            // Ignore alpha, a constant tint across the frame and narrow carets.
            let limit: Int32 = 28 * 12 * 5
            var low = SIMD4<Int32>(repeating: .max), high = SIMD4<Int32>(repeating: .min)
            var first = range.upperBound, last = -1
            for i in range {
                let delta = profile[i] &- axes[i]
                low = pointwiseMin(low, delta)
                high = pointwiseMax(high, delta)
                if max(abs(delta.x), abs(delta.y), abs(delta.z)) > limit {
                    first = min(first, i)
                    last = i
                }
            }
            let span = high &- low
            return last - first >= spacing && max(span.x, span.y, span.z) > limit
        }
        if anchor.isEmpty || axes.count != profile.count || (changedCells >= 12 && maxX - minX >= horizontalSpan) ||
            shifted(0..<w, spacing: horizontalSpan) || shifted(w..<(w + h), spacing: 0) {
            anchor = grid
            axes = profile
            revision &+= 1
            changed?(revision, capturedAt)
        }
        onPicture?()
    }
}

// The two layouts use one physical target. Neither layout changes the
// coordinate system or entitlement of the original window observation.
private enum SideDiveInspectionSize {
    struct Layout {
        let physical: CGSize
        let nominal: CGSize
        let blocks: Int
        let size: CGSize
    }

    private static func pixels(_ contentSize: CGSize, _ pointPixelScale: Float) -> CGSize? {
        let density = CGFloat(pointPixelScale)
        guard contentSize.width.isFinite, contentSize.height.isFinite,
              contentSize.width > 0, contentSize.height > 0, density.isFinite, density > 0
        else { return nil }

        // 0x100768744–784. Round once at the source pixel boundary.
        let width = (contentSize.width * density).rounded(.toNearestOrAwayFromZero)
        let height = (contentSize.height * density).rounded(.toNearestOrAwayFromZero)
        guard width.isFinite, height.isFinite, width >= 2, height >= 2 else { return nil }
        return CGSize(width: width, height: height)
    }

    private static func even(_ size: CGSize, upTo bounds: CGSize) -> CGSize {
        func axis(_ value: CGFloat, _ limit: CGFloat) -> CGFloat {
            2 * min((value * 0.5).rounded(.toNearestOrAwayFromZero), (limit * 0.5).rounded(.down))
        }
        return CGSize(width: axis(size.width, bounds.width), height: axis(size.height, bounds.height))
    }

    private static func count(_ size: CGSize, limit: Int) -> Int {
        func blocks(_ length: CGFloat) -> Int {
            Int(min(CGFloat(limit), (length / 32).rounded(.up)))
        }
        return min(limit, blocks(size.width) * blocks(size.height))
    }

    private static func fit(_ physical: CGSize, budget: Int) -> CGSize? {
        guard budget > 0 else { return nil }
        let width = physical.width, height = physical.height
        // 0x1000ae9b8–0x1000aea64. Test the exact integer rectangle budget.
        // Preserve operation order. Round each axis after selecting one scale.
        var factor: CGFloat = 0
        for columns in 1...min(255, budget) {
            let rows = min(255, budget / columns)
            factor = max(factor, min(CGFloat(32 * columns) / width,
                                     CGFloat(32 * rows) / height))
        }
        let size = even(CGSize(width: width * factor, height: height * factor), upTo: physical)
        guard size.width >= 2, size.height >= 2 else { return nil }
        return size
    }

    // 0x1003d663c, 0x10076817c and 0x1000b51d4. Use the default desktop
    // layout (edge:1024, even dimensions), with no extra display strip.
    static func regular(contentSize: CGSize, pointPixelScale: Float) -> CGSize? {
        guard let physical = pixels(contentSize, pointPixelScale) else { return nil }
        let ratio = min(1, 1024 / max(physical.width, physical.height))
        func edge(_ value: CGFloat) -> CGFloat {
            max(2, 2 * (value * ratio * 0.5).rounded(.down))
        }
        let base = CGSize(width: edge(physical.width), height: edge(physical.height))
        // 0x1000aeb3c–0x1000aed78. Exceeding the budget contracts the frame.
        // Below the nominal size, only adopt a fit that preserves both axes.
        let maximum = 768
        if count(base, limit: maximum + 1) > maximum { return fit(physical, budget: maximum) }
        let target = CGSize(width: 0.41 * contentSize.width, height: 0.41 * contentSize.height)
        guard base.width < target.width || base.height < target.height else { return base }
        let budget = count(even(target, upTo: physical), limit: maximum)
        guard let larger = fit(physical, budget: budget),
              larger.width >= base.width, larger.height >= base.height else { return base }
        return larger
    }

    static func proposed(contentSize: CGSize, pointPixelScale: Float) -> Layout? {
        guard let physical = pixels(contentSize, pointPixelScale) else { return nil }
        // 0x1000aee78–0x1000aefc0. The 0.78 here is a geometric
        // coefficient of the point dimensions, unrelated to JPEG.
        let nominal = even(CGSize(width: contentSize.width * 0.78, height: contentSize.height * 0.78), upTo: physical)
        let budget = count(nominal, limit: 2048)
        guard let size = fit(physical, budget: budget) else { return nil }
        return Layout(physical: physical, nominal: nominal, blocks: budget, size: size)
    }
}

// Explicit inspection is a single new sample of the existing filter. Its source
// is an already published frame, not a PID/window selector or a crop rectangle.
private struct SideDiveInspection {
    let id: Int
    let pid: pid_t
    let window: CGWindowID
    let generation: Int
    let revision: Int
    let captureTime: Int64
    let inputRevision: Int

    init?(_ item: [String: Any]) {
        func value<T: FixedWidthInteger>(_ key: String, minimum: Int = 1) -> T? {
            guard let number = item[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                  number.doubleValue >= Double(minimum), number.doubleValue <= 9_007_199_254_740_991
            else { return nil }
            return T(exactly: number.doubleValue)
        }
        guard item.count == 8, item["op"] as? String == "inspect",
              let id: Int = value("id"), let pid: pid_t = value("pid"), let window: CGWindowID = value("window"),
              let generation: Int = value("generation"), let revision: Int = value("revision"),
              let captureTime: Int64 = value("captureTime"),
              let inputRevision: Int = value("inputRevision", minimum: 0) else { return nil }
        self.id = id
        self.pid = pid
        self.window = window
        self.generation = generation
        self.revision = revision
        self.captureTime = captureTime
        self.inputRevision = inputRevision
    }

    static func configuration(_ size: CGSize) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = Int(size.width)
        config.height = Int(size.height)
        SideDiveImage.configure(config)
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        config.capturesAudio = false
        // Neither sourceRect nor destinationRect is set. Use the full single
        // window, with the same aspect ratio and no invented source pixels.
        config.scalesToFit = false
        config.preservesAspectRatio = true
        return config
    }

    struct Result {
        let stamp: SideDivePictures.Timestamp
        let displayTime: Double?
        let jpeg: Data
    }

    static func encode(_ sample: CMSampleBuffer, size: CGSize, after: CMTime, ci: CIContext) -> Result? {
        guard sample.isValid, let pixel = sample.imageBuffer,
              CVPixelBufferGetPixelFormatType(pixel) == kCVPixelFormatType_32BGRA,
              CVPixelBufferGetWidth(pixel) == Int(size.width), CVPixelBufferGetHeight(pixel) == Int(size.height)
        else { return nil }
        let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first
        if let status = info?[.status] {
            guard let raw = status as? Int, SCFrameStatus(rawValue: raw) == .complete else { return nil }
        }
        let pts = sample.presentationTimeStamp
        guard pts.isNumeric, after.isNumeric, pts.epoch == after.epoch, pts > after else { return nil }
        let host = CMClockGetTime(CMClockGetHostTimeClock())
        let wall = clock_gettime_nsec_np(CLOCK_REALTIME)
        guard let stamp = SideDivePictures.Timestamp(presentation: pts, host: host, unixNanoseconds: wall),
              let bytes = SideDiveImage.jpeg(pixel, using: ci) else { return nil }
        let displayTime = (info?[.displayTime] as? UInt64).flatMap { units -> Double? in
            let seconds = CMClockMakeHostTimeFromSystemUnits(units).seconds
            return seconds.isFinite ? seconds : nil
        }
        return Result(stamp: stamp, displayTime: displayTime, jpeg: bytes)
    }
}

private extension SideDiveWatch {
    static func desktopModifiers(_ names: [String]) throws -> [ParsedKeyPress.Modifier] {
        guard !names.isEmpty else { return [] }
        guard let key = try? KeyPressParser.parse((names + ["space"]).joined(separator: "+")),
              key.modifiers.count == names.count,
              Set(key.modifiers.map { $0.keyCode }).count == key.modifiers.count else {
            throw SideDiveDesktopRefusal("invalid_modifiers")
        }
        return key.modifiers
    }

    static func desktopMouse(_ type: CGEventType, _ point: CGPoint, _ button: SideDiveDesktopCommand.Button,
                             source: CGEventSource, flags: CGEventFlags, click: Int = 0, number: Int64 = 0) throws -> CGEvent {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button.quartz)
        else { throw SideDiveDesktopRefusal("event_unavailable") }
        event.flags = flags
        event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.quartz.rawValue))
        event.setIntegerValueField(.mouseEventClickState, value: Int64(click))
        if number != 0 { event.setIntegerValueField(.mouseEventNumber, value: number) }
        return event
    }

    static func desktopKey(_ key: CGKeyCode, down: Bool, source: CGEventSource,
                           flags: CGEventFlags, modifier: Bool = false) throws -> CGEvent {
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down)
        else { throw SideDiveDesktopRefusal("event_unavailable") }
        if modifier { event.type = .flagsChanged }
        event.flags = flags
        return event
    }

    func positionDesktopPointer(_ point: CGPoint, command: SideDiveDesktopCommand, target: SideDiveDesktopTarget,
                                source: CGEventSource, delivery: SideDiveDesktopDelivery, flags: CGEventFlags) async throws {
        // The same motion curve as the window renderer, sampled on the
        // event clock. Never animate past a physical takeover or a cancel.
        if let origin = CGEvent(source: nil)?.location, command.pointerRate > 0 {
            let distance = hypot(origin.x - point.x, origin.y - point.y)
            let duration = (600 * log1p(distance / 100) / log(7.0)) / command.pointerRate
            let start = CACurrentMediaTime()
            while duration > 0 {
                try await Task.sleep(for: .milliseconds(8))
                try Task.checkCancellation()
                guard command.inputRevision == activity.revision, !activity.held else {
                    throw SideDiveDesktopRefusal("user_input_changed")
                }
                let t = (CACurrentMediaTime() - start) / duration
                if t >= 1 { break }
                let p = (1 - (1 + 7*t) * exp(-7*t)) / (1 - 8 * exp(-7.0))
                let at = CGPoint(x: origin.x + (point.x - origin.x) * p, y: origin.y + (point.y - origin.y) * p)
                delivery.post(try Self.desktopMouse(.mouseMoved, at, .left, source: source, flags: flags))
            }
        }
        _ = try desktopInputBounds(command, beginning: false)
        delivery.post(try Self.desktopMouse(.mouseMoved, point, .left, source: source, flags: flags))
        try await Task.sleep(for: .milliseconds(16))
        _ = try desktopInputBounds(command, beginning: false)
        guard let actual = CGEvent(source: nil)?.location, hypot(actual.x - point.x, actual.y - point.y) <= 2 else {
            throw SideDiveDesktopRefusal("pointer_not_at_target")
        }
        if command.action == .move { delivery.markSent() }
        else { try requireDesktopTarget(command, target) }
    }

    func deliverDesktop(_ command: SideDiveDesktopCommand, _ target: SideDiveDesktopTarget,
                        source: CGEventSource, delivery: SideDiveDesktopDelivery) async throws {
        try requireDesktopTarget(command, target)
        let modifiers = try Self.desktopModifiers(command.modifiers)
        let flags = modifiers.reduce(into: CGEventFlags()) { $0.formUnion($1.flag) }
        let number = Int64(CMClockGetTime(CMClockGetHostTimeClock()).seconds * 1000) & 0x7fff_ffff
        switch command.action {
        case .openApp:
            try await bringApplicationForward(command, target, delivery)
        case .move:
            guard let point = command.point else { throw SideDiveDesktopRefusal("invalid_action") }
            try await positionDesktopPointer(point, command: command, target: target, source: source,
                                             delivery: delivery, flags: flags)
        case .click:
            guard let point = command.point else { throw SideDiveDesktopRefusal("invalid_action") }
            let button = command.button
            try await positionDesktopPointer(point, command: command, target: target, source: source,
                                             delivery: delivery, flags: flags)
            let before = button == .left && command.count == 1 && command.modifiers.isEmpty
                ? Self.toggleValue(target.responder) : nil
            for index in 1...command.count {
                try requireDesktopTarget(command, target)
                let down = try Self.desktopMouse(button.events.down, point, button, source: source, flags: flags, click: index, number: number)
                let up = try Self.desktopMouse(button.events.up, point, button, source: source, flags: flags, click: index, number: number)
                delivery.releases = [up]
                delivery.post(down)
                try await Task.sleep(for: .milliseconds(24))
                delivery.release()
                if index < command.count { try await Task.sleep(for: .milliseconds(45)) }
            }
            if let before, let after = await stableToggleValue(command, target) {
                delivery.toggle = (before, after)
            }
        case .scroll:
            guard let point = command.point,
                  let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                      wheel1: command.dy, wheel2: command.dx, wheel3: 0)
            else { throw SideDiveDesktopRefusal("event_unavailable") }
            event.location = point
            event.flags = flags
            try await positionDesktopPointer(point, command: command, target: target, source: source,
                                             delivery: delivery, flags: flags)
            let bar = Self.scrollPosition(command, target)
            try requireDesktopTarget(command, target)
            delivery.post(event)
            if let bar, let after = await stableScrollPosition(command, target, bar.element, bar.area) {
                delivery.scrollPosition = (command.dy == 0 ? "x" : "y", bar.value, after, bar.area)
            }
        case .drag:
            guard let start = command.point, let end = command.destination, start != end else {
                throw SideDiveDesktopRefusal("invalid_action")
            }
            try await positionDesktopPointer(start, command: command, target: target, source: source,
                                             delivery: delivery, flags: flags)
            let button = command.button
            let down = try Self.desktopMouse(button.events.down, start, button, source: source, flags: flags, click: 1, number: number)
            let up = try Self.desktopMouse(button.events.up, start, button, source: source, flags: flags, click: 1, number: number)
            let path = SideDiveDesktopDrag(from: start, to: end, spacing: command.dragSpacing)
            delivery.releases = [up]
            delivery.post(down)
            var deadline = ContinuousClock.now
            for sample in 1...path.samples {
                deadline = SideDiveDesktopDrag.next(deadline, now: .now)
                try await Task.sleep(until: deadline, clock: .continuous)
                let bounds = try desktopInputBounds(command, beginning: false)
                let probes = path.points(for: sample)
                // A drag may cross other windows or end in another app.
                // Bind the destination to its own observed receiver.
                guard bounds.contains(path.point(at: probes.upperBound)),
                      let dropOwner = target.dropOwner, desktopDropOwner(end) == dropOwner else {
                    throw SideDiveDesktopRefusal("drag_destination_changed")
                }
                try Task.checkCancellation()
                guard command.inputRevision == activity.revision, !activity.held else {
                    throw SideDiveDesktopRefusal("user_input_changed")
                }
                let point = path.point(at: probes.upperBound)
                let event = try Self.desktopMouse(button.events.drag, point, button, source: source, flags: flags,
                                                  click: 1, number: number)
                up.location = point
                delivery.post(event)
            }
            delivery.release()
        case .hotkey:
            // Use the same named macOS action and the user's actual binding
            // as the other SideDive input path. Never guess a default chord.
            guard let name = command.key, let shortcut = try? SideDiveGesture.SystemShortcut.current(name) else {
                throw SideDiveDesktopRefusal("shortcut_unavailable")
            }
            guard let edges = try? shortcut.events(source: source) else {
                throw SideDiveDesktopRefusal("event_unavailable")
            }
            delivery.releases = edges.up
            for event in edges.down { delivery.post(event) }
            delivery.release()
        case .key:
            guard let keyName = command.key, let parsed = try? KeyPressParser.parse(keyName) else {
                throw SideDiveDesktopRefusal("invalid_key")
            }
            let keys = modifiers + parsed.modifiers
            guard keys.count <= 4, Set(keys.map { $0.keyCode }).count == keys.count else {
                throw SideDiveDesktopRefusal("invalid_modifiers")
            }
            var flags = CGEventFlags()
            var press = [CGEvent](), release = [CGEvent]()
            for item in keys {
                flags.formUnion(item.flag)
                press.append(try Self.desktopKey(item.keyCode, down: true, source: source, flags: flags, modifier: true))
            }
            press.append(try Self.desktopKey(parsed.keyCode, down: true, source: source, flags: flags))
            release.append(try Self.desktopKey(parsed.keyCode, down: false, source: source, flags: flags))
            for item in keys.reversed() {
                flags.subtract(item.flag)
                release.append(try Self.desktopKey(item.keyCode, down: false, source: source, flags: flags, modifier: true))
            }
            delivery.releases = release
            for event in press { delivery.post(event) }
            delivery.release()
        case .type:
            guard let text = command.text else { throw SideDiveDesktopRefusal("invalid_action") }
            // Only compare the focused field locally. Never return its
            // contents, the selection or other text to the caller.
            let before = Self.focusedText(target.responder)
            let units = Array(text.utf16)
            var start = 0
            // A missing insertion capability leaves the entire string,
            // including line feeds, on the ordinary Unicode path. Once an
            // AX write was attempted, never replay it as keyboard input.
            var writable = DarwinBoolean(false)
            if !command.documentBreak, text.rangeOfCharacter(from: .newlines) != nil,
               let node = target.responder,
               Self.desktopAttribute(node, kAXFocusedAttribute) as? Bool == true,
               AXUIElementIsAttributeSettable(node, kAXSelectedTextAttribute as CFString, &writable) == .success,
               writable.boolValue {
                try requireDesktopTarget(command, target)
                let error = AXUIElementSetAttributeValue(node, kAXSelectedTextAttribute as CFString, text as CFString)
                delivery.markSent()
                guard error == .success else { throw SideDiveDesktopRefusal("multiline_unavailable") }
                start = units.count
            }
            while start < units.count {
                await desktop.refreshInputStreamIfIdle(command)
                try requireDesktopTarget(command, target)
                if command.documentBreak && units[start] == 10 {
                    // Build both releases before posting the first event.
                    // The ordinary key branch uses this same modifier stream.
                    let shift = try Self.desktopKey(56, down: true, source: source, flags: .maskShift, modifier: true)
                    let down = try Self.desktopKey(36, down: true, source: source, flags: .maskShift)
                    let up = try Self.desktopKey(36, down: false, source: source, flags: .maskShift)
                    let release = try Self.desktopKey(56, down: false, source: source, flags: [], modifier: true)
                    try requireDesktopTarget(command, target)
                    delivery.releases = [up, release]
                    delivery.post(shift)
                    delivery.post(down)
                    delivery.release()
                    start += 1
                    if start % 200 == 0 { delivery.progress?(start) }
                    try await Task.sleep(for: .milliseconds(35))
                    continue
                }
                var end = min(start + 20, units.count)
                if command.documentBreak, let stop = units[start..<end].firstIndex(of: 10) { end = stop }
                if end < units.count, (0xD800...0xDBFF).contains(units[end - 1]) { end -= 1 }
                let down = try Self.desktopKey(0, down: true, source: source, flags: [])
                let up = try Self.desktopKey(0, down: false, source: source, flags: [])
                units.withUnsafeBufferPointer {
                    let first = $0.baseAddress!.advanced(by: start)
                    down.keyboardSetUnicodeString(stringLength: end - start, unicodeString: first)
                    up.keyboardSetUnicodeString(stringLength: end - start, unicodeString: first)
                }
                delivery.releases = [up]
                delivery.post(down)
                delivery.release()
                if end / 200 > start / 200 { delivery.progress?(end) }
                start = end
                if start < units.count { try await Task.sleep(for: .milliseconds(20)) }
            }
            delivery.textEffect = "unknown"
            if let before {
                for pause in [35, 75, 140] {
                    try await Task.sleep(for: .milliseconds(pause))
                    guard command.inputRevision == activity.revision,
                          let after = Self.focusedText(target.responder) else { break }
                    if before != after {
                        delivery.textEffect = after.contains(text) ? "matched" : "changed"
                        break
                    }
                    delivery.textEffect = "unchanged"
                }
            }
        }
    }

    static func isTextControl(_ node: AXUIElement) -> Bool {
        guard let role = desktopAttribute(node, kAXRoleAttribute) as? String else { return false }
        return ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role)
            || (desktopAttribute(node, "AXEditable") as? Bool) == true
    }

    // A read-only observation, never a capability to send input. The
    // eventual dispatch resolves its own receiver again. Do not sample
    // the title, value, placeholder, selection or any text in the field.
    func desktopKeyboardFocus(in display: CGRect, otherScreens: [CGRect] = [])
        -> (node: AXUIElement, fields: [String: Any], display: CGRect)? {
        guard AXIsProcessTrusted(), !IsSecureEventInputEnabled(),
              let front = NSWorkspace.shared.frontmostApplication,
              (try? desktopIdentity(front.processIdentifier)) != nil else { return nil }
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.06)
        guard let node = Self.desktopElement(system, kAXFocusedUIElementAttribute),
              let owner = Self.desktopOwner(node) else { return nil }
        AXUIElementSetMessagingTimeout(node, 0.06)
        guard let role = Self.desktopAttribute(node, kAXRoleAttribute) as? String,
              (Self.desktopAttribute(node, kAXFocusedAttribute) as? Bool) != false,
              let frame = Self.desktopElementBounds(node), !frame.isEmpty,
              let screen = ([display] + otherScreens).first(where: {
                  $0.contains(CGPoint(x: frame.midX, y: frame.midY))
              }) else { return nil }
        // A nonactivating panel may own the focused field on another
        // photographed display. Use exactly the same evidence on dispatch.
        if owner != front.processIdentifier {
            guard Self.keyboardOverlay(system, owner: owner, box: frame),
                  (try? desktopIdentity(owner)) != nil else { return nil }
        }
        let kind = Self.isTextControl(node) ? "editor" :
            (Self.desktopLabelRoles.contains(role) ? "control" : "other")
        let bounds = [frame.origin.x, frame.origin.y, frame.width, frame.height]
        var fields: [String: Any] = ["kind": kind, "bounds": bounds]
        // App activation can focus only a window. Distinguish it from
        // a custom editor without inspecting any text or selection.
        if role == kAXWindowRole && kind == "other" { fields["windowOnly"] = true }
        return (node, fields, screen)
    }

    // Match only exact requested names of immediate, enabled menu commands.
    // Do not enumerate their titles to the client, enter submenus (including
    // recent items), open a menu, or invoke an accessibility action. Return
    // the caller's index. The usual keyboard protocol still owns all input.
    func desktopShortcuts(for target: AXUIElement, matching requested: [String]) -> [[String: Any]] {
        guard let pid = Self.desktopOwner(target), pid == NSWorkspace.shared.frontmostApplication?.processIdentifier,
              AXIsProcessTrusted(), !IsSecureEventInputEnabled() else { return [] }
        let app = AXUIElementCreateApplication(pid)
        let end = ProcessInfo.processInfo.systemUptime + 0.12
        AXUIElementSetMessagingTimeout(app, 0.015)
        guard let bar = Self.desktopElement(app, kAXMenuBarAttribute) else { return [] }
        func children(_ node: AXUIElement) -> [AXUIElement] {
            if ProcessInfo.processInfo.systemUptime >= end { return [] }
            AXUIElementSetMessagingTimeout(node, 0.015)
            return Self.desktopAttribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? []
        }
        var matches: [String: [String]] = [:]
        var assigned: [String: Int] = [:]
        let names = Set(requested)
        for category in children(bar).dropFirst() {
            if ProcessInfo.processInfo.systemUptime >= end { return [] }
            for menu in children(category) {
                for item in children(menu) {
                    if ProcessInfo.processInfo.systemUptime >= end { return [] }
                    AXUIElementSetMessagingTimeout(item, 0.015)
                    guard let key = Self.desktopAttribute(item, kAXMenuItemCmdCharAttribute) as? String,
                          let mask = Self.desktopAttribute(item, kAXMenuItemCmdModifiersAttribute) as? Int,
                          let chord = Self.desktopChord(key, modifiers: mask),
                          Self.desktopAttribute(item, kAXEnabledAttribute) as? Bool == true else { continue }
                    assigned[chord, default: 0] += 1
                    if let label = Self.desktopAttribute(item, kAXTitleAttribute) as? String, names.contains(label),
                       Self.desktopOwner(item) == pid {
                        matches[label, default: []].append(chord)
                    }
                }
            }
        }
        guard ProcessInfo.processInfo.systemUptime < end else { return [] }
        return requested.enumerated().compactMap { index, label -> [String: Any]? in
            guard let keys = matches[label], keys.count == 1, let key = keys.first, assigned[key] == 1 else { return nil }
            return ["index": index, "key": key]
        }
    }

    static func desktopChord(_ key: String, modifiers: Int) -> String? {
        // AX bits 0..2 are shift, option and control. Bit 3 means no Command.
        guard (0...7).contains(modifiers), key.utf8.count == 1, let byte = key.utf8.first,
              (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte) else { return nil }
        var names = ["cmd"]
        if modifiers & 4 != 0 { names.append("ctrl") }
        if modifiers & 2 != 0 { names.append("option") }
        if modifiers & 1 != 0 { names.append("shift") }
        return (names + [key.lowercased()]).joined(separator: "+")
    }

    // Supplemental, geometry-only evidence for the visual planner. Read
    // neither AX strings nor values, and retain no element for dispatch.
    // Limit work on a single frame so a slow or very large AX tree cannot
    // hold the capture loop. Missing hints never prevent visual operation.
    func desktopControlHints(in display: CGRect) -> [[String: Any]] {
        guard AXIsProcessTrusted(), !IsSecureEventInputEnabled(),
              let front = NSWorkspace.shared.frontmostApplication,
              (try? desktopIdentity(front.processIdentifier)) != nil else { return [] }
        let pid = front.processIdentifier
        let end = ProcessInfo.processInfo.systemUptime + 0.025
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.015)
        guard let window = Self.desktopElement(app, kAXFocusedWindowAttribute),
              Self.desktopOwner(window) == pid else { return [] }
        AXUIElementSetMessagingTimeout(window, 0.015)
        let surface = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(surface, 0.012)
        // An AX child may still be in the window tree while a sheet,
        // board or other view covers it. Only publish a geometric hint if
        // its center hits that receiver or a descendant. Do not use the
        // hit as a dispatch target. Actual input always does a fresh check.
        func exposed(_ candidate: AXUIElement, at center: CGPoint) -> Bool {
            guard ProcessInfo.processInfo.systemUptime < end, !Task.isCancelled else { return false }
            var hit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(surface, Float(center.x), Float(center.y), &hit) == .success
                else { return false }
            var visited = Set<AXUIElement>()
            while let node = hit, ProcessInfo.processInfo.systemUptime < end, !Task.isCancelled,
                  Self.desktopOwner(node) == pid, visited.insert(node).inserted {
                if CFEqual(node, candidate) { return true }
                if CFEqual(node, window) { return false }
                AXUIElementSetMessagingTimeout(node, 0.012)
                hit = Self.desktopElement(node, kAXParentAttribute)
            }
            return false
        }
        let keys = [kAXRoleAttribute, kAXSubroleAttribute, "AXProtectedContent", "AXHidden",
                    kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute]
        var queue = [window], index = 0
        var seen = Set<AXUIElement>()
        var hints = [[String: Any]]()
        while index < queue.count && hints.count < 64 && !Task.isCancelled &&
                ProcessInfo.processInfo.systemUptime < end {
            let node = queue[index]
            index += 1
            guard seen.insert(node).inserted, Self.desktopOwner(node) == pid else { continue }
            AXUIElementSetMessagingTimeout(node, 0.012)
            var result: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(node, keys as CFArray, [], &result) == .success,
                  let fields = result as? [AnyObject], fields.count == keys.count,
                  let role = fields[0] as? String, role != "AXSecureTextField",
                  fields[1] as? String != "AXSecureTextField",
                  fields[2] as? Bool != true, fields[3] as? Bool != true else { continue }
            let kind: String
            switch role {
            case "AXTextField", "AXSearchField", "AXTextArea", "AXComboBox": kind = "editor"
            case "AXCheckBox", "AXRadioButton", "AXSwitch": kind = "toggle"
            case "AXButton", "AXPopUpButton", "AXTab": kind = "button"
            default:
                if let children = fields[6] as? [AnyObject] {
                    for child in children {
                        if ProcessInfo.processInfo.systemUptime >= end { break }
                        if CFGetTypeID(child) == AXUIElementGetTypeID() { queue.append(child as! AXUIElement) }
                    }
                }
                continue
            }
            var p = CGPoint.zero, d = CGSize.zero
            guard CFGetTypeID(fields[4]) == AXValueGetTypeID(), CFGetTypeID(fields[5]) == AXValueGetTypeID(),
                  AXValueGetValue(fields[4] as! AXValue, .cgPoint, &p),
                  AXValueGetValue(fields[5] as! AXValue, .cgSize, &d),
                  p.x.isFinite, p.y.isFinite, d.width.isFinite, d.height.isFinite,
                  d.width > 0, d.height > 0 else { continue }
            let box = CGRect(origin: p, size: d)
            let center = CGPoint(x: box.midX, y: box.midY)
            guard display.contains(center), exposed(node, at: center) else { continue }
            hints.append(["kind": kind, "bounds": [p.x, p.y, d.width, d.height]])
        }
        return front.isActive && !IsSecureEventInputEnabled() ? hints : []
    }

    static func focusedText(_ node: AXUIElement?) -> String? {
        // Delivery is independent of readback. Never sample secure text
        // for change detection or editor comparison.
        guard let node, !IsSecureEventInputEnabled(), isTextControl(node),
              desktopAttribute(node, kAXRoleAttribute) as? String != "AXSecureTextField",
              desktopAttribute(node, kAXSubroleAttribute) as? String != "AXSecureTextField",
              desktopAttribute(node, "AXProtectedContent") as? Bool != true,
              (desktopAttribute(node, kAXFocusedAttribute) as? Bool) != false,
              ((desktopAttribute(node, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue ?? 0) <= 65536,
              let value = desktopAttribute(node, kAXValueAttribute) as? String,
              value.utf8.count <= 262144 else { return nil }
        return value
    }
}

private extension SideDiveWatch {
    static let desktopLabelRoles: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXSwitch", "AXMenuItem", "AXMenuBarItem",
        "AXPopUpButton", "AXDisclosureTriangle", "AXTab", "AXLink",
    ]

    func cancelDesktopInput(ref: Int? = nil) {
        if ref == nil {
            desktopLookup = nil
            desktopApproval = nil
        }
        guard let current = desktopGesture, ref == nil || ref == current.id else { return }
        current.task.cancel()
        current.delivery.release(atCurrentPointer: true)
    }

    // A completed reading can anchor a later observation. Never attach
    // the editor stamp to an input or deny a command based on this mark.
    // Resolve the process first. Only the second, policy-checked request
    // compares local content. Never collect field values on the frame path.
    func desktopEditor(_ id: Int, _ item: [String: Any]) {
        func reject() { send(["id": id, "ok": false]) }
        guard let epoch = item["generation"] as? Int, let revision = item["revision"] as? Int,
              let inputRevision = item["inputRevision"] as? Int, inputRevision == activity.revision,
              !activity.held, let bounds = desktop.keyboardBounds(epoch: epoch, revision: revision),
              let seen = desktop.editorReceiver(epoch: epoch, revision: revision),
              let focus = desktopKeyboardFocus(in: bounds), CFEqual(seen, focus.node),
              focus.fields["kind"] as? String == "editor", let owner = Self.desktopOwner(seen),
              let identity = try? desktopIdentity(owner, responder: seen) else { return reject() }
        var reply = identity.publicFields
        reply["id"] = id
        if item["app"] != nil {
            guard item["app"] as? String == identity.app, item["pid"] as? pid_t == identity.pid,
                  item["launch"] as? Double == identity.launch, item["executable"] as? String == identity.executable,
                  let mark = Self.editorMark(identity), !activity.held, inputRevision == activity.revision,
                  let after = desktopKeyboardFocus(in: bounds), CFEqual(seen, after.node) else { return reject() }
            if let reference = item["compareEditor"] {
                guard let value = reference as? String, let stamp = UUID(uuidString: value),
                      let original = editorMarks.first(where: { $0.stamp == stamp && $0.identity.app == identity.app })
                else { return reject() }
                reply["sameEditorState"] = original.matches(mark)
                send(reply)
                return
            }
            editorMarks.removeAll { $0.identity.app == identity.app }
            if editorMarks.count >= 8 { editorMarks.removeFirst() }
            editorMarks.append(mark)
            reply["editorStamp"] = mark.stamp.uuidString
        }
        send(reply)
    }

    static func editorMark(_ identity: SideDiveDesktopTarget) -> SideDiveEditorMark? {
        guard let node = identity.responder, let window = desktopElement(node, kAXWindowAttribute),
              desktopOwner(window) == identity.pid, !IsSecureEventInputEnabled(),
              let text = focusedText(node), let value = desktopAttribute(node, kAXSelectedTextRangeAttribute),
              CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .cfRange else { return nil }
        var selection = CFRange()
        guard AXValueGetValue(value as! AXValue, .cfRange, &selection),
              selection.location >= 0, selection.location <= text.utf16.count,
              selection.length >= 0, selection.length <= text.utf16.count - selection.location else { return nil }
        return SideDiveEditorMark(identity: identity, window: window,
                                 digest: SHA256.hash(data: Data(text.utf8)), selection: selection)
    }

    func desktopTarget(_ id: Int, _ item: [String: Any]) {
        desktopApproval = nil
        desktopLookup = nil
        guard let command = SideDiveDesktopCommand(item) else {
            send(["id": id, "ok": false, "reason": "invalid_action"])
            return
        }
        desktopLookup = id
        Task { @MainActor [weak self] in
            guard let self else { return }
            await desktop.refreshInputStreamIfIdle(command)
            guard desktopLookup == id else {
                send(["id": id, "ok": false, "reason": "target_changed"])
                return
            }
            desktopLookup = nil
            resolveDesktopLookup(id, command, item)
        }
    }

    func resolveDesktopLookup(_ id: Int, _ command: SideDiveDesktopCommand, _ item: [String: Any]) {
        let review = desktopReview
        desktopReview = nil
        do {
            guard desktopGesture == nil else { throw SideDiveDesktopRefusal("input_busy") }
            let bounds = try desktopInputBounds(command, beginning: true)
            let target = try resolveDesktopTarget(command, bounds: bounds)
            guard desktop.sameReceiver(command, target) else { throw SideDiveDesktopRefusal("keyboard_target_changed") }
            if let stamp = item["reviewStamp"] {
                guard let review, stamp as? String == review.stamp.uuidString, review.target.matches(target)
                else { throw SideDiveDesktopRefusal("desktop_target_changed") }
            }
            desktopApproval = (command, target)
            var response = target.publicFields
            if item["reviewRequested"] as? Bool == true && item["reviewStamp"] == nil {
                let stamp = UUID()
                desktopReview = (stamp, target)
                response["reviewStamp"] = stamp.uuidString
            }
            response["id"] = id
            send(response)
        } catch let refusal as SideDiveDesktopRefusal {
            send(["id": id, "ok": false, "reason": refusal.code])
        } catch {
            send(["id": id, "ok": false, "reason": "target_unavailable"])
        }
    }

    func desktopInput(_ id: Int, _ item: [String: Any]) {
        desktopReview = nil
        desktopLookup = nil
        let approval = desktopApproval
        desktopApproval = nil
        do {
            guard desktopGesture == nil else { throw SideDiveDesktopRefusal("input_busy") }
            guard let command = SideDiveDesktopCommand(item) else { throw SideDiveDesktopRefusal("invalid_action") }
            guard let approval, approval.command == command,
                  item["app"] as? String == approval.target.app, item["executable"] as? String == approval.target.executable,
                  (approval.target.applicationURL != nil && approval.target.pid == 0
                    ? item["pid"] == nil && item["launch"] == nil
                    : item["pid"] as? pid_t == approval.target.pid && item["launch"] as? Double == approval.target.launch),
                  item["label"] == nil || item["label"] as? String == approval.target.label
            else { throw SideDiveDesktopRefusal("target_not_authorized") }
            try requireDesktopTarget(command, approval.target, beginning: true)
            guard let source = CGEventSource(stateID: .privateState) else { throw SideDiveDesktopRefusal("event_unavailable") }
            source.localEventsSuppressionInterval = 0
            source.setLocalEventsFilterDuringSuppressionState(
                [.permitLocalMouseEvents, .permitLocalKeyboardEvents, .permitSystemDefinedEvents], state: .eventSuppressionStateSuppressionInterval)
            source.setLocalEventsFilterDuringSuppressionState(
                [.permitLocalMouseEvents, .permitLocalKeyboardEvents, .permitSystemDefinedEvents], state: .eventSuppressionStateRemoteMouseDrag)
            let delivery = SideDiveDesktopDelivery(marker: desktopEventMarker)
            // Progress acknowledges only emitted UTF-16 units. The input
            // remains pending until the single final native receipt arrives.
            delivery.progress = { [weak self] units in
                self?.send(["kind": "desktopProgress", "ref": id, "units": units])
            }
            delivery.pointer = { [weak self] phase, point in
                self?.send(["kind": "modelPointer", "ref": id, "displayID": Int(command.displayID),
                            "phase": phase, "x": point.x, "y": point.y])
            }
            let task = Task { @MainActor [weak self] in
                guard let self else { return }
                var reason: String?
                do {
                    try await self.deliverDesktop(command, approval.target, source: source, delivery: delivery)
                } catch let refusal as SideDiveDesktopRefusal {
                    reason = refusal.code
                } catch is CancellationError {
                    reason = "input_cancelled"
                } catch {
                    reason = "dispatch_failed"
                }
                // A changed drop receiver can be the moving window itself.
                // Report only the release we actually post, never a successful drop.
                let interruptedDrag = command.action == .drag && reason == "drag_destination_changed" &&
                    delivery.releases.count == 1 && delivery.releases.first?.type == command.button.events.up
                delivery.release()
                if self.desktopGesture?.id == id { self.desktopGesture = nil }
                let complete = reason == nil && delivery.emitted
                var response: [String: Any] = ["id": id, "ok": complete,
                    "dispatch": complete ? "sent" : delivery.emitted ? "uncertain" : "not_sent"]
                if !complete { response["reason"] = reason ?? "dispatch_failed" }
                if interruptedDrag, command.inputRevision == self.activity.revision, !self.activity.held,
                   !Task.isCancelled { response["dragReleased"] = true }
                if complete, command.action == .openApp {
                    response["foreground"] = true
                    if let display = delivery.foregroundDisplayID { response["foregroundDisplayID"] = Int(display) }
                }
                if complete, let textEffect = delivery.textEffect { response["textEffect"] = textEffect }
                if complete, let toggle = delivery.toggle {
                    response["toggle"] = ["before": toggle.before, "after": toggle.after]
                }
                if complete, let bar = delivery.scrollPosition {
                    response["scrollPosition"] = ["axis": bar.axis, "before": bar.before, "after": bar.after] as [String: Any]
                    response["scrollArea"] = [bar.area.minX, bar.area.minY, bar.area.width, bar.area.height]
                }
                if let afterMs = delivery.afterMs {
                    response["afterMs"] = self.desktop.recordInput(
                        at: afterMs, observed: delivery.toggle != nil || delivery.scrollPosition != nil)
                }
                self.send(response)
            }
            desktopGesture = (id, delivery, task)
        } catch let refusal as SideDiveDesktopRefusal {
            send(["id": id, "ok": false, "dispatch": "not_sent", "reason": refusal.code])
        } catch {
            send(["id": id, "ok": false, "dispatch": "not_sent", "reason": "target_unavailable"])
        }
    }

    func desktopInputBounds(_ command: SideDiveDesktopCommand, beginning: Bool) throws -> CGRect {
        try Task.checkCancellation()
        if let reason = SideDiveDesktopCapture.captureRefusal() { throw SideDiveDesktopRefusal(reason) }
        guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else { throw SideDiveDesktopRefusal("accessibility_denied") }
        guard monitor != nil else { throw SideDiveDesktopRefusal("input_monitor_unavailable") }
        guard command.inputRevision == activity.revision, !activity.held else { throw SideDiveDesktopRefusal("user_input_changed") }
        if beginning && SideDiveGesture.physicalInputHeld() {
            throw SideDiveDesktopRefusal("user_input_changed")
        }
        guard let bounds = desktop.inputBounds(command, after: activity.inputAt) else {
            throw SideDiveDesktopRefusal("desktop_picture_changed")
        }
        return bounds
    }

    func requireDesktopTarget(_ command: SideDiveDesktopCommand, _ target: SideDiveDesktopTarget, beginning: Bool = false) throws {
        let bounds = try desktopInputBounds(command, beginning: beginning)
        let fresh = try resolveDesktopTarget(command, bounds: bounds)
        guard target.matches(fresh) else { throw SideDiveDesktopRefusal("desktop_target_changed") }
        try Task.checkCancellation()
        guard command.inputRevision == activity.revision, !activity.held else {
            throw SideDiveDesktopRefusal("user_input_changed")
        }
    }

    func desktopIdentity(_ pid: pid_t, responder: AXUIElement? = nil, label: String? = nil,
                         launcherKind: SideDiveLauncherKind? = nil) throws -> SideDiveDesktopTarget {
        guard pid > 0 else { throw SideDiveDesktopRefusal("desktop_target_unavailable") }
        guard let running = NSRunningApplication(processIdentifier: pid), !running.isTerminated,
              let bundle = running.bundleIdentifier, !bundle.isEmpty,
              let url = running.executableURL, let launch = launchTime(running), launch.isFinite, launch > 0
        else { throw SideDiveDesktopRefusal("desktop_target_unavailable") }
        let executable = url.resolvingSymlinksInPath().path
        return SideDiveDesktopTarget(pid: pid, app: bundle, launch: launch, executable: executable,
                                   name: running.localizedName ?? bundle, responder: responder,
                                   label: label, launcherKind: launcherKind)
    }

    static func desktopAttribute(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
    }

    static func desktopElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        guard let value = desktopAttribute(element, attribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    // A launch can change the foreground window without moving the pointer.
    // Report only the display of the verified receiver, never a target point.
    // The WindowServer and our display frames use the same global coordinates.
    static func foregroundDisplay(of pid: pid_t) -> CGDirectDisplayID? {
        let displays = SideDiveDesktopCapture.displays()
        guard displays.count > 1,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        for row in list {
            guard row[kCGWindowLayer as String] as? Int == 0,
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let bounds = row[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds), rect.width > 1, rect.height > 1 else { continue }
            guard row[kCGWindowOwnerPID as String] as? pid_t == pid else { return nil }
            var largest: CGFloat = 0
            var selected: CGDirectDisplayID?
            for display in displays {
                let visible = display.bounds.intersection(rect)
                guard !visible.isEmpty else { continue }
                let area = visible.width * visible.height
                if area > largest { largest = area; selected = display.id }
                else if area == largest { selected = nil }
            }
            return selected
        }
        return nil
    }

    static func desktopOwner(_ element: AXUIElement) -> pid_t? {
        var owner: pid_t = 0
        return AXUIElementGetPid(element, &owner) == .success && owner > 0 ? owner : nil
    }

    static func desktopElementBounds(_ element: AXUIElement) -> CGRect? {
        guard let position = desktopAttribute(element, kAXPositionAttribute),
              let size = desktopAttribute(element, kAXSizeAttribute) else { return nil }
        return desktopElementBounds(position: position, size: size)
    }

    static func desktopElementBounds(position: CFTypeRef, size: CFTypeRef) -> CGRect? {
        guard CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
              origin.x.isFinite, origin.y.isFinite, dimensions.width.isFinite, dimensions.height.isFinite,
              dimensions.width >= 0, dimensions.height >= 0 else { return nil }
        return CGRect(origin: origin, size: dimensions)
    }

    // Hit-test the desktop itself. Window bounds also include completely
    // transparent overlays which may span a display and accept no input.
    static func desktopHit(_ point: CGPoint) -> (element: AXUIElement, pid: pid_t)? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.12)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
              let hit, let pid = desktopOwner(hit) else { return nil }
        AXUIElementSetMessagingTimeout(hit, 0.12)
        return (hit, pid)
    }

    // A custom-drawn surface need not publish any AX node. Ask AppKit
    // which window receives mouseDown here, then resolve that exact live
    // window in Quartz coordinates. Do not pick a window by overlap.
    static func desktopWindowAt(_ point: CGPoint) -> (id: CGWindowID, pid: pid_t)? {
        let cocoa = CGPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).maxY - point.y)
        let number = NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: 0)
        guard let id = CGWindowID(exactly: number), id != kCGNullWindowID,
              let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]],
              let row = rows.first, row[kCGWindowNumber as String] as? CGWindowID == id,
              row[kCGWindowIsOnscreen as String] as? Bool == true,
              let pid = row[kCGWindowOwnerPID as String] as? pid_t, pid > 0,
              let raw = row[kCGWindowBounds as String] as? NSDictionary,
              let box = CGRect(dictionaryRepresentation: raw), box.contains(point) else { return nil }
        return (id, pid)
    }

    func desktopDropOwner(_ destination: CGPoint) -> SideDiveDesktopTarget.DropOwner? {
        // Child controls may change as a drag passes over them. Keep the
        // destination process and window stable across all drag samples.
        let window = Self.desktopWindowAt(destination)
        guard let pid = window?.pid ?? Self.desktopHit(destination)?.pid,
              let running = NSRunningApplication(processIdentifier: pid), !running.isTerminated,
              let launch = launchTime(running), launch.isFinite, launch > 0 else { return nil }
        return .init(pid: pid, launch: launch, windowID: window?.id)
    }

    static func desktopDockRectangles(_ pid: pid_t) -> [CGRect] {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        return rows.compactMap { row in
            guard row[kCGWindowOwnerPID as String] as? pid_t == pid,
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let raw = row[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: raw), !rect.isEmpty else { return nil }
            return rect
        }
    }

    static func desktopDockItem(_ hit: AXUIElement, pid: pid_t, point: CGPoint,
                                windows: [CGRect]) -> (element: AXUIElement, kind: SideDiveLauncherKind)? {
        guard windows.contains(where: { $0.contains(point) }) else { return nil }
        var current: AXUIElement? = hit
        for _ in 0..<4 {
            guard let node = current, desktopOwner(node) == pid,
                  let role = desktopAttribute(node, kAXRoleAttribute) as? String else { return nil }
            if role == "AXDockItem" {
                guard let subrole = desktopAttribute(node, kAXSubroleAttribute) as? String,
                      let rect = desktopElementBounds(node), rect.contains(point) else { return nil }
                return (node, SideDiveLauncherKind(subrole: subrole))
            }
            // Stop at the Dock list, application, and menus. Only descend
            // from a leaf rendered inside the icon itself.
            guard role == "AXImage" || role == "AXGroup" || role == "AXStaticText" else { return nil }
            current = desktopElement(node, kAXParentAttribute)
        }
        return nil
    }

    static func desktopDockName(_ item: AXUIElement) -> String? {
        guard let title = desktopAttribute(item, kAXTitleAttribute) as? String else { return nil }
        let label = title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !label.isEmpty, !label.contains("://"), !label.hasPrefix("/"),
              label.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else { return nil }
        var units = 0
        let limited = label.prefix { character in
            units += character.utf16.count
            return units <= 120
        }
        return limited.isEmpty ? nil : String(limited)
    }

    static func desktopLauncherBounds(_ icon: AXUIElement) -> CGRect? {
        // Request geometry and roles together. Fetch a name only after
        // confirming the icon is exposed at its actual center.
        let keys = [kAXRoleAttribute, kAXSubroleAttribute, kAXPositionAttribute, kAXSizeAttribute]
        var result: CFArray?
        if AXUIElementCopyMultipleAttributeValues(icon, keys as CFArray, [], &result) == .success,
           let fields = result as? [AnyObject], fields.count == keys.count {
            guard fields[0] as? String == "AXDockItem",
                  fields[1] as? String == "AXApplicationDockItem" else { return nil }
            return desktopElementBounds(position: fields[2], size: fields[3])
        }
        guard desktopAttribute(icon, kAXRoleAttribute) as? String == "AXDockItem",
              desktopAttribute(icon, kAXSubroleAttribute) as? String == "AXApplicationDockItem" else { return nil }
        return desktopElementBounds(icon)
    }

    static func desktopLauncherItems(in bounds: CGRect) -> [[String: Any]] {
        guard AXIsProcessTrusted() else { return [] }
        let docks = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").filter { !$0.isTerminated }
        guard docks.count == 1, let dock = docks.first else { return [] }
        let pid = dock.processIdentifier
        let windows = desktopDockRectangles(pid).filter { $0.intersects(bounds) }
        guard !windows.isEmpty else { return [] }

        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.12)
        let lists = (desktopAttribute(app, kAXChildrenAttribute) as? [AXUIElement] ?? []).prefix(8)
        var anchors = [[String: Any]]()
        for list in lists {
            AXUIElementSetMessagingTimeout(list, 0.12)
            guard desktopAttribute(list, kAXRoleAttribute) as? String == "AXList" else { continue }
            let items = (desktopAttribute(list, kAXChildrenAttribute) as? [AXUIElement] ?? []).prefix(256)
            for icon in items {
                AXUIElementSetMessagingTimeout(icon, 0.12)
                guard let rect = desktopLauncherBounds(icon), !rect.isEmpty else { continue }
                let point = CGPoint(x: rect.midX, y: rect.midY)
                guard bounds.contains(point), windows.contains(where: { $0.contains(point) }),
                      let hit = desktopHit(point), hit.pid == pid else { continue }
                if !CFEqual(icon, hit.element) {
                    guard let item = desktopDockItem(hit.element, pid: pid, point: point, windows: windows),
                          item.kind == .application, CFEqual(icon, item.element) else { continue }
                }
                guard let name = desktopDockName(icon) else { continue }
                anchors.append(["name": name, "x": point.x, "y": point.y])
                if anchors.count == 64 { return anchors }
            }
        }
        return anchors
    }

    // Compare only the title of the element under the proposed point. Never
    // search the tree, substitute another point or return the text to the caller.
    // Descriptions, editable values and ancestors can refer to a different row.
    static func verifyPointTitle(_ expected: String, at element: AXUIElement) throws -> Bool {
        guard let role = desktopAttribute(element, kAXRoleAttribute) as? String,
              desktopLabelRoles.contains(role) || role == "AXStaticText" else { return false }
        let attribute = role == "AXStaticText" ? kAXValueAttribute : kAXTitleAttribute
        guard let title = desktopAttribute(element, attribute) as? String,
              title.utf16.count <= 512 else { return false }
        func compact(_ text: String) -> String {
            text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        }
        let actual = compact(title)
        guard !actual.isEmpty else { return false }
        guard actual == compact(expected) else { throw SideDiveDesktopRefusal("point_title_mismatch") }
        return true
    }

    // Restrict read-back to a boolean on the hit control. In particular, a
    // text field or a numeric control is never inspected as a toggle.
    static func toggleValue(_ element: AXUIElement?) -> Bool? {
        guard let element, let role = desktopAttribute(element, kAXRoleAttribute) as? String,
              role == "AXCheckBox" || role == "AXSwitch" || role == "AXRadioButton" ||
                (role == "AXButton" && desktopAttribute(element, kAXSubroleAttribute) as? String == "AXSwitch"),
              let value = desktopAttribute(element, kAXValueAttribute) as? NSNumber,
              value.doubleValue == 0 || value.doubleValue == 1 else { return nil }
        return value.boolValue
    }

    // Read only a normalized scrollbar value from the nearest enclosing
    // native scroll area. Never search siblings, another pane or a document.
    static func scrollPosition(_ command: SideDiveDesktopCommand, _ target: SideDiveDesktopTarget)
        -> (element: AXUIElement, value: Double, area: CGRect)? {
        guard command.action == .scroll, command.modifiers.isEmpty, (command.dx == 0) != (command.dy == 0),
              let point = command.point else { return nil }
        var next = target.responder
        let deadline = ContinuousClock.now + .milliseconds(85)
        for _ in 0..<8 {
            guard let node = next, ContinuousClock.now < deadline, desktopOwner(node) == target.pid else { break }
            AXUIElementSetMessagingTimeout(node, 0.04)
            guard let role = desktopAttribute(node, kAXRoleAttribute) as? String,
                  role != "AXWindow", role != "AXApplication" else { break }
            if role == "AXScrollArea" {
                let attribute = command.dy == 0 ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute
                guard let bounds = desktopElementBounds(node), bounds.contains(point),
                      let bar = desktopElement(node, attribute), desktopOwner(bar) == target.pid else { return nil }
                AXUIElementSetMessagingTimeout(bar, 0.04)
                guard desktopAttribute(bar, kAXRoleAttribute) as? String == "AXScrollBar",
                      let number = desktopAttribute(bar, kAXValueAttribute) as? NSNumber,
                      CFGetTypeID(number) != CFBooleanGetTypeID(), (0...1).contains(number.doubleValue),
                      ContinuousClock.now < deadline else { return nil }
                return (bar, number.doubleValue, bounds)
            }
            next = desktopElement(node, kAXParentAttribute)
        }
        return nil
    }

    // Scrolling naturally changes the child beneath the pointer. Bind both
    // observations to the same process and scrollbar, not that transient row.
    func stableScrollPosition(_ command: SideDiveDesktopCommand, _ original: SideDiveDesktopTarget,
                              _ bar: AXUIElement, _ area: CGRect) async -> Double? {
        var previous: Double?
        for pause in [80, 110, 135] {
            do {
                try await Task.sleep(for: .milliseconds(pause))
                let bounds = try desktopInputBounds(command, beginning: false)
                let current = try resolveDesktopTarget(command, bounds: bounds)
                guard current.pid == original.pid, current.launch == original.launch,
                      current.executable == original.executable, current.app == original.app,
                      let observation = Self.scrollPosition(command, current), observation.area == area, CFEqual(bar, observation.element),
                      !Task.isCancelled, command.inputRevision == activity.revision, !activity.held else { return nil }
                if previous == observation.value { return observation.value }
                previous = observation.value
            } catch { return nil }
        }
        return nil
    }

    func stableToggleValue(_ command: SideDiveDesktopCommand, _ original: SideDiveDesktopTarget) async -> Bool? {
        // Delivery is already complete. Lose the observation (never repeat
        // the click) if focus, the AX element or the input epoch changed.
        var previous: Bool?
        for pause in [110, 155, 165] {
            do {
                try await Task.sleep(for: .milliseconds(pause))
                let bounds = try desktopInputBounds(command, beginning: false)
                let current = try resolveDesktopTarget(command, bounds: bounds)
                guard original.matches(current), let value = Self.toggleValue(current.responder),
                      !Task.isCancelled, activity.revision == command.inputRevision else { return nil }
                if previous == value { return value }
                previous = value
            } catch { return nil }
        }
        return nil
    }

    static func desktopLabel(_ element: AXUIElement) -> String? {
        var current: AXUIElement? = element
        for _ in 0..<4 {
            guard let node = current, let role = desktopAttribute(node, kAXRoleAttribute) as? String else { break }
            if desktopLabelRoles.contains(role) {
                for field in [kAXTitleAttribute, kAXDescriptionAttribute] {
                    guard let text = desktopAttribute(node, field) as? String else { continue }
                    let label = text.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
                    if !label.isEmpty { return String(label.prefix(120)) }
                }
                return nil
            }
            if role != "AXStaticText" && role != "AXImage" && role != "AXGroup" { break }
            current = desktopElement(node, kAXParentAttribute)
        }
        return nil
    }

    // Resolve only the installed bundle already selected by the kit. A
    // running copy in another location or a duplicate instance cannot
    // borrow that identity, even if its display name or bundle ID matches.
    func applicationTarget(_ command: SideDiveDesktopCommand) throws -> SideDiveDesktopTarget {
        guard let id = command.applicationID, let executable = command.applicationExecutable else {
            throw SideDiveDesktopRefusal("application_unavailable")
        }
        let ws = NSWorkspace.shared
        guard let url = ws.urlForApplication(withBundleIdentifier: id)?.resolvingSymlinksInPath().standardizedFileURL,
              url.isFileURL, url.pathExtension.lowercased() == "app", let bundle = Bundle(url: url), bundle.bundleIdentifier == id,
              let file = bundle.executableURL?.resolvingSymlinksInPath().standardizedFileURL,
              file.path == executable, sideDiveMatchesInstallation(url, id: id, executable: file),
              FileManager.default.isExecutableFile(atPath: file.path) else {
            throw SideDiveDesktopRefusal("application_identity_changed")
        }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: id).filter { !$0.isTerminated }
        guard running.count <= 1 else { throw SideDiveDesktopRefusal("application_ambiguous") }
        if let app = running.first {
            var receiver = try desktopIdentity(app.processIdentifier)
            guard receiver.app == id, receiver.executable == executable,
                  app.bundleURL?.resolvingSymlinksInPath().standardizedFileURL == url else {
                throw SideDiveDesktopRefusal("application_identity_changed")
            }
            receiver.applicationURL = url
            return receiver
        }
        return SideDiveDesktopTarget(pid: 0, app: id, launch: 0, executable: executable,
            name: url.deletingPathExtension().lastPathComponent, responder: nil, label: nil, launcherKind: nil,
            applicationURL: url)
    }

    func bringApplicationForward(_ command: SideDiveDesktopCommand, _ target: SideDiveDesktopTarget,
                                 _ delivery: SideDiveDesktopDelivery) async throws {
        guard let url = target.applicationURL else { throw SideDiveDesktopRefusal("application_unavailable") }
        let workspace = NSWorkspace.shared
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        config.createsNewApplicationInstance = false
        config.promptsUserIfNeeded = false
        // From here a late launch is possible even if the request times out.
        // Never replay it or type on the basis of an open completion alone.
        try requireDesktopTarget(command, target, beginning: true)
        delivery.markSent()
        let opened: NSRunningApplication
        let started = ProcessInfo.processInfo.systemUptime
        var returned: TimeInterval?
        var confirmed = false
        defer {
            let end = ProcessInfo.processInfo.systemUptime
            send(["kind": "appLaunch", "metrics": [
                "launchMs": Int(((returned ?? end) - started) * 1_000),
                "foregroundMs": Int((end - (returned ?? end)) * 1_000),
                "launched": returned == nil ? 0 : 1, "foreground": confirmed ? 1 : 0
            ]])
        }
        do {
            opened = try await workspace.openApplication(at: url, configuration: config)
            returned = ProcessInfo.processInfo.systemUptime
        } catch { throw SideDiveDesktopRefusal("application_launch_failed") }
        let live = try desktopIdentity(opened.processIdentifier)
        guard live.app == target.app, live.executable == target.executable,
              opened.bundleURL?.resolvingSymlinksInPath().standardizedFileURL == url,
              target.pid == 0 || (target.pid == live.pid && target.launch == live.launch) else {
            throw SideDiveDesktopRefusal("application_identity_changed")
        }
        // A foreground notification can precede the first composited
        // frame. Require 300 ms of continuous foreground ownership. Keep
        // checking takeover and PID instead of repeatedly forcing focus.
        var foregroundSince: TimeInterval?
        for _ in 0..<60 {
            try Task.checkCancellation()
            guard command.inputRevision == activity.revision, !activity.held else {
                throw SideDiveDesktopRefusal("user_input_changed")
            }
            if opened.isTerminated { break }
            if workspace.frontmostApplication?.processIdentifier == live.pid {
                let now = ProcessInfo.processInfo.systemUptime
                if let since = foregroundSince, now - since >= 0.3 {
                    guard try desktopIdentity(live.pid).matches(live) else {
                        throw SideDiveDesktopRefusal("application_identity_changed")
                    }
                    delivery.foregroundDisplayID = Self.foregroundDisplay(of: live.pid)
                    guard !opened.isTerminated, workspace.frontmostApplication?.processIdentifier == live.pid else {
                        throw SideDiveDesktopRefusal("application_not_frontmost")
                    }
                    confirmed = true
                    delivery.markSent()
                    return
                }
                if foregroundSince == nil { foregroundSince = now }
            } else {
                foregroundSince = nil
            }
            try await Task.sleep(for: .milliseconds(75))
        }
        throw SideDiveDesktopRefusal("application_not_frontmost")
    }

    // The keyboard belongs to the active application, not the window
    // under the pointer. Keep its foremost on-screen window, even if a
    // different window of that process also intersects this display.
    func foregroundKeyboardWindow(_ front: NSRunningApplication, in display: CGRect) -> SideDiveDesktopCapture.KeyboardWindow? {
        let pid = front.processIdentifier
        guard pid > 0, front.isActive, !front.isTerminated,
              let launch = launchTime(front), launch.isFinite, launch > 0,
              let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else { return nil }
        for row in rows {
            guard row[kCGWindowOwnerPID as String] as? pid_t == pid,
                  row[kCGWindowIsOnscreen as String] as? Bool != false,
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let raw = row[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: raw), !rect.isEmpty, !rect.isInfinite else { continue }
            guard let id = row[kCGWindowNumber as String] as? CGWindowID, id != kCGNullWindowID,
                  !rect.intersection(display).isEmpty,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
            return .init(pid: pid, launch: launch, id: id)
        }
        return nil
    }

    static func keyboardOverlay(_ system: AXUIElement, owner: pid_t, box: CGRect) -> Bool {
        guard let app = desktopElement(system, kAXFocusedApplicationAttribute), desktopOwner(app) == owner else {
            return false
        }
        return desktopHit(CGPoint(x: box.midX, y: box.midY))?.pid == owner
    }

    func resolveKeyboardTarget(_ command: SideDiveDesktopCommand, bounds: CGRect) throws -> SideDiveDesktopTarget {
        guard let front = NSWorkspace.shared.frontmostApplication else { throw SideDiveDesktopRefusal("keyboard_target_unavailable") }
        // A named macOS shortcut (e.g. Spotlight) has no text responder.
        // Pin the pictured foreground instance at lookup and again before
        // posting. Ordinary chords and text still require their own target.
        if command.action == .hotkey {
            let target = try desktopIdentity(front.processIdentifier)
            guard front.isActive, desktop.sameReceiver(command, target) else {
                throw SideDiveDesktopRefusal("keyboard_target_changed")
            }
            return target
        }
        if let earlier = command.panelRevision {
            guard let original = desktop.keyboardApp(for: earlier),
                  original == desktop.keyboardApp(for: command.revision),
                  original.matches(try desktopIdentity(front.processIdentifier)) else {
                throw SideDiveDesktopRefusal("keyboard_target_changed")
            }
        }
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.12)
        let focused = Self.desktopElement(system, kAXFocusedUIElementAttribute)
        let focusPID = focused.flatMap(Self.desktopOwner)
        let owner = focusPID ?? front.processIdentifier
        let responder: AXUIElement?
        if let focused, focusPID != nil {
            responder = focused
        } else {
            let app = AXUIElementCreateApplication(owner)
            AXUIElementSetMessagingTimeout(app, 0.12)
            let window = Self.desktopElement(app, kAXFocusedWindowAttribute)
            responder = window.flatMap { Self.desktopOwner($0) == nil ? nil : $0 }
        }
        if let responder {
            guard Self.desktopOwner(responder) == owner else { throw SideDiveDesktopRefusal("keyboard_target_changed") }
            AXUIElementSetMessagingTimeout(responder, 0.12)
        }
        let box = responder.flatMap(Self.desktopElementBounds).flatMap { $0.isEmpty ? nil : $0 }
        if let box, box.intersection(bounds).isEmpty { throw SideDiveDesktopRefusal("keyboard_display_mismatch") }
        var target = try desktopIdentity(owner, responder: responder)
        let pictured = desktop.keyboardWindow(for: command.revision)
        if owner != front.processIdentifier {
            // A system overlay can hold keyboard focus without replacing
            // the front application. Never redirect it to the app below.
            guard let box, Self.keyboardOverlay(system, owner: owner, box: box) else {
                throw SideDiveDesktopRefusal("keyboard_target_changed")
            }
        } else if box == nil || pictured != nil {
            // With no focused field or geometry, require a live foreground
            // window on this screen and bind it to the pictured instance.
            if let focusedApp = Self.desktopElement(system, kAXFocusedApplicationAttribute),
               let appPID = Self.desktopOwner(focusedApp), appPID != owner {
                throw SideDiveDesktopRefusal("keyboard_target_changed")
            }
            guard let live = foregroundKeyboardWindow(front, in: bounds), live.launch == target.launch else {
                throw SideDiveDesktopRefusal("keyboard_target_changed")
            }
            if let pictured {
                guard live == pictured else { throw SideDiveDesktopRefusal("keyboard_target_changed") }
                target.windowID = live.id
            } else {
                // Geometry may disappear while the pictured AX node is
                // still focused. Require that exact node in this case.
                guard desktop.sameReceiver(command, target, requireEvidence: true) else {
                    throw SideDiveDesktopRefusal("keyboard_target_changed")
                }
            }
        }
        return target
    }

    func resolveDesktopTarget(_ command: SideDiveDesktopCommand, bounds: CGRect) throws -> SideDiveDesktopTarget {
        if command.action == .openApp { return try applicationTarget(command) }
        if command.action.keyboard { return try resolveKeyboardTarget(command, bounds: bounds) }

        guard let point = command.point else { throw SideDiveDesktopRefusal("desktop_target_unavailable") }
        // A move addresses a point on a window. Lazy AX trees can replace
        // a child (or expose it for the first time) between the two checks.
        // Pin the actual receiving window and process lifetime for motion.
        // A subsequent press, scroll or drag resolves its own AX target.
        if command.action == .move, command.expectedTitle == nil, let window = Self.desktopWindowAt(point) {
            var motion = try desktopIdentity(window.pid)
            motion.windowID = window.id
            return motion
        }
        var target: SideDiveDesktopTarget
        if let hit = Self.desktopHit(point) {
            let element = hit.element
            // AX details enrich a point's receipt without requiring a
            // parent, role, title or enabled flag to perform the action.
            if command.action == .click, NSRunningApplication(processIdentifier: hit.pid)?.bundleIdentifier == "com.apple.dock",
               let item = Self.desktopDockItem(element, pid: hit.pid, point: point, windows: Self.desktopDockRectangles(hit.pid)) {
                let name = item.kind == .application ? Self.desktopDockName(item.element) : nil
                target = try desktopIdentity(hit.pid, responder: item.element, label: name, launcherKind: item.kind)
            } else {
                let label = command.action == .click ? Self.desktopLabel(element) : nil
                target = try desktopIdentity(hit.pid, responder: element, label: label)
            }
            target.role = Self.desktopAttribute(element, kAXRoleAttribute) as? String
            target.window = target.role == kAXWindowRole ? element : Self.desktopElement(element, kAXWindowAttribute)
            if let expected = command.expectedTitle {
                target.titleVerified = try Self.verifyPointTitle(expected, at: element)
            }
        } else if let window = Self.desktopWindowAt(point) {
            target = try desktopIdentity(window.pid)
            target.windowID = window.id
        } else {
            throw SideDiveDesktopRefusal("desktop_target_unavailable")
        }
        if command.action == .drag, let destination = command.destination {
            guard let end = desktopDropOwner(destination) else { throw SideDiveDesktopRefusal("desktop_target_unavailable") }
            target.dropOwner = end
        }
        return target
    }
}

private extension SideDiveWatch {
    func inspectionLaunch(_ process: pid_t) -> Double? {
        guard let app = NSRunningApplication(processIdentifier: process), !app.isTerminated,
              let launch = launchTime(app), launch.isFinite, launch > 0 else { return nil }
        return launch
    }

    func inspect(id: Int, item: [String: Any]) {
        func reject(_ reason: String) { send(["id": id, "ok": false, "reason": reason]) }
        guard let request = SideDiveInspection(item), request.id == id,
              let context = inspectionSource, let sink = frames, let rect = captureBounds,
              let active = sink.activeSize else { reject("stale_context"); return }
        let logical = context.filter.contentRect
        let density = context.filter.pointPixelScale
        // Match the local control request lifetime. The original network
        // acknowledgement timeout starts only after submitting an image.
        let expires = ContinuousClock.now.advanced(by: .milliseconds(1_500))
        @MainActor func source() -> SideDivePictures.Source? {
            guard ContinuousClock.now < expires, request.generation == generation, request.pid == pid, request.window == window,
                  request.inputRevision == activity.revision, !activity.held, stream != nil, frames === sink,
                  captureBounds == rect, sink.activeSize == active, inspectionSource?.filter === context.filter,
                  logical == context.filter.contentRect, density == context.filter.pointPixelScale,
                  density.isFinite, density > 0, abs(logical.width - rect.width) < 1, abs(logical.height - rect.height) < 1,
                  bounds() == rect, inspectionLaunch(pid) == context.launch,
                  CGPreflightScreenCaptureAccess() else { return nil }
            return sink.sourceForInspection(request.captureTime, revision: request.revision, afterInput: activity.inputAt)
        }
        guard let kind = source() else { reject("stale_context"); return }
        guard kind == .stream, let size = SideDiveInspectionSize.proposed(
            contentSize: logical.size, pointPixelScale: density)?.size,
            size == context.size, size.width > active.width, size.height > active.height else { reject("no_more_detail"); return }
        guard inspectionTask == nil else { reject("inspection_pending"); return }
        let task = Task { @MainActor in
            guard !Task.isCancelled, self.inspectionTask?.id == id else { return }
            defer { if !Task.isCancelled, self.inspectionTask?.id == id { self.inspectionTask = nil } }
            guard source() == .stream else { reject("stale_context"); return }
            let config = SideDiveInspection.configuration(size)
            if self.video != nil { self.videoCadence.configure(config) }
            let after = CMClockGetTime(CMClockGetHostTimeClock())
            let sample = try? await SCScreenshotManager.captureSampleBuffer(contentFilter: context.filter, configuration: config)
            guard !Task.isCancelled, self.inspectionTask?.id == id else { return }
            guard source() == .stream else { reject("stale_context"); return }
            guard let sample, let result = SideDiveInspection.encode(sample, size: size, after: after, ci: self.ci)
            else { reject("capture_failed"); return }
            // Let pending physical-input and cancellation callbacks run before publishing.
            await Task.yield()
            guard !Task.isCancelled, self.inspectionTask?.id == id else { return }
            guard source() == .stream, sink.recordInspection(result.stamp, displayTime: result.displayTime)
            else { reject("stale_context"); return }
            var reply: [String: Any] = ["id": id, "ok": true, "pid": Int(request.pid), "window": Int(request.window),
                "generation": request.generation, "rect": [rect.minX, rect.minY, rect.width, rect.height],
                "time": ProcessInfo.processInfo.systemUptime, "pictureSize": [Int(size.width), Int(size.height)],
                "jpeg": result.jpeg.base64EncodedString()]
            self.activity.add(to: &reply)
            guard sink.addInspectionIfLatest(to: &reply) else { reject("stale_context"); return }
            self.send(reply)
        }
        inspectionTask = (id, task)
    }
}
