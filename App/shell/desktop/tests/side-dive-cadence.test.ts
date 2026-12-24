import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Use the real gate with deterministic host times. Never create a stream or inspect a display.
it.runIf(process.platform === "darwin")("paces accepted samples without a queue of missed deadlines", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift"), "utf8");
  const first = source.indexOf("private struct SideDiveVideoCadence {");
  const last = source.indexOf("\n}\n", first);
  expect(first).toBeGreaterThan(0);
  expect(last).toBeGreaterThan(first);
  const implementation = source.slice(first, last + 2).replace("SCStreamConfiguration", "Config");
  const swift = `import CoreMedia
private final class Config {
    var minimumFrameInterval = CMTime.zero
    var queueDepth = 0
}
` + implementation + `
@main private enum Checks {
    static func main() {
        for hz: Int? in [nil, 0, 24, 30, 60, 120, 144] {
            var gate = SideDiveVideoCadence(displayHz: hz)
            let display = max(1, hz ?? 60)
            let target = min(display, 60)
            let config = Config()
            gate.configure(config)
            precondition(config.queueDepth == 8 && gate.fps == target)
            precondition(config.minimumFrameInterval.timescale == 1_000_000)
            let seconds = 0.5 / Double(target)
            precondition(config.minimumFrameInterval == CMTime(seconds: seconds, preferredTimescale: 1_000_000))
            precondition(abs(config.minimumFrameInterval.seconds - seconds) < 0.000001)
            let period = 1.0 / Double(target), early = 0.5 / Double(display)
            precondition(gate.delay(now: 1, arrived: true) == 0)
            let first = 1 + period
            precondition(gate.nextTime == first)
            precondition(gate.delay(now: first - early - 0.00001, arrived: true) > early)
            precondition(gate.delay(now: first - early, arrived: false) > 0)
            precondition(gate.delay(now: first - early, arrived: true) == 0)
            let second = first + period
            precondition(gate.nextTime == second)
            precondition(gate.delay(now: second, arrived: false) == 0)
            precondition(gate.delay(now: 30, arrived: false) == 0)
            precondition(gate.nextTime == (30 - early) + period)
            precondition(gate.delay(now: 30, arrived: false) > 0)
        }
        print("bounded")
    }
}`;
  const dir = mkdtempSync(join(tmpdir(), "side-dive-cadence-"));
  try {
    const script = join(dir, "Cadence.swift");
    const binary = join(dir, "cadence");
    writeFileSync(script, swift);
    execFileSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6",
      "-parse-as-library", script, "-o", binary], { stdio: "pipe", timeout: 75_000 });
    expect(execFileSync(binary, { encoding: "utf8", timeout: 5_000 }).trim()).toBe("bounded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
