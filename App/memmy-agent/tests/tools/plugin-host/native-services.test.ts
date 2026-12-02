import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNativePluginServices } from "../../../src/tools/plugin-host/native-services.js";

const roots: string[] = [], services: ReturnType<typeof createNativePluginServices>[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.shutdown()));
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});
function fixture(options: Parameters<typeof createNativePluginServices>[0] = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "native-plugin-")); roots.push(dataRoot);
  const service = createNativePluginServices({ platform: "win32", osRelease: "10.0.22631", dataRoot, ...options }); services.push(service);
  const invoke = (pluginId: string, name: string, input: Record<string, unknown> = {}) => service.invoke({ pluginId, service: name, input });
  return { service, dataRoot, invoke };
}
describe("identity-bound native plugin services", () => {
  it("exposes the shared event flow on macOS without acquiring Windows legacy primitives", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mac-plugin-events-")); roots.push(root);
    const stream = path.join(root, "events.jsonl"); fs.writeFileSync(stream, "");
    let released = false;
    const f = fixture({ platform: "darwin", osRelease: "23.0.0", toolNames: () => ["read_file", "write_file"],
      permissions: async () => ({ supported: true, accessibility: true, inputMonitoring: true }),
      teachingSource: { acquireEventCapture: async () => ({
        checkpoint: async () => ({ running: !released, complete: true, boundaryConfirmed: true,
          limitations: [], streams: [{ id: "mac-fixture", file: stream, size: fs.statSync(stream).size }] }),
        release: async () => { released = true; },
      }) } });
    const config = await f.invoke("teach-mode", "event-sessions", { action: "configuration" });
    expect(config.supported).toBe(true);
    expect(config.features).toContain("memmy.event-checkpoints/v1");
    expect(config.features).toContain("memmy.teaching-summary/v1");
    expect(config.features).toContain("memmy.teaching-evidence-files/v1");
    const active = await f.invoke("teach-mode", "event-sessions", { action: "start", conversationId: "mac-chat", goal: "Teach a Mac workflow", consent: true });
    fs.appendFileSync(stream, JSON.stringify({ recordType: "human_event", eventType: "mouse_click", sequence: 1,
      timestamp: new Date().toISOString(), application: { name: "Controlled Mac app", bundleId: "test.mac-app" } }) + "\n");
    const ended = await f.invoke("teach-mode", "event-sessions", { action: "stop", conversationId: "mac-chat", session_id: active.id });
    expect(ended).toMatchObject({ state: "ready", eventCount: 1 }); expect(released).toBe(true);
    const request = { pluginId: "teach-mode", service: "event-sessions", input: { action: "evidence-files", conversationId: "mac-chat", session_id: active.id, workspace: root } };
    await expect(f.service.invoke(request)).rejects.toThrow("capture_workspace_unavailable");
    const snapshot = await f.service.invoke(request, { toolNames: [], evidenceWorkspace: root });
    expect(snapshot).toMatchObject({ eventsSha256: ended.eventsSha256, eventCount: 1, eventsPath: expect.any(String) });
    expect(fs.readFileSync(snapshot.eventsPath as string, "utf8")).toContain("mouse_click");
    await expect(f.invoke("teach-mode", "collector", { action: "acquire" })).rejects.toThrow();
  });
  it.each([["ordinary", "teach-mode"], ["teach-mode", "ordinary"]])("selects a source for each start (%s then %s)", async (first, second) => {
    const subscription = () => ({ checkpoint: async () => ({ running: true, limitations: [], streams: [] }), release: async () => {} });
    const teachingSource = { acquireEventCapture: vi.fn(async () => subscription()) };
    const history = { acquireEventCapture: vi.fn(async () => subscription()) };
    const f = fixture({ teachingSource });
    for (const pluginId of [first, second]) {
      const invoke = (input: Record<string, unknown>) => f.service.invoke({ pluginId, service: "event-sessions",
        input: { conversationId: "chat", ...input } }, { history, toolNames: [] });
      const session = await invoke({ action: "start", consent: true, goal: "Demo" });
      const directory = path.join(f.dataRoot, pluginId, "event-sessions", String(session.id));
      expect(fs.existsSync(path.join(directory, "browser-enhancement.jsonl"))).toBe(pluginId === "teach-mode");
      expect(pluginId === "teach-mode" ? teachingSource.acquireEventCapture : history.acquireEventCapture).toHaveBeenCalledTimes(1);
      await invoke({ action: "stop", session_id: session.id });
    }
    expect(history.acquireEventCapture).toHaveBeenCalledTimes(1);
    expect(teachingSource.acquireEventCapture).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["darwin", "22.6.0", "requires macOS 14 or later"],
    ["win32", "10.0.19045", "requires macOS or Windows 11"],
    ["linux", "6.8.0", "requires macOS or Windows 11"],
  ] as const)("rejects recording on %s %s before reading grants or creating a session", async (platform, osRelease, error) => {
    const acquireEventCapture = vi.fn(), permissions = vi.fn();
    const f = fixture({ platform, osRelease, permissions, teachingSource: { acquireEventCapture } });
    expect(await f.invoke("teach-mode", "event-sessions", { action: "configuration" })).toMatchObject({ supported: false });
    await expect(f.invoke("teach-mode", "event-sessions", { action: "start", conversationId: "chat", consent: true, goal: "Demo" }))
      .rejects.toThrow(error);
    expect(permissions).not.toHaveBeenCalled();
    expect(acquireEventCapture).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.dataRoot)).toEqual([]);
  });
  it.each(["accessibility", "inputMonitoring"])("returns the baseline error before capture when %s is missing", async missing => {
    const permissions = vi.fn(async () => ({ supported: true, accessibility: true, inputMonitoring: true, [missing]: false }));
    const acquireEventCapture = vi.fn();
    const f = fixture({ platform: "darwin", osRelease: "23.0.0", permissions, teachingSource: { acquireEventCapture } });
    await expect(f.invoke("teach-mode", "event-sessions", { action: "start", conversationId: "chat", consent: true, goal: "Demo" }))
      .rejects.toThrow(/^capture_permission_required$/);
    expect(permissions.mock.calls).toEqual([[]]);
    expect(acquireEventCapture).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.dataRoot, { recursive: true }).filter(name => String(name).endsWith(".jsonl"))).toEqual([]);
  });
  it.each([
    ["collector", "acquire"], ["collector", "status"], ["collector", "release"],
    ["window-focus", "focus"],
    ...["start", "get", "stop", "pin", "delete", "media"].map(action => ["recording", action]),
  ])("rejects the retired %s service (%s) before allocating capture resources", async (name, action) => {
    const acquireEventCapture = vi.fn(), f = fixture({ teachingSource: { acquireEventCapture } });
    await expect(f.invoke("teach-mode", name!, { action })).rejects.toThrow();
    expect(acquireEventCapture).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.dataRoot)).toEqual([]);
  });
});

