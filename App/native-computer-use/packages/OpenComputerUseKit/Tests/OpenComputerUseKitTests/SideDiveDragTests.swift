import AppKit
import ApplicationServices
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveDragTests: XCTestCase {
    private let bounds = CGRect(x: -600, y: 40, width: 570, height: 700)
    private let start = CGPoint(x: -520.5, y: 94.5)
    private let bend = CGPoint(x: -270.75, y: 94.5)
    private let end = CGPoint(x: -270.75, y: 400.75)

    func testOnlyLiveTimedPathsAcceptBoundedHolds() throws {
        var args: [String: Any] = ["_memmate_sidedive_drag_pauses": [450, 80]]
        XCTAssertThrowsError(try SideDiveGesture.DragOptions.parse(args, live: true))
        args["_memmate_sidedive_drag_speed"] = "fast"
        XCTAssertEqual(try SideDiveGesture.DragOptions.parse(args, live: true).pauses, [450, 80])
        XCTAssertNil(try SideDiveGesture.DragOptions.parse(args, live: false).pauses)
        for value: Any in [[true, false], [1.3, 0], [1, -1], [2001, 0], [1000, 1001], [0, 0], [10], [5, 0, 6], "9", NSNull()] {
            args["_memmate_sidedive_drag_pauses"] = value
            XCTAssertThrowsError(try SideDiveGesture.DragOptions.parse(args, live: true))
        }
    }

    func testExplicitHoldsAreNotExtraMoveEvents() throws {
        let path = try SideDiveDrag(start: start, targets: [start, bend, bend, end],
                                   speed: .fast, pauses: [40,10,160,20,95])
        var t = 0.0, times = [Double](), guardTimes = [Double]()
        var points = [CGPoint]()
        try path.play(now: { t }, sleep: { t = (t + $0 * 1e9).rounded() },
                      preflight: { guardTimes.append(t / 1e6) }) { point, _ in
            times.append(t / 1e6)
            points.append(point)
        }
        XCTAssertEqual(times, [66,74,82,270,278])
        XCTAssertEqual(points.filter { $0 == bend }.count, 1)
        XCTAssertEqual(points.last, end)
        XCTAssertEqual(t, 373e6)
        XCTAssertEqual(guardTimes.first, 0)
        XCTAssertEqual(guardTimes.last, 373)
        XCTAssertTrue(guardTimes.contains(82))
        XCTAssertTrue(guardTimes.contains(262))
    }

    func testInterruptionWhileStationaryReleasesAtTheLastDeliveredPoint() throws {
        for pause in [[140,0,0], [0,140,0], [0,0,140]] {
            let expected = pause[0] > 0 ? start : (pause[1] > 0 ? bend : end)
            let gesture = SideDiveGesture.DragOptions(via: [bend], speed: .fast, pauses: pause)
            var events = [CGEvent]()
            XCTAssertThrowsError(try InputSimulation.windowDrag(from: start, to: end, id: 19, bounds: bounds,
                options: gesture, live: true, check: {
                    if events.last?.location == expected { throw CancellationError() }
                }, post: { events.append($0) }))
            XCTAssertEqual(events.first?.type, .leftMouseDown)
            XCTAssertEqual(events.last?.type, .leftMouseUp)
            XCTAssertEqual(events.filter { $0.type == .leftMouseUp }.count, 1)
            XCTAssertEqual(events.last?.location, expected)
        }
    }

    func testOnlyLiveHostSetsAValidatedSpeed() throws {
        for speed in ["deliberate","balanced","fast"] {
            let args = ["_memmate_sidedive_drag_speed": speed]
            let parsed = try SideDiveGesture.DragOptions.parse(args, live: true)
            XCTAssertEqual(parsed.speed?.rawValue, speed)
            XCTAssertTrue(parsed.isExtended)
            XCTAssertNil(try SideDiveGesture.DragOptions.parse(args, live: false).speed)
        }
        XCTAssertNil(try SideDiveGesture.DragOptions.parse([:], live: true).speed)
        for value: Any in ["unknown", 0, true, NSNull()] {
            XCTAssertThrowsError(try SideDiveGesture.DragOptions.parse(["_memmate_sidedive_drag_speed": value], live: true))
        }
    }

    func testClockAndCubicProgressMatchPointBasedDuration() throws {
        let x = CGPoint(x: 520, y: 0)
        for (speed, ms) in [(SideDiveDrag.Speed.balanced,100.0), (.deliberate,200.0), (.fast,16.0)] {
            let path = try SideDiveDrag(start: .zero, targets: [.zero, x], speed: speed)
            XCTAssertEqual(path.segments.count, 1)
            var clock = 0.0, total = 0.0
            var times: [Double] = []
            try path.play(now: { clock }, sleep: { clock += ($0 * 1e9).rounded() }) { point, delta in
                let fraction = (clock / 1e6 - 16) / ms
                XCTAssertEqual(point.x, 1 + 519 * fraction * fraction * (3 - 2 * fraction), accuracy: 1e-6)
                XCTAssertEqual(point.y, 0)
                total += delta.width
                XCTAssertEqual(total, point.x.rounded())
                times.append(clock / 1e6)
            }
            XCTAssertEqual(times.first, 16)
            XCTAssertEqual(times.last, ms + 16)
            XCTAssertEqual(times.count, 1 + Int(ceil(ms / 8)))
            XCTAssertEqual(total, 520)
        }
        XCTAssertThrowsError(try SideDiveDrag(start: x, targets: [x,x], speed: .fast))
    }

    func testSlowPreflightConsumesTimeWithoutDroppingBendsOrReplayingOverdueSteps() throws {
        let path = try SideDiveDrag(start: start, targets: [bend, end], speed: .balanced)
        var clock = 0.0
        var points: [CGPoint] = []
        var times: [Double] = []
        var total = CGSize.zero
        try path.play(now: { clock }, sleep: { clock += $0 * 1e9 }) { point, delta in
            times.append(clock)
            points.append(point)
            total.width += delta.width
            total.height += delta.height
            clock += 21e6
        }
        XCTAssertEqual(points.filter { $0 == bend }.count, 1)
        XCTAssertEqual(points.last, end)
        XCTAssertEqual(total.width, (bend.x - start.x).rounded())
        XCTAssertEqual(total.height, (end.y - bend.y).rounded())
        XCTAssertTrue(points.allSatisfy { $0.x == bend.x || $0.y == start.y })
        XCTAssertTrue(zip(times, times.dropFirst()).allSatisfy { $1 - $0 >= 21e6 })
        XCTAssertLessThan(times.count, 13)
        var delayed = 0.0
        var samples: [CGPoint] = []
        let fast = try SideDiveDrag(start: start, targets: [end], speed: .fast)
        try fast.play(now: { delayed }, sleep: { delayed += $0 * 1e9 + 70e6 }) { point, _ in samples.append(point) }
        XCTAssertEqual(samples.count, 3)
        XCTAssertNotEqual(samples[0], end)
        XCTAssertNotEqual(samples[1], end)
        XCTAssertEqual(samples[2], end)
    }

    func testRealWindowEventsHaveBothDeltaPairsAndNeverLeaveThePath() throws {
        for button in [MouseButtonKind.left,.right,.middle] {
            let gesture = SideDiveGesture.DragOptions(via: [bend], button: button, flags: .maskShift, speed: .fast)
            var events: [CGEvent] = []
            var checks = 0
            try InputSimulation.windowDrag(from: start, to: end, id: 19, bounds: bounds,
                                           options: gesture, live: true, check: { checks += 1 },
                                           post: { events.append($0) })
            XCTAssertEqual(events.count, 7)
            XCTAssertEqual(checks, events.count - 1)
            XCTAssertEqual(events.first?.type, button.downEvent)
            XCTAssertEqual(events.last?.type, button.upEvent)
            XCTAssertEqual(events.first?.location, start)
            XCTAssertEqual(events.last?.location, end)
            XCTAssertEqual(events.filter { $0.location == bend }.count, 1)
            XCTAssertTrue(events.allSatisfy { NSEvent(cgEvent: $0)?.windowNumber == 19 && $0.flags.contains(.maskShift) })
            XCTAssertEqual(Set(events.map { $0.getIntegerValueField(.mouseEventNumber) }).count, 1)
            XCTAssertTrue(zip(events,events.dropFirst()).allSatisfy { $0.timestamp <= $1.timestamp })
            var dx: Int64 = 0, dy: Int64 = 0
            for move in events.dropFirst().dropLast() {
                XCTAssertEqual(move.type, button == .left ? .leftMouseDragged :
                               button == .right ? .rightMouseDragged : .otherMouseDragged)
                let x = move.getIntegerValueField(.mouseEventDeltaX)
                let y = move.getIntegerValueField(.mouseEventDeltaY)
                XCTAssertEqual(move.getIntegerValueField(.eventUnacceleratedPointerMovementX), x)
                XCTAssertEqual(move.getIntegerValueField(.eventUnacceleratedPointerMovementY), y)
                XCTAssertEqual(move.getIntegerValueField(.mouseEventButtonNumber), Int64(button.cgButton.rawValue))
                XCTAssertEqual(move.getIntegerValueField(.mouseEventClickState), 1)
                XCTAssertTrue(bounds.contains(move.location))
                dx += x
                dy += y
            }
            XCTAssertEqual(dx, 250)
            XCTAssertEqual(dy, 306)
        }
    }

    func testEveryLiveEdgeRetainsItsPreflightAndInterruptedMouseUp() throws {
        for stop in 1...6 {
            let gesture = SideDiveGesture.DragOptions(via: [bend], speed: .fast)
            var events: [CGEvent] = []
            var checks = 0
            XCTAssertThrowsError(try InputSimulation.windowDrag(from: start, to: end, id: 19, bounds: bounds,
                options: gesture, live: true, check: {
                    checks += 1
                    if checks == stop { throw InputSimulation.UserInputYield(dispatched: false) }
                }, post: { events.append($0) })) { failure in
                    XCTAssertEqual((failure as? InputSimulation.UserInputYield)?.dispatched, stop > 1)
                }
            XCTAssertEqual(checks, stop)
            if stop == 1 { XCTAssertTrue(events.isEmpty); continue }
            XCTAssertEqual(events.first?.type, .leftMouseDown)
            XCTAssertEqual(events.last?.type, .leftMouseUp)
            XCTAssertEqual(events.last?.location, events.dropLast().last?.location)
            XCTAssertEqual(events.filter { $0.type == .leftMouseUp }.count, 1)
            XCTAssertFalse(events.contains { $0.location == end })
        }
        let outside = CGPoint(x: 0, y: -12)
        for targets in [[outside, end],[start], [end, outside]] {
            XCTAssertThrowsError(try InputSimulation.windowDrag(from: start, to: targets.last!, id: 19, bounds: bounds,
                options: .init(via: Array(targets.dropLast()),speed: .fast), live: true,
                check: { XCTFail("invalid preflight") }, post: { _ in XCTFail("invalid gesture escaped") }))
        }
    }

    func testFirstMovementStaysAtOriginThroughSlowChecksAndReversedAxes() throws {
        for speed in [SideDiveDrag.Speed.fast,.balanced,.deliberate] {
            for size in [CGSize(width: -550, height: 121.7), CGSize(width: -17.2, height: -266),
                         CGSize(width: 300.5, height: -300.5), CGSize(width: 0, height: 1.125)] {
                let end = CGPoint(x: start.x + size.width, y: start.y + size.height)
                let drag = try SideDiveDrag(start: start, targets: [end], speed: speed)
                var t = 0.0, pts = [CGPoint]()
                var sum = CGSize.zero
                try drag.play(now: { t }, sleep: { t += 1e9 * $0 + 30e6 }) { p, delta in
                    sum.width += delta.width
                    sum.height += delta.height
                    if pts.isEmpty && max(abs(size.width), abs(size.height)) > 2 {
                        XCTAssertEqual(max(abs(p.x - start.x), abs(p.y - start.y)), 1, accuracy: 1e-6)
                        XCTAssertNotEqual(delta, .zero)
                    }
                    XCTAssertGreaterThan(hypot(p.x-start.x,p.y-start.y), pts.last.map { hypot($0.x-start.x,$0.y-start.y) } ?? 0)
                    pts.append(p)
                    t += 21e6
                }
                XCTAssertEqual(pts.last, end)
                XCTAssertEqual(sum.width,(end.x-start.x).rounded())
                XCTAssertEqual(sum.height,(end.y-start.y).rounded())
            }
        }
    }

    func testOrdinaryGestureIsUnaffectedEvenWithAReservedSpeed() throws {
        var count = 0
        try InputSimulation.windowDrag(from: start, to: CGPoint(x: start.x + 5, y: start.y), id: 19,
                                       bounds: bounds, options: .init(speed: .fast), live: false, check: {},
                                       post: { _ in count += 1 })
        XCTAssertEqual(count, 12)
    }
}
