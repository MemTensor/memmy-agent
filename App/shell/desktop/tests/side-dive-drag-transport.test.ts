import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nativeTask } from "../src/main/side-dive/native.js";
import { NativeControlsService } from "../src/main/native-controls-service.js";
import { nativeExecutableTarget, type ResolvedNativeApp } from "../src/main/native-controls/native-app-resolution.js";

const { worker, native, events } = vi.hoisted(() => ({
  worker: [] as unknown[], native: [] as Record<string, unknown>[], events: [] as string[],
}));
vi.mock("../src/main/desktop-tools-service.js", () => ({
  DesktopToolsService: class {
    constructor(private options: { request(raw: unknown, ctx: unknown): Promise<unknown> }) {}
    async handleRequest(call: { args: Record<string, unknown>; name: string }, ctx: unknown) {
      worker.push(structuredClone(call.args));
      await this.options.request({
        type: "memmate:native-control:request", requestId: "r", operation: "computer-use-call",
        name: call.name, args: { ...call.args, _memmate_sidedive_drag_speed: "fast", _memmate_sidedive_drag_pauses: [9,9] },
      }, ctx);
      return { ok: true, result: { content: [] } };
    }
    dispose() {}
  },
}));
vi.mock("../src/main/native-controls/native-computer-use-client.js", () => ({
  NativeComputerUseClient: class {
    async tools() { return [{ name: "drag", inputSchema: {}, description: "" }]; }
    async invoke(name: string, args: Record<string, unknown>) {
      events.push(name);
      native.push(args);
      return { content: [], _meta: { memmyComputerUse: { actionDispatched: true } } };
    }
    dispose() {}
  },
}));
vi.mock("../src/main/computer-use-agent-restart.js", () => ({
  stopComputerUseAgentsOnExitSync: vi.fn(),
  stopComputerUseAgentForPermissionRestart: vi.fn(),
}));

describe("live drag transport", () => {
  it("uses only the current panel speed after the final system and dispatch checks", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "native-drag-"));
    const employee = { employeeId: "e1", enterpriseId: "n1", serverUrl: "https://test.invalid" };
    const target = {
      ...nativeExecutableTarget(process.execPath),
      app: { appId: "test.example", displayName: "Canvas", platform: "darwin" as const },
    };
    const controls = new NativeControlsService({
      dataRoot: workspace, owner: () => employee, platform: "darwin",
      computerUseBinary: () => process.execPath, runtimeAvailable: () => true,
      validateRequest: async () => { events.push("validate"); },
      approveApp: async () => { events.push("grant"); return "allow-once"; },
    });
    vi.spyOn(controls as unknown as { resolveApplication(query: string): Promise<ResolvedNativeApp> },
      "resolveApplication").mockResolvedValue(target);
    const task = nativeTask({
      controls, workspace, employee, engine: "test", session: "test", current: () => true,
      signal: new AbortController().signal, scale: () => undefined,
      probe: async () => ({ pid: 88, launch: 1, executable: process.execPath, accessibility: true, capture: true }),
    });
    const args = { app: target.app.appId, window_id: 92, observation_id: "obs", from_x: 1, from_y: 2, to_x: 9, to_y: 10 };
    const gate = async () => { events.push("gate"); return true; };
    try {
      await task.invoke("drag", args, gate, undefined, undefined, "balanced");
      expect(events).toEqual(["validate", "gate", "drag"]);
      expect(worker).toEqual([args]);
      expect(native).toEqual([{ ...args, _memmate_sidedive_drag_speed: "balanced" }]);
      const blocked = await task.invoke("drag", args, async () => false, undefined, undefined, "fast");
      expect(blocked.yielded).toBe(true);
      expect(native).toHaveLength(1);
      await task.invoke("drag", args, gate);
      expect(native[1]).toEqual(args);
      await expect(task.invoke("drag", args, undefined, undefined, undefined, "fast")).rejects.toThrow("inactive");
      expect(native).toHaveLength(2);
      await expect(task.invoke("drag", args, async () => { throw Error("stop"); },
        undefined, undefined, "fast")).rejects.toThrow("stop");
      expect(native).toHaveLength(2);
      await task.invoke("drag", args, gate, undefined, undefined, "deliberate");
      expect(native[2]).toEqual({ ...args, _memmate_sidedive_drag_speed: "deliberate" });
      await task.invoke("drag", args, gate, undefined, undefined, "fast", undefined, [30, 40]);
      expect(native[3]).toEqual({ ...args, _memmate_sidedive_drag_speed: "fast", _memmate_sidedive_drag_pauses: [30, 40] });
      await task.invoke("drag", args, gate, undefined, undefined, "balanced");
      expect(native[4]).toEqual({ ...args, _memmate_sidedive_drag_speed: "balanced" });
      expect(worker).toEqual(Array(8).fill(args));
      expect(events).not.toContain('grant');
    } finally {
      task.dispose();
      controls.dispose();
      vi.restoreAllMocks();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
