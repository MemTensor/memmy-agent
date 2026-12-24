import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Compile only the clock and the label ledger. No AppKit, window, or capture stream.
it.runIf(process.platform === "darwin")("binds precise integer NTP labels across clock boundaries", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift"), "utf8");
  const start = source.indexOf("private struct SideDivePictures {");
  const end = source.indexOf("\n}\n", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const dir = mkdtempSync(join(tmpdir(), "side-dive-ntp-"));
  try {
    const script = join(dir, "Clock.swift");
    const binary = join(dir, "clock");
    const checks = `
@main private enum Check {
    static func main() {
        typealias Pictures = SideDivePictures
        typealias Label = Pictures.Timestamp
        let now = CMTime(value: 10, timescale: 1)
        let cases: [(UInt64, UInt64, Int64)] = [
            (0, 0x83aa7e8000000000, 2_208_988_800_000),
            (1_000_000, 0x83aa7e8000418937, 2_208_988_800_000),
            (1_000_001, 0x83aa7e800041893b, 2_208_988_800_001),
            (123_000_000, 0x83aa7e801f7ced91, 2_208_988_800_122),
            (125_000_000, 0x83aa7e8020000000, 2_208_988_800_125),
            (2_085_978_495_999_999_999, 0xfffffffffffffffb, 4_294_967_295_999),
            (2_085_978_496_000_000_000, 0, 4_294_967_296_000),
            (2_085_978_496_001_000_001, 0x0041893b, 4_294_967_296_001),
        ]
        for (unix, raw, ms) in cases {
            let label = Label(presentation: now, host: now, unixNanoseconds: unix)
            precondition(label?.ntp == raw && label?.milliseconds == ms)
        }
        print("fixed")
        let anchor = CMTime(value: 781_000_000_000_000_000, timescale: 1_000_000_000)
        let before = CMTime(value: anchor.value - 1, timescale: anchor.timescale)
        let unix: UInt64 = 1_774_000_000_123_000_001
        let delayed = Label(presentation: before, host: anchor, unixNanoseconds: unix)!
        let immediate = Label(presentation: anchor, host: anchor, unixNanoseconds: unix)!
        precondition(delayed.milliseconds == 3_982_988_800_122)
        precondition(immediate.milliseconds == delayed.milliseconds + 1)
        let preWrap = Label(presentation: CMTime(value: 79, timescale: 8), host: now,
                            unixNanoseconds: 2_085_978_496_000_000_000)
        precondition(preWrap?.milliseconds == 4_294_967_295_875)
        print("delay")
        var different = now
        different.epoch = 1
        for value: CMTime in [.invalid, .indefinite, .positiveInfinity, different,
                              CMTime(value: -1, timescale: 1), CMTime(value: 11, timescale: 1)] {
            precondition(Label(presentation: value, host: now, unixNanoseconds: unix) == nil)
        }
        precondition(Label(presentation: now, host: .invalid, unixNanoseconds: unix) == nil)
        precondition(Label(presentation: now, host: now, unixNanoseconds: .max) == nil)
        precondition(Label(presentation: .zero, host: now, unixNanoseconds: 1) == nil)
        print("invalid")
        let bound = Label(presentation: now, host: now, unixNanoseconds: 123_000_000)!
        let estimate = Pictures.ntpMilliseconds(capturedAt: 10, now: 10, unixSeconds: 0.123)!
        precondition(estimate == bound.milliseconds + 1)
        var ledger = Pictures()
        ledger.record(captureTime: bound.milliseconds, capturedAt: 10, revision: 1)
        precondition(ledger.accepts(captureTime: bound.milliseconds, revision: 1, currentRevision: 2))
        precondition(!ledger.accepts(captureTime: estimate, revision: 1, currentRevision: 2))
        precondition(!ledger.accepts(captureTime: bound.milliseconds - 1, revision: 1, currentRevision: 2))
        precondition(!ledger.accepts(captureTime: bound.milliseconds, revision: 1, currentRevision: 2, afterInput: 10))
        print("exact")
    }
}
`;
    writeFileSync(script, "import Foundation\nimport CoreMedia\n" + source.slice(start, end + 2) + checks);
    execFileSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6", "-parse-as-library", script, "-o", binary],
      { timeout: 75_000, stdio: "pipe" });
    expect(execFileSync(binary, { encoding: "utf8", timeout: 5_000 }).trim().split("\n"))
      .toEqual(["fixed", "delay", "invalid", "exact"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
