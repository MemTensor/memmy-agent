import Foundation
import CoreMedia
import CoreVideo
@preconcurrency import ScreenCaptureKit

// PICTURES
// SINK

private extension SideDiveFrames {
    func live(_ sample: CMSampleBuffer) { receive(sample, type: .screen) }
    var label: Int64? { captureTime }
}

private func image(_ time: CMTime, tone: Int32 = 0, status: SCFrameStatus? = .complete,
                   width: Int = 144, height: Int = 96, format: OSType = kCVPixelFormatType_32BGRA) -> CMSampleBuffer {
    var pixel: CVPixelBuffer?
    precondition(CVPixelBufferCreate(nil, width, height, format, nil, &pixel) == kCVReturnSuccess)
    let buffer = pixel!
    precondition(CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess)
    memset(CVPixelBufferGetBaseAddress(buffer)!, tone, CVPixelBufferGetBytesPerRow(buffer) * height)
    precondition(CVPixelBufferUnlockBaseAddress(buffer, []) == kCVReturnSuccess)
    var desc: CMVideoFormatDescription?
    precondition(CMVideoFormatDescriptionCreateForImageBuffer(allocator: nil, imageBuffer: buffer,
        formatDescriptionOut: &desc) == noErr)
    var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: time, decodeTimeStamp: .invalid)
    var sample: CMSampleBuffer?
    precondition(CMSampleBufferCreateReadyWithImageBuffer(allocator: nil, imageBuffer: buffer,
        formatDescription: desc!, sampleTiming: &timing, sampleBufferOut: &sample) == noErr)
    if let status {
        let items = CMSampleBufferGetSampleAttachmentsArray(sample!, createIfNecessary: true)!
        let fields = unsafeBitCast(CFArrayGetValueAtIndex(items, 0), to: NSMutableDictionary.self)
        fields[SCStreamFrameInfo.status.rawValue] = status.rawValue
    }
    return sample!
}

@MainActor private final class Window {
    var still: (@MainActor () async throws -> CMSampleBuffer)?
    var refresh: (id: Int, image: Bool, after: Double, deadline: Double, task: Task<Void, Never>)?
    var captureBounds: CGRect? = CGRect(x: -100, y: 50, width: 144, height: 96)
    var currentBounds: CGRect?
    var generation = 2
    var frames: SideDiveFrames? = SideDiveFrames()
    var granted = true
    var activity = (held: false, revision: 3)
    var sends = [Int]()
    var images = [Bool]()
    var shots = 0
    var packets = 0
    var paused: CheckedContinuation<Void, Never>?
    var task: Task<Void, Never>?
    init(_ base: CMTime, _ next: CMTime, block: Bool = false, fail: Bool = false) {
        currentBounds = captureBounds
        let sink = frames!, current = generation
        sink.live(image(base))
        // PUBLISH
        still = { [unowned self] in
            self.shots += 1
            if block { await withCheckedContinuation { self.paused = $0 } }
            if fail { throw CancellationError() }
            return image(next)
        }
    }
    func request(_ id: Int, after: CMTime) {
        freshSample(id: id, image: true, after: after.seconds)
        task = refresh?.task
    }
    func publishPicture() { packets += 1 }
    func bounds() -> CGRect? { currentBounds }
    func sample(id: Int, image: Bool) { sends.append(id); images.append(image) }
    func send(_ value: [String: Any]) { sends.append(value["id"] as! Int); images.append(false) }
    func invalidateWindow() {
        // CANCEL
        frames?.invalidate()
        frames = nil
    }
    func expire() { finishRefresh() }
    // REFRESH
}

// Animate a one-pixel selection edge, then change the contents of a
// small control without moving the edge or changing the frame dimensions.
private func selected(_ time: CMTime, _ rect: CGRect, _ shade: UInt8, control: UInt8) -> CMSampleBuffer {
    let sample = image(time, width: 1280, height: 964)
    let pixel = sample.imageBuffer!
    precondition(CVPixelBufferLockBaseAddress(pixel, []) == kCVReturnSuccess)
    defer { CVPixelBufferUnlockBaseAddress(pixel, []) }
    let start = CVPixelBufferGetBaseAddress(pixel)!
    let stride = CVPixelBufferGetBytesPerRow(pixel)
    let x1 = Int(rect.minX), x2 = Int(rect.maxX), y1 = Int(rect.minY), y2 = Int(rect.maxY)
    for y in y1...y2 {
        let row = start.advanced(by: y * stride).assumingMemoryBound(to: UInt8.self)
        for x in x1...x2 where y == y1 || y == y2 || x == x1 || x == x2 {
            row[4*x] = ((x + y) / 4).isMultiple(of: 2) ? shade : 255 - shade
        }
    }
    for y in 210..<238 {
        let row = start.advanced(by: y * stride).assumingMemoryBound(to: UInt8.self)
        for x in 802..<866 { row[4*x + 1] = control }
    }
    return sample
}

