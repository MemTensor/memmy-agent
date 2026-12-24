import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Exercise the real presentation ledger, pixel comparison and refresh
// transaction. No actual stream, permissions, processes or UI in this binary.
it.runIf(process.platform === "darwin")("binds idle-window pictures and cancels superseded refreshes", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift"), "utf8");
  const fixture = readFileSync(resolve(import.meta.dirname, "fixtures/side-dive-still.swift"), "utf8");
  const part = (start: string, end: string, within = source) => {
    const first = within.indexOf(start);
    const last = within.indexOf(end, first);
    expect(first).toBeGreaterThan(0);
    expect(last).toBeGreaterThan(first);
    return within.slice(first, last);
  };
  // The desktop stream and the single-window refresh both advance a
  // generation. Extract only the cancellation owned by this window.
  const release = part("    private func releaseWindow() {", "\n    }");
  const transaction = part("    private func freshSample(", "    private func sample(id:")
    .replaceAll("CGPreflightScreenCaptureAccess()", "self.granted");
  const swift = fixture
    .replace("// PICTURES", part("private struct SideDivePictures {", "// The MCP agent"))
    .replace("// SINK", part("@MainActor\nprivate final class SideDiveFrames:", "\n}\n") + "\n}\n")
    .replace("// REFRESH", transaction)
    .replace("// CANCEL", part("        generation &+= 1", "        newerPicture = false", release))
    .replace("// PUBLISH", part("                sink.onPicture =", "                sink.stopped ="));
  expect(swift).not.toMatch(/CGPreflight|SCScreenshotManager|SCStream\(|CGWindowList|NSApplication|NSEvent|\.startCapture\(/);
  const dir = mkdtempSync(join(tmpdir(), "side-dive-still-"));
  try {
    const script = join(dir, "Still.swift");
    const binary = join(dir, "still");
    writeFileSync(script, swift);
    execFileSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6", "-O", "-parse-as-library", script, "-o", binary],
      { stdio: "pipe", timeout: 75_000 });
    expect(execFileSync(binary, { encoding: "utf8", timeout: 5_000 }).trim().split("\n"))
      .toEqual(["selection", "detail", "editor", "clock", "unchanged", "invalid", "changed", "renew", "held", "cancel", "live"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

it.runIf(process.platform === "darwin")("selects post-input pixels by presentation time and refreshes a quiet desktop", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift"), "utf8");
  const start = source.indexOf("private enum SideDiveDesktopPresentation {");
  expect(start).toBeGreaterThan(0);
  const policy = source.slice(start, source.indexOf("\n}", start) + 2);
  const dir = mkdtempSync(join(tmpdir(), "side-dive-presentation-"));
  try {
    const script = join(dir, "Presentation.swift");
    writeFileSync(script, policy + `
private typealias Frames = SideDiveDesktopPresentation
let release: Int64 = 42_000
let interval = Frames.periodMs
precondition(Frames.eligible(4, afterInput: 0))
precondition(!Frames.eligible(release - 1, afterInput: release))
precondition(!Frames.eligible(release, afterInput: release))
precondition(!Frames.eligible(release + 4, afterInput: release))
precondition(!Frames.eligible(release + interval - 1, afterInput: release))
precondition(Frames.eligible(release + interval, afterInput: release))
precondition(!Frames.needsStill(now: release + interval, afterInput: release, latest: release + 4))
precondition(Frames.needsStill(now: release + interval * 2, afterInput: release, latest: release + 4))
precondition(Frames.needsStill(now: release + interval * 2, afterInput: release, latest: nil))
precondition(!Frames.needsStill(now: release + interval * 2, afterInput: release, latest: release + interval))
precondition(!Frames.needsStill(now: release, afterInput: 0, latest: nil))
precondition(!Frames.eligible(release + interval, afterInput: release + interval - 1))
print("ready")
`);
    expect(execFileSync("xcrun", ["--sdk", "macosx", "swift", "-swift-version", "6", script],
      { encoding: "utf8", timeout: 60_000 }).trim()).toBe("ready");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 75_000);
