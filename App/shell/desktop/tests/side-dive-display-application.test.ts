import { afterEach, describe, expect, it, vi } from "vitest";
import { installedApplication } from "../src/main/side-dive/display-application.js";
import { displayCommand } from "../src/main/side-dive/display-command.js";
import { receiverSchema } from "../src/main/side-dive/display-input.js";
import { NativeAppResolutionError, resolveSideDiveApp } from "../src/main/native-controls/native-app-resolution.js";

vi.mock("../src/main/native-controls/native-app-resolution.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/main/native-controls/native-app-resolution.js")>(), resolveSideDiveApp: vi.fn(),
}));

const executable = "/Applications/Fixture.app/Contents/MacOS/Fixture";
const app = "org.example.Fixture";
const name = "示例笔记";
const cold = { ok: true, unlaunched: true, app, name, executable };
const running = { ok: true, app, name, executable, pid: 28, launch: 31 };
const resolved = { app: { platform: "darwin" as const, appId: app, displayName: name }, executablePath: executable, fingerprint: "a" };
const resolve = vi.mocked(resolveSideDiveApp);
afterEach(() => { resolve.mockReset(); });

describe("installed application command", () => {
  it.each([name, "Example Notes", "A.B.C", "示例笔记.app"])("preserves the literal name %s", name => {
    expect(displayCommand.parse({ op: "open_app", name })).toEqual({ op: "open_app", name });
  });

  it.each(["", "/", "../item", "a\\b", "file:///tmp/file", "https://example.com", ".x", "-a", "foo\nbar",
    "a\u0000b", "a\u202eb", "x".repeat(257)])("does not pass %j to the resolver", async name => {
    expect(displayCommand.safeParse({ op: "open_app", name }).success).toBe(false);
    expect(await installedApplication("kit", name, new AbortController().signal)).toMatchObject({ ok: false });
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(["path", "app", "executable", "pid", "url", "arguments", "command", "script", "env", "x"])(
    "rejects a model-supplied %s", extra => {
      expect(displayCommand.safeParse({ op: "open_app", name, [extra]: "other" }).success).toBe(false);
    });

  it("uses only the installed bundle and executable even when opening a localized name", async () => {
    resolve.mockResolvedValue(resolved);
    expect(await installedApplication("kit", name, new AbortController().signal)).toEqual({ ok: true, app, executable });
    expect(resolve).toHaveBeenCalledWith("kit", name);
  });

  it.each(["ambiguous", "blocked", "unavailable", "not-found"] as const)("retains %s without fallback", async status => {
    resolve.mockRejectedValue(new NativeAppResolutionError(status));
    expect(await installedApplication("kit", name, new AbortController().signal)).toEqual({
      ok: false, reason: "application_" + status.replace("-", "_"),
    });
    expect(resolve).toHaveBeenCalledOnce();
  });

  it.each(["com.openai.codex", "com.apple.Terminal", "com.googlecode.iterm2", "ai.memtensor.memmate", app])(
    "uses the installed identity for %s regardless of the legacy app list", async appId => {
      resolve.mockResolvedValueOnce({ ...resolved, app: { ...resolved.app, appId } });
      expect(await installedApplication("kit", name, new AbortController().signal)).toEqual({ ok: true, app: appId, executable });
    });

  it("checks cancellation after lookup", async () => {
    const controller = new AbortController();
    resolve.mockImplementationOnce(async () => { controller.abort(); return resolved; });
    expect(await installedApplication("kit", name, controller.signal)).toEqual({ ok: false, reason: "changed" });
  });

  it("accepts omitted JSON fields but never a contradictory running or cold identity", () => {
    for (const target of [cold, running]) expect(receiverSchema.parse(JSON.parse(JSON.stringify(target)))).toEqual(target);
    for (const target of [{ ...cold, pid: 0 }, { ...cold, launch: 7 }, { ...cold, label: "folder" },
      { ...cold, launcherKind: "application" }, { ...running, unlaunched: true }, { ...running, pid: 0 },
      { ...running, launch: undefined }, { ...running, pid: undefined }]) {
      expect(receiverSchema.safeParse(JSON.parse(JSON.stringify(target))).success).toBe(false);
    }
  });
});