private func editor(_ time: CMTime, caret: Bool, rule: Int) -> CMSampleBuffer {
    let sample = image(time, width: 690, height: 777)
    let pixel = sample.imageBuffer!
    precondition(CVPixelBufferLockBaseAddress(pixel, []) == kCVReturnSuccess)
    defer { CVPixelBufferUnlockBaseAddress(pixel, []) }
    let start = CVPixelBufferGetBaseAddress(pixel)!
    let stride = CVPixelBufferGetBytesPerRow(pixel)
    if caret {
        for y in 150..<387 {
            let row = start.advanced(by: y * stride).assumingMemoryBound(to: UInt8.self)
            for (i, tone) in [UInt8(10), 64, 194, 194, 64, 10].enumerated() {
                row[4*(507+i)] = tone
            }
        }
    }
    // A horizontal, low-contrast line can move while its cell means are
    // nearly unchanged. A full row of actual movement must still count.
    let row = start.advanced(by: rule * stride).assumingMemoryBound(to: UInt8.self)
    for x in 75..<410 { row[4*x + 2] = 94 }
    return sample
}

// Independent channels with a constant RGB sum expose shifts masked by
// averaging, including thin lines and a blinking vertical insertion point.
private func pattern(_ time: CMTime, _ box: CGRect, _ delta: UInt8, alpha: UInt8 = 255) -> CMSampleBuffer {
    let sample = image(time, tone: 128, width: 1280, height: 964)
    let pixel = sample.imageBuffer!
    precondition(CVPixelBufferLockBaseAddress(pixel, []) == kCVReturnSuccess)
    defer { CVPixelBufferUnlockBaseAddress(pixel, []) }
    let start = CVPixelBufferGetBaseAddress(pixel)!
    let stride = CVPixelBufferGetBytesPerRow(pixel)
    for y in Int(box.minY)..<Int(box.maxY) {
        let line = start.advanced(by: y * stride).assumingMemoryBound(to: SIMD4<UInt8>.self)
        for x in Int(box.minX)..<Int(box.maxX) {
            line[x] = SIMD4(128 + delta, 128 - delta, 128, alpha)
        }
    }
    return sample
}

@MainActor private func checkDetails(_ start: CMTime) {
    var tick = 0
    func next() -> CMTime {
        tick += 1
        return start + CMTime(value: Int64(tick), timescale: 100)
    }
    let line = CGRect(x: 380, y: 604, width: 306, height: 1)
    let rule = SideDiveFrames()
    rule.live(pattern(next(), line, 110))
    rule.live(pattern(next(), line, 110, alpha: 0))
    precondition(rule.revision == 1)
    rule.live(pattern(next(), line.offsetBy(dx: 0, dy: 1), 110))
    precondition(rule.revision == 2)

    let editor = SideDiveFrames()
    let caret = CGRect(x: 260, y: 70, width: 2, height: 30)
    editor.live(pattern(next(), caret, 120))
    editor.live(pattern(next(), caret, 0))
    editor.live(pattern(next(), caret, 120))
    precondition(editor.revision == 1)
    editor.live(pattern(next(), caret.offsetBy(dx: 130, dy: 0), 120))
    precondition(editor.revision == 2)

    // Small steps must be measured against the last published colour.
    let panel = SideDiveFrames()
    let button = CGRect(x: 432, y: 96, width: 80, height: 30)
    for level in [0, 1, 4, 9, 14, 21] {
        panel.live(pattern(next(), button, UInt8(level)))
        precondition(panel.revision == 1)
    }
    panel.live(pattern(next(), button, 22))
    precondition(panel.revision == 2)
    panel.live(pattern(next(), button, 23))
    precondition(panel.revision == 2)
    panel.live(pattern(next(), button, 44))
    precondition(panel.revision == 3)
}

