import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const compiler = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  const execFile = vi.fn();
  Object.defineProperty(execFile, promisify.custom, { value: compiler.run });
  return { execFile };
});
import { ensureNativeHistoryHelper, historyNativeCommand, physicalRuntimeAsset } from "../../../../src/tools/computer-history/mac/native-helper.js";

test("uses the physical unpacked asset path for Python child processes", () => {
  expect(physicalRuntimeAsset("/Memmy.app/Contents/Resources/app.asar/dist/wechat/connect.py"))
    .toBe("/Memmy.app/Contents/Resources/app.asar.unpacked/dist/wechat/connect.py");
});

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "history-helper-"));
  vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
  compiler.run.mockReset();
  compiler.run.mockImplementation(async (_command: string, args: string[]) => {
    fs.writeFileSync(args[2], "compiled fixture", { mode: 0o755 });
    return { stdout: "", stderr: "" };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

test.runIf(process.platform === "darwin")("History uses the same app-agent socket and binary as Computer Use", async () => {
  const app = path.join(root, "Memmy Computer Use.app");
  const binary = path.join(app, "Contents", "MacOS", "MemmyComputerUse");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "fixture", { mode: 0o755 });
  vi.stubEnv("MEMMY_DEV_COMPUTER_USE_BINARY", binary);
  const command = await historyNativeCommand(path.join(root, "human-recorder.swift"));
  expect(command.binary).toBe(binary);
  expect(command.args).toEqual(["__memmy-history"]);
  expect(command.env?.OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE).toBe(`memmy:${fs.realpathSync(app)}`);
  expect(compiler.run).not.toHaveBeenCalled();
});

test.each(["human-recorder", "app-icon"])("%s resolves the unpacked binary without reading source or invoking Swift", async (name) => {
  const source = path.join(root, "Memmy.app", "Contents", "Resources", "app.asar", "dist", `${name}.swift`);
  const binary = path.join(path.dirname(source).replace("app.asar", "app.asar.unpacked"), "native", process.arch, name);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "native fixture", { mode: 0o755 });
  expect(await ensureNativeHistoryHelper(source, name)).toBe(binary);
  expect(compiler.run).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(root, "home"))).toBe(false);
});

test.each(["app.asar", "app.asar.unpacked"])("a missing %s helper is an installation error and never falls back to Swift", async (archive) => {
  const source = path.join(root, archive, "human-recorder.swift");
  await expect(ensureNativeHistoryHelper(source, "recorder")).rejects.toThrow(/packaged helper.*Reinstall Memmy/);
  expect(compiler.run).not.toHaveBeenCalled();
});

test.runIf(process.platform !== "win32")("a non-executable packaged helper is reported without a compiler fallback", async () => {
  const source = path.join(root, "app.asar", "app-icon.swift");
  const binary = path.join(root, "app.asar.unpacked", "native", process.arch, "app-icon");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "fixture", { mode: 0o644 });
  await expect(ensureNativeHistoryHelper(source, "app-icon")).rejects.toThrow("not executable");
  expect(compiler.run).not.toHaveBeenCalled();
});

test("standalone History compiles the shared recorder in src and its local copy in dist", async () => {
  vi.stubEnv("MEMMY_DEV_COMPUTER_USE_BINARY", "");
  const app = path.join(root, "App");
  const shared = path.join(app, "native-computer-use/apps/OpenComputerUse/Sources/MemmyComputerHistoryKit/HistoryRecorder.swift");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, "shared v1");
  for (const tree of ["src", "dist"]) {
    const directory = path.join(app, "memmy-agent", tree, "tools/computer-history/mac");
    const recorder = path.join(directory, "human-recorder.swift");
    const entry = path.join(directory, "main.swift");
    const stale = path.join(directory, "native", process.arch, "human-recorder");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "old helper", { mode: 0o755 });
    fs.writeFileSync(entry, "entry");
    if (tree === "dist") fs.writeFileSync(recorder, "distributed recorder");
    const implementation = tree === "src" ? shared : recorder;
    const first = await historyNativeCommand(recorder);
    expect(first.managed).toBe(false);
    expect(first.binary).not.toBe(stale);
    expect(compiler.run.mock.lastCall?.[1].slice(3)).toEqual([implementation, entry]);
    fs.writeFileSync(implementation, tree + " v2");
    const second = await historyNativeCommand(recorder);
    expect(second.binary).not.toBe(first.binary);
    fs.writeFileSync(entry, "new entry");
    expect((await historyNativeCommand(recorder)).binary).not.toBe(second.binary);
    fs.unlinkSync(implementation);
    await expect(historyNativeCommand(recorder)).rejects.toThrow(/ENOENT/);
  }
});

test("development builds are cached and invalidated when Swift source changes", async () => {
  const source = path.join(root, "human-recorder.swift");
  fs.writeFileSync(source, "source v1");
  fs.writeFileSync(path.join(root, "main.swift"), "entry");
  const first = await ensureNativeHistoryHelper(source, "recorder");
  expect(fs.readFileSync(first, "utf8")).toBe("compiled fixture");
  expect(await ensureNativeHistoryHelper(source, "recorder")).toBe(first);
  expect(compiler.run).toHaveBeenCalledTimes(1);
  fs.writeFileSync(source, "source v2");
  expect(await ensureNativeHistoryHelper(source, "recorder")).not.toBe(first);
  expect(compiler.run).toHaveBeenCalledTimes(2);
  expect(fs.readdirSync(path.dirname(first)).filter((file) => file.startsWith(".build-"))).toEqual([]);
});

test("a failed development compile leaves no cached binary and can be retried", async () => {
  const source = path.join(root, "app-icon.swift");
  fs.writeFileSync(source, "source");
  compiler.run.mockRejectedValueOnce(new Error("syntax error"));
  await expect(ensureNativeHistoryHelper(source, "app-icon")).rejects.toThrow("syntax error");
  expect(fs.readdirSync(path.join(root, "home", ".memmy", "tools", "app-icon"))).toEqual([]);
  expect(fs.existsSync(await ensureNativeHistoryHelper(source, "app-icon"))).toBe(true);
});