it("reclaims a capture owner after its backend heartbeat disappears and keeps an owner that renews", async () => {
  // Only one recording may run at a time, so the two owners are checked one after another.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-owner-timeout-"));
  const stream = path.join(root, "events.jsonl"); fs.writeFileSync(stream, "");
  let now = 0, releases = 0;
  const service = createNativePluginServices({ dataRoot: root, platform: "win32", osRelease: "10.0.22631", now: () => now, leaseTimeoutMs: 30,
    history: { acquireEventCapture: async () => ({ checkpoint: async () => ({ running: true, complete: true, limitations: [], streams: [{ id: "test", file: stream, size: 0 }] }), release: async () => { releases++; } }) } });
  const start = (pluginId: string, conversationId: string) =>
    service.invoke({ pluginId, service: "event-sessions", input: { action: "start", conversationId, goal: "Capture", consent: true } });
  const ownerStatus = (pluginId: string) => service.invoke({ pluginId, service: "event-sessions", input: { action: "owner-status" } });
  try {
    const a = await start("fixture.a", "chat-a");
    await expect(start("fixture.b", "chat-b")).rejects.toThrow("capture_busy");
    now = 40; await service.reconcile();
    expect(releases).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(root, "fixture.a", "event-sessions", String(a.id), "session.json"), "utf8"))).toMatchObject({ state: "failed" });
    expect(await ownerStatus("fixture.a")).toEqual({ busy: false });

    await start("fixture.b", "chat-b");
    now = 65; await ownerStatus("fixture.b");
    now = 80; await service.reconcile();
    expect(releases).toBe(1);
    expect(await ownerStatus("fixture.b")).toEqual({ busy: true });
  } finally { await service.shutdown(); fs.rmSync(root, { recursive: true, force: true }); }
});
