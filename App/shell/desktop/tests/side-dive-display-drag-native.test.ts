import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Compile the actual command decoder and gesture schedule. No event source,
// capture, Accessibility request or real pointer is involved.
it.runIf(process.platform === "darwin")("paces display drags independently of hit tests, keeping every probe and the drop point", () => {
  const file = resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift");
  const swift = readFileSync(file, "utf8");
  const start = swift.indexOf("private struct SideDiveDesktopDrag {");
  const end = swift.indexOf("private enum SideDiveLauncherKind:", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const source = `
import Foundation
import CoreGraphics
private enum SideDiveGesture {
    enum SystemShortcut { static let ids = [String: Int]() }
}
${swift.slice(start, end)}
private let handoff: [String: Any] = [
    "displayID": 1, "generation": 2, "revision": 3, "inputRevision": 0,
    "action": "key", "key": "left", "panelRevision": 2,
]
precondition(SideDiveDesktopCommand(handoff)?.panelRevision == 2)
for invalid: Any in [0, -1, 3, 4, 1.5, true, "2"] as [Any] {
    var item = handoff
    item["panelRevision"] = invalid
    precondition(SideDiveDesktopCommand(item) == nil)
}
var pointer = handoff
pointer["action"] = "click"
pointer["key"] = nil
pointer["x"] = 10
pointer["y"] = 12
precondition(SideDiveDesktopCommand(pointer) == nil)
private func verify(_ from: CGPoint, _ to: CGPoint, _ speed: String) -> Int {
    let command = SideDiveDesktopCommand([
        "displayID": 1, "generation": 2, "revision": 3, "inputRevision": 0, "action": "drag",
        "x": from.x, "y": from.y, "toX": to.x, "toY": to.y, "speed": speed
    ])!
    let path = SideDiveDesktopDrag(from: command.point!, to: command.destination!, spacing: command.dragSpacing)
    let prior = min(72, max(8, Int(hypot(to.x - from.x, to.y - from.y) / 14)))
    let groups = (1...path.samples).map { path.points(for: $0) }
    precondition(groups.flatMap { $0 } == Array(1...prior))
    let events = groups.map { path.point(at: $0.upperBound) }
    precondition(events.count >= 8 && events.count <= prior)
    precondition(events.last == to)
    var distance = hypot(to.x - from.x, to.y - from.y)
    for point in events {
        let gap = hypot(to.x - point.x, to.y - point.y)
        precondition(gap < distance)
        distance = gap
    }
    return path.samples
}
let from = CGPoint(x: 317.68, y: 438.68)
let to = CGPoint(x: 1111.22, y: 619.17)
let fast = verify(from, to, "fast")
let balanced = verify(from, to, "balanced")
let deliberate = verify(from, to, "deliberate")
precondition((18...22).contains(fast) && fast < balanced && balanced < deliberate)
for speed in ["fast", "balanced", "deliberate"] {
    precondition(verify(.zero, CGPoint(x: 0, y: -1), speed) == 8)
    precondition(verify(CGPoint(x: 5000, y: -40), CGPoint(x: -950, y: -40), speed) == 72)
    for length in 1...200 {
        _ = verify(from, CGPoint(x: from.x - Double(length) * 8.25, y: from.y), speed)
    }
}
let down = ContinuousClock.now
var deadline = down
for _ in 1...fast {
    // Three milliseconds spent on validation must not accumulate as a
    // second, per-sample sleep on top of the nominal interval.
    deadline = SideDiveDesktopDrag.next(deadline, now: deadline + .milliseconds(3))
}
precondition(deadline - down == .milliseconds(10 * fast))
let stalled = deadline + .milliseconds(125)
let resumed = SideDiveDesktopDrag.next(deadline, now: stalled)
precondition(resumed > stalled && resumed <= stalled + .milliseconds(10))
print("valid")
`;
  const dir = mkdtempSync(join(tmpdir(), "side-dive-drag-"));
  try {
    const script = join(dir, "Drag.swift");
    writeFileSync(script, source);
    const out = execFileSync("xcrun", ["--sdk", "macosx", "swift", script],
      { encoding: "utf8", timeout: 60_000, stdio: "pipe" });
    expect(out.trim()).toBe("valid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 75_000);
