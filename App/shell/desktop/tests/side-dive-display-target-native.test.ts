import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Run both real Swift comparators without looking up or activating any
// application. Strings stand in only for opaque AX identities.
it.runIf(process.platform === "darwin")("compares native display targets and editor marks, never just their bundle", () => {
  const file = resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift");
  const swift = readFileSync(file, "utf8");
  const first = swift.indexOf("private enum SideDiveLauncherKind:");
  const last = swift.indexOf("private struct SideDiveDesktopRefusal:", first);
  expect(first).toBeGreaterThan(0);
  expect(last).toBeGreaterThan(first);
  const source = `
import Foundation
import CryptoKit
private typealias AXUIElement = NSString
${swift.slice(first, last)}
private func target(pid: pid_t = 23, app: String = "test", launch: Double = 123, path: String = "/app",
                    field: NSString = "field", name: String = "Save",
                    role: String = "AXButton", window: NSString = "one") -> SideDiveDesktopTarget {
    var t = SideDiveDesktopTarget(pid: pid, app: app, launch: launch, executable: path, name: app, responder: field,
                                 label: name, launcherKind: nil)
    t.window = window
    t.role = role
    return t
}
private func mark(_ text: String = "draft", _ position: Int = 0, _ length: Int = 0,
                  _ window: NSString = "one", _ t: SideDiveDesktopTarget = target()) -> SideDiveEditorMark {
    SideDiveEditorMark(identity: t, window: window, digest: SHA256.hash(data: Data(text.utf8)),
                      selection: CFRange(location: position, length: length))
}
for changed in [target(pid: 24), target(app: "other"), target(launch: 124), target(path: "/other"),
                target(field: "other"), target(name: "Replace"), target(role: "AXSwitch"), target(window: "two")] {
    precondition(!target().matches(changed))
    precondition(!mark().matches(mark("draft", 0, 0, "one", changed)))
}
// A pointer move is bound to the receiving window and process lifetime.
// A replaced leaf is irrelevant only for this window-level identity.
private func motion(_ id: UInt32?, _ launch: Double = 123) -> SideDiveDesktopTarget {
    var t = SideDiveDesktopTarget(pid: 23, app: "test", launch: launch, executable: "/app", name: "test",
                                 responder: nil, label: nil, launcherKind: nil)
    t.windowID = id
    return t
}
precondition(motion(42).matches(motion(42)))
precondition(!motion(42).matches(motion(43)))
precondition(!motion(42).matches(motion(nil)))
precondition(!motion(42).matches(motion(42, 124)))
precondition(!motion(42).matches(target()))
// A named macOS shortcut belongs to the pictured process instance.
// A panel losing key status must not affect it or relax editor matching.
private let app = SideDiveKeyboardApp(pid: 23, launch: 123)
precondition(app.matches(target()))
precondition(app.matches(target(field: "after-panel-blur")))
precondition(!app.matches(target(pid: 24)))
precondition(!app.matches(target(launch: 124)))
precondition(target().matches(target()))
precondition(mark().matches(mark()))
for changed in [mark(""), mark("draft!"), mark("draft", 1), mark("draft", 0, 1), mark("draft", 0, 0, "two")] {
    precondition(!mark().matches(changed))
}
print("valid")
`;
  const temp = mkdtempSync(join(tmpdir(), "side-dive-match-"));
  try {
    const script = join(temp, "Comparison.swift");
    writeFileSync(script, source);
    const out = execFileSync("xcrun", ["--sdk", "macosx", "swift", script],
      { encoding: "utf8", timeout: 60_000, stdio: "pipe" });
    expect(out.trim()).toBe("valid");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 75_000);
