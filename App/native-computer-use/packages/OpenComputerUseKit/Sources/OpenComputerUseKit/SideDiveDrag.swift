import CoreGraphics
import Foundation

// Window-local live drag timing. The pointer overlay uses the same cubic
// interpolation and point-based rates. No system cursor or event posting here.
struct SideDiveDrag {
    enum Speed: String { case deliberate, balanced, fast }
    struct Segment {
        let from: CGPoint
        let to: CGPoint
        let durationNS: Double
        var pauseNS: Double
    }
    static let tickNS = 8_000_000.0
    let segments: [Segment]

    let initialPauseNS: Double

    static func validate(_ pauses: [Int]?, count: Int) throws {
        guard let pauses else { return }
        guard pauses.count == count, (2...130).contains(count),
              pauses.allSatisfy({ (0...2000).contains($0) }),
              (1...2000).contains(pauses.reduce(0, +)) else {
            throw ComputerUseError.invalidArguments("Drag pauses must match the path and total at most two seconds.")
        }
    }

    init(start: CGPoint, targets: [CGPoint], speed: Speed, pauses: [Int]? = nil) throws {
        try Self.validate(pauses, count: targets.count + 1)
        var path = [Segment]()
        var from = start
        var initial = Double(pauses?.first ?? 0) * 1e6
        for (index, to) in targets.enumerated() {
            let pause = Double(pauses?[index + 1] ?? 0) * 1e6
            if to == from {
                if path.isEmpty { initial += pause }
                else { path[path.count - 1].pauseNS += pause }
                continue
            }
            let distance = hypot(to.x - from.x, to.y - from.y)
            guard distance.isFinite, distance < Double(Int32.max) else {
                throw ComputerUseError.invalidArguments("Invalid drag distance.")
            }
            let rate: Double = speed == .balanced ? 5200 : 2600
            let duration = speed == .fast ? 0 : ceil(distance / rate * 1e9)
            // Retain a real dragged edge before the endpoint even in fast
            // mode. These two samples are a delivery floor, not a preference.
            path.append(Segment(from: from, to: to, durationNS: max(duration, 2 * Self.tickNS), pauseNS: pause))
            from = to
        }
        guard !path.isEmpty else {
            throw ComputerUseError.invalidArguments("A drag needs distinct points.")
        }
        segments = path
        initialPauseNS = initial
    }

    func play(now: () -> Double = { Double(DispatchTime.now().uptimeNanoseconds) },
              sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
              preflight: () throws -> Void = {},
              deliver: (CGPoint, CGSize) throws -> Void) throws {
        // A requested pause is part of a held gesture. Keep the same input
        // checks during the pause, even at the destination before mouse-up.
        func hold(_ duration: Double) throws {
            guard duration > 0 else { return }
            let deadline = now() + duration
            while true {
                try Task.checkCancellation()
                try preflight()
                let remaining = deadline - now()
                guard remaining > 0 else { return }
                sleep(min(remaining, Self.tickNS) / 1e9)
            }
        }
        try hold(initialPauseNS)
        // First movement remains at least 16 ms after down. Each later
        // interval accounts for actual delivery time, including the guards.
        for (index, segment) in segments.enumerated() {
            var start = now() + (index == 0 ? Self.tickNS : 0)
            let dx = segment.to.x - segment.from.x
            let dy = segment.to.y - segment.from.y
            var elapsed = 0.0
            var previous = CGSize.zero
            var originFraction = 0.0
            let extent = max(abs(dx), abs(dy))
            if index == 0 && extent > 2 {
                // Some views start selection at the first nonzero dragged
                // sample. Preserve the origin even at maximum pointer speed.
                // This is a real checked move along the requested segment.
                originFraction = 1 / extent
                let firstX = dx * originFraction, firstY = dy * originFraction
                let remaining = start + Self.tickNS - now()
                if remaining > 0 { sleep(remaining / 1e9) }
                previous = CGSize(width: firstX.rounded(), height: firstY.rounded())
                try deliver(CGPoint(x: segment.from.x + firstX, y: segment.from.y + firstY), previous)
                start = now()
            }
            while elapsed < segment.durationNS {
                let due = min(elapsed + Self.tickNS, segment.durationNS)
                let remaining = start + due - now()
                if remaining > 0 { sleep(remaining / 1e9) }
                let actual = max(due, now() - start)
                var next = min(actual, segment.durationNS)
                if elapsed == 0 && next > segment.durationNS / 2 {
                    // A delayed first wakeup must still produce a drag,
                    // without a burst of queued points at the destination.
                    next = segment.durationNS / 2
                    start += actual - next
                }
                let t = next / segment.durationNS
                let progress = originFraction + (1 - originFraction) * (t * t * (3 - 2 * t))
                let x = dx * progress, y = dy * progress
                let point = next == segment.durationNS ? segment.to :
                    CGPoint(x: segment.from.x + x, y: segment.from.y + y)
                // Difference of the two rounded displacements prevents
                // repeated sub-point moves from losing or adding distance.
                let total = CGSize(width: x.rounded(), height: y.rounded())
                let delta = CGSize(width: total.width - previous.width, height: total.height - previous.height)
                try deliver(point, delta)
                elapsed = next
                previous = total
            }
            try hold(segment.pauseNS)
        }
    }

    static func motion(_ event: CGEvent, delta: CGSize) {
        let dx = Int64(delta.width), dy = Int64(delta.height)
        event.setIntegerValueField(.mouseEventDeltaX, value: dx)
        event.setIntegerValueField(.mouseEventDeltaY, value: dy)
        event.setIntegerValueField(.eventUnacceleratedPointerMovementX, value: dx)
        event.setIntegerValueField(.eventUnacceleratedPointerMovementY, value: dy)
    }
}
