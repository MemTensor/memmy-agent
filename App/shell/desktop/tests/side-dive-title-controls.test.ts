import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Reuse the implementation with synthetic geometry only. Do not query AX.
it.runIf(process.platform === "darwin")("requires the bounds of the actual three title buttons on the same window", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift"), "utf8");
  const start = source.indexOf("private enum SideDiveTitleControls {");
  const end = source.indexOf("\n}\n", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const dir = mkdtempSync(join(tmpdir(), "side-dive-title-controls-"));
  try {
    const program = join(dir, "Title.swift"), exe = join(dir, "Title");
    const body = `
@main private enum Check {
  static func main() {
    let test = SideDiveTitleControls.matches
    for scale in [0.75, 1.0, 1.5, 2.0] {
      for offset in [-1531.0, 0.0, 611.0] {
        let win = CGRect(x: offset, y: -1152, width: 1100, height: 720)
        let bar = CGRect(x: offset + 16, y: -1136, width: 66*scale, height: 20*scale)
        let buttons = [2.0, 25.0, 48.0].map { x in
          CGRect(x: bar.minX+x*scale, y: bar.minY+2*scale, width: 16*scale, height: 16*scale)
        }
        precondition(test(bar, win, buttons))
        precondition(!test(bar, win, Array(buttons.prefix(2))))
        precondition(!test(bar, win, [buttons[0], buttons[0], buttons[1]]))
        precondition(!test(bar.offsetBy(dx: 0, dy: 8*scale), win, buttons))
        precondition(!test(bar.insetBy(dx: -10*scale, dy: 0), win, buttons))
        precondition(!test(bar, win.offsetBy(dx: 30, dy: 0), buttons))
        precondition(!test(win, win, buttons))
      }
    }
    print("verified")
  }
}`;
    writeFileSync(program, "import AppKit\n" + source.slice(start, end + 2) + body);
    execFileSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6",
      "-parse-as-library", program, "-o", exe], { timeout: 30_000 });
    expect(execFileSync(exe, { encoding: "utf8", timeout: 5000 }).trim()).toBe("verified");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
