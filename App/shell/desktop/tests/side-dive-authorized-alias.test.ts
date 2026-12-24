import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { NativeControlsService } from "../src/main/native-controls-service.js";
import { NativeComputerUseClient } from "../src/main/native-controls/native-computer-use-client.js";
import * as resolution from "../src/main/native-controls/native-app-resolution.js";
import { LiveAppBinding } from "../src/main/side-dive/binding.js";
import { nativeTask } from "../src/main/side-dive/native.js";

// Keep the real controls service, resolver binding and native decoder. Only
// replace the worker transport and the OS-side resolution and observation.
vi.mock("../src/main/desktop-tools-service.js", () => ({
  DesktopToolsService: class {
    constructor(private options: { request(raw: unknown, ctx: unknown): Promise<unknown> }) {}
    async handleRequest(call: { args: unknown; name: string }, ctx: unknown) {
      const raw = { type: "memmate:native-control:request", requestId: "read", operation: "computer-use-call",
        name: call.name, args: structuredClone(call.args) };
      const response = await this.options.request(raw, ctx) as { result: unknown };
      return { ok: true, result: response.result };
    }
    dispose() {}
  },
}));

it("binds a localized request to the running bundle without per-app prompts and this exact observation only", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "live-alias-"));
  const employee = { employeeId: "1", enterpriseId: "2", serverUrl: "https://local.invalid" };
  const app = { appId: "com.apple.TextEdit", platform: "darwin" as const, displayName: "文本编辑" };
  const installed = { ...resolution.nativeExecutableTarget(process.execPath), app };
  const approveApp = vi.fn(async () => "allow-once" as const);
  const controls = new NativeControlsService({
    dataRoot: workspace, owner: () => employee, platform: "darwin", computerUseBinary: () => process.execPath,
    runtimeAvailable: () => true, validateRequest: async () => {}, approveApp,
  });
  const meta = { pid: 22, targetWindowID: 43, observationID: "snap", windowFrame: [10, 30, 640, 480] };
  let launch = 1;
  vi.spyOn(resolution, "resolveNativeApp").mockResolvedValue(installed);
  vi.spyOn(NativeComputerUseClient.prototype, "tools").mockResolvedValue([
    { name: "get_app_state", description: "Read", inputSchema: {} },
  ]);
  const invoke = vi.spyOn(NativeComputerUseClient.prototype, "invoke").mockImplementation(async () => ({
    content: [{ type: "text", text: "editor" }], _meta: { memmyComputerUse: { ...meta } },
  }));
  const task = nativeTask({
    controls, workspace, employee, engine: "test", session: "test", current: () => true,
    signal: new AbortController().signal, scale: () => undefined,
    probe: async () => ({ pid: 22, launch, executable: process.execPath, accessibility: true, capture: true }),
  });
  try {
    const owner = { ...employee, sessionId: "ordinary", turnId: "turn" };
    const request = { type: "memmate:native-control:request", requestId: "read",
      operation: "computer-use-call", name: "mcp_memmate_computer_use_get_app_state",
      args: { app: app.appId, window_id: 43 }, live: true, sideDive: true };
    const live = new LiveAppBinding(async () => undefined, () => false);
    const state = vi.spyOn(controls, "getComputerUseSetting");
    state.mockImplementation(async () => { throw Error("ordinary settings required"); });
    await expect(controls.handleRuntimeRequest(owner, request, () => true, undefined, true))
      .rejects.toThrow("ordinary settings required");
    expect(state).toHaveBeenCalledOnce();
    live.markCall(request, owner);
    await expect(controls.handleRuntimeRequest(owner, structuredClone(request), () => true, undefined, true, undefined, live))
      .rejects.toThrow("Invalid live control owner");
    await expect(controls.handleRuntimeRequest({ ...owner }, request, () => true, undefined, true, undefined, live))
      .rejects.toThrow("Invalid live control owner");
    await expect(controls.handleRuntimeRequest(owner, request, () => true, undefined, true, undefined, live))
      .rejects.toThrow("Invalid live control owner");
    expect(invoke).not.toHaveBeenCalled();
    const verify = vi.fn();
    const read = (query = app.displayName) => task.invoke("get_app_state", { app: query, window_id: 43 }, undefined, verify);
    const view = (await read()).view!;
    expect(approveApp).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0][1]).toMatchObject({ app: app.appId });
    expect(verify).toHaveBeenCalledExactlyOnceWith(app.appId, 22);
    expect(view.app).toBe(app.displayName);
    expect(task.attests!(view, app.appId, 22)).toBe(true);
    expect(task.attests!({ ...view }, app.appId, 22)).toBe(false);
    expect(task.attests!(view, "other.bundle", 22)).toBe(false);
    expect(task.attests!(view, app.appId, 23)).toBe(false);
    view.window = 44;
    expect(task.attests!(view, app.appId, 22)).toBe(false);
    view.window = 43;
    view.observation = "other";
    expect(task.attests!(view, app.appId, 22)).toBe(false);
    view.observation = meta.observationID;
    const next = (await read()).view!;
    expect(task.attests!(view, app.appId, 22)).toBe(false);
    expect(task.attests!(next, app.appId, 22)).toBe(true);
    meta.pid = 23;
    expect((await read()).denied).toBe(true);
    expect(task.attests!(next, app.appId, 22)).toBe(false);
    launch++;
    expect((await read("TextEdit")).view).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(state).toHaveBeenCalledOnce();
    expect(approveApp).not.toHaveBeenCalled();
  } finally {
    task.dispose();
    controls.dispose();
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("ties receiver delivery to employee and input ownership, independently of workplace windows", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "live-identity-"));
  const employee = { employeeId: "1", enterpriseId: "2", serverUrl: "https://local.invalid" };
  const owner = { ...employee, sessionId: "panel", turnId: "input" };
  let login = employee, workflow = 1;
  const revision = vi.fn(() => workflow);
  const validateRequest = vi.fn(async () => { workflow++; });
  const controls = new NativeControlsService({
    dataRoot: workspace, owner: () => login, platform: "darwin", computerUseBinary: () => process.execPath,
    protectedSurfaceRevision: revision, runtimeAvailable: () => true, validateRequest,
  });
  const target = { ok: true, app: "local.mock", name: "Fixture", executable: process.execPath, pid: process.pid, launch: 3 } as const;
  const execute = vi.fn(async () => "sent");
  const life = new AbortController();
  const send = () => controls.withSideDiveReceiver(owner, target, () => true, life.signal, execute);
  try {
    expect(await send()).toBe("sent");
    expect(validateRequest).toHaveBeenCalledTimes(2);
    expect(revision).not.toHaveBeenCalled();
    validateRequest.mockImplementationOnce(async () => { login = { ...employee, employeeId: "different" }; });
    await expect(send()).rejects.toThrow("user changed");
    login = employee;
    life.abort();
    await expect(send()).rejects.toThrow();
    expect(execute).toHaveBeenCalledOnce();
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