@main private enum Test {
    @MainActor static func main() async {
        let clock = CMClockGetTime(CMClockGetHostTimeClock())
        let initial = clock - CMTime(value: 3, timescale: 1)
        let boundary = clock - CMTime(value: 2, timescale: 1)
        let newer = clock - CMTime(value: 1, timescale: 1)
        for edge in [CGRect(x: 404, y: 681, width: 268, height: 157),
                     CGRect(x: 356, y: 426, width: 288, height: 161),
                     CGRect(x: 191, y: 346, width: 340, height: 171)] {
            let selectedWindow = SideDiveFrames()
            selectedWindow.live(selected(initial, edge, 0, control: 0))
            selectedWindow.live(selected(boundary, edge, 255, control: 0))
            precondition(selectedWindow.revision == 1 && selectedWindow.capturedAt == boundary.seconds)
            selectedWindow.live(selected(newer, edge, 255, control: 120))
            precondition(selectedWindow.revision == 2)
            selectedWindow.live(selected(clock, edge, 0, control: 0))
            precondition(selectedWindow.revision == 3)
        }
        print("selection")
        checkDetails(initial)
        print("detail")
        let text = SideDiveFrames()
        text.live(editor(initial, caret: false, rule: 100))
        text.live(editor(boundary, caret: true, rule: 100))
        precondition(text.revision == 1)
        text.live(editor(newer, caret: false, rule: 102))
        precondition(text.revision == 2)
        text.live(editor(clock, caret: true, rule: 102))
        precondition(text.revision == 2)
        print("editor")
        let sink = SideDiveFrames()
        var arrivals = 0, changes = 0
        sink.changed = { _, _ in changes += 1 }
        sink.onPicture = { arrivals += 1 }
        sink.live(image(initial))
        let old = sink.label!
        sink.recordDelivery()
        sink.live(image(boundary, status: .idle))
        sink.live(image(boundary, status: nil))
        sink.acceptStill(image(boundary), after: boundary.seconds)
        precondition(arrivals == 1 && changes == 1 && sink.label == old)
        print("clock")
        sink.acceptStill(image(newer, status: nil), after: boundary.seconds)
        let fresh = sink.label!
        precondition(sink.capturedAt == newer.seconds && fresh > old && arrivals == 2 && changes == 1)
        precondition(sink.accepts(captureTime: old, revision: 1))
        precondition(!sink.accepts(captureTime: fresh, revision: 1))
        sink.recordDelivery()
        precondition(sink.accepts(captureTime: fresh, revision: 1, afterInput: boundary.seconds))
        precondition(!sink.accepts(captureTime: old, revision: 1, afterInput: boundary.seconds))
        print("unchanged")
        for status in [SCFrameStatus.idle, .blank, .suspended, .stopped] {
            sink.acceptStill(image(clock, tone: 255, status: status), after: newer.seconds)
        }
        sink.acceptStill(image(clock, tone: 255, width: 180), after: newer.seconds)
        sink.acceptStill(image(clock, tone: 255, format: kCVPixelFormatType_32ARGB), after: newer.seconds)
        sink.acceptStill(image(clock + CMTime(value: 200, timescale: 1)), after: newer.seconds)
        sink.acceptStill(image(initial, tone: 255), after: newer.seconds)
        precondition(sink.label == fresh && !sink.failed && arrivals == 2)
        print("invalid")
        sink.acceptStill(image(clock, tone: 200), after: newer.seconds)
        precondition(arrivals == 3 && changes == 2 && sink.revision == 2 && sink.capturedAt == clock.seconds)
        print("changed")
        let ok = Window(initial, newer)
        ok.request(1, after: boundary)
        await ok.task?.value
        ok.request(2, after: boundary)
        precondition(ok.shots == 1 && ok.images == [true, true] && ok.sends == [1, 2] && ok.packets == 1)
        let error = Window(initial, newer, fail: true)
        error.request(1, after: boundary)
        await error.task?.value
        precondition(error.shots == 1 && error.images == [false] && error.frames?.capturedAt == initial.seconds)
        print("renew")
        let held = Window(initial, newer)
        held.activity.held = true
        held.request(1, after: boundary)
        held.activity.held = false
        held.granted = false
        held.request(2, after: boundary)
        precondition(held.shots == 0 && held.images == [false, false])
        print("held")
        for cause in 1...5 {
            let test = Window(initial, newer, block: true)
            test.request(1, after: boundary)
            while test.paused == nil { await Task.yield() }
            let original = test.task
            test.request(2, after: boundary)
            switch cause {
            case 1: test.activity.revision += 1
            case 2: test.currentBounds = nil
            case 3: test.granted = false
            case 4: test.invalidateWindow()
            default: test.expire()
            }
            test.paused?.resume()
            await original?.value
            precondition(test.images == [false, false] && test.sends == [2, 1])
            precondition(test.shots == 1 && test.packets == 0)
        }
        print("cancel")
        let live = Window(initial, clock, block: true)
        live.request(1, after: boundary)
        while live.paused == nil { await Task.yield() }
        live.frames!.live(image(newer))
        while live.refresh != nil { await Task.yield() }
        live.paused?.resume()
        await live.task?.value
        precondition(live.packets == 1 && live.sends == [1] && live.images == [true])
        precondition(live.frames?.capturedAt == newer.seconds)
        print("live")
    }
}
