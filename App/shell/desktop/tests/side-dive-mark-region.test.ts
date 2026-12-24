import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Geometry only. Exercise the production rectangle and layer rules without accessing a live display.
it.runIf(process.platform === "darwin")("keeps ink on the visible area of a window", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift"), "utf8");
  const first = source.indexOf("private enum SideDiveMarkRegion {");
  const last = source.indexOf("\n}\n", first);
  expect(first).toBeGreaterThan(0);
  expect(last).toBeGreaterThan(first);
  const swift = `import Foundation
import CoreGraphics
` + source.slice(first, last + 2) + `
@main private enum Checks {
    static func main() {
        let main = CGRect(x: 0, y: 0, width: 1800, height: 1200)
        let other = CGRect(x: -1920, y: -48, width: 1920, height: 1080)
        let movie = CGRect(x: 50, y: 149, width: 704, height: 396)
        let rates = [(bounds: main, hz: 120), (bounds: other, hz: 60)]
        precondition(SideDiveMarkRegion.maximumFPS(movie, screens: rates) == 120)
        precondition(SideDiveMarkRegion.maximumFPS(movie.offsetBy(dx: -1000, dy: 0), screens: rates) == 60)
        precondition(SideDiveMarkRegion.maximumFPS(movie.offsetBy(dx: -100, dy: 0), screens: rates) == nil)
        precondition(SideDiveMarkRegion.maximumFPS(movie.offsetBy(dx: 2000, dy: 0), screens: rates) == nil)
        let dock: Int32 = 41
        func covered(_ r: CGRect, _ k: CGWindowLevelKey?, _ pid: Int32?) -> Bool {
            SideDiveMarkRegion.covers(r, level: k.map { CGWindowLevelForKey($0) }, pid: pid,
                docks: [dock], displays: [main, other])
        }
        for display in [main, other] {
            precondition(!covered(display, .dockWindow, dock))
            precondition(!covered(display, .overlayWindow, 42))
            precondition(!covered(display, .desktopWindow, 42))
            for level in [CGWindowLevelKey.normalWindow, .floatingWindow, .modalPanelWindow,
                          .mainMenuWindow, .popUpMenuWindow, .dockWindow] {
                precondition(covered(display, level, 42))
                precondition(covered(movie, level, dock))
            }
            precondition(covered(display, .normalWindow, dock))
            precondition(covered(display.offsetBy(dx: 1, dy: 0), .dockWindow, dock))
            precondition(covered(display.insetBy(dx: 0, dy: 1), .dockWindow, dock))
            precondition(covered(display, .dockWindow, nil))
            precondition(covered(display, nil, dock))
        }
        let panel = CGRect(x: 125, y: 300, width: 440, height: 120)
        let small = CGRect(x: 310, y: 350, width: 10, height: 20)
        let pieces = SideDiveMarkRegion.subtract(panel, from: [movie])
        precondition(pieces.count == 4)
        precondition(pieces.allSatisfy { movie.contains($0) && $0.intersection(panel).isEmpty })
        precondition(pieces.reduce(CGFloat(0)) { $0 + $1.width * $1.height } == movie.width * movie.height - panel.width * panel.height)
        precondition(SideDiveMarkRegion.subtract(small, from: pieces) == pieces)
        precondition(SideDiveMarkRegion.subtract(main, from: pieces).isEmpty)
        precondition(SideDiveMarkRegion.subtract(other, from: [movie]) == [movie])
        print("visible")
    }
}`;
  const dir = mkdtempSync(join(tmpdir(), "side-dive-mark-region-"));
  try {
    const script = join(dir, "Region.swift");
    const binary = join(dir, "mark-region");
    writeFileSync(script, swift);
    execFileSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6",
      "-parse-as-library", script, "-o", binary], { stdio: "pipe", timeout: 75_000 });
    expect(execFileSync(binary, { encoding: "utf8", timeout: 5_000 }).trim()).toBe("visible");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
