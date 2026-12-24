import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nativeTask } from "../src/main/side-dive/native.js";

const { worker, responses } = vi.hoisted(() => ({ worker: [] as unknown[], responses: [] as unknown[] }));
vi.mock("../src/main/desktop-tools-service.js", () => ({
  DesktopToolsService: class {
    constructor(private options: { request(raw: unknown, ctx: unknown): Promise<unknown> }) {}
    async handleRequest(call: { args: unknown; name: string }, ctx: unknown) {
      worker.push(call.args);
      // The worker cannot attest to a clipboard transfer.
      responses.push(await this.options.request({
        type: "memmate:native-control:request", operation: "computer-use-call", name: call.name, args: call.args,
      }, ctx));
      return { ok: true, result: { content: [] } };
    }
    dispose() {}
  },
}));

describe("private native clipboard witness", () => {
  it("binds the generation to a verified live keyboard dispatch and the expected pid/window", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "native-transfer-"));
    const seen: unknown[] = [];
    const clock = { action: "press_key", source: "event_post", startUs: 10_020_000, issuedUs: 10_034_567 };
    const initial = { pid: 22, targetWindowID: 43, deliveryMethod: "app_post_keyboard", liveDispatchTime: clock,
      actionDispatched: true, liveClipboardGeneration: 4567 };
    let current: Record<string, unknown> = initial;
    const task = nativeTask({
      controls: {
        async handleRuntimeRequest(_owner: unknown, call: { args: unknown }) {
          seen.push(call.args);
          return { result: { _meta: { memmyComputerUse: current } } };
        },
      } as unknown as Parameters<typeof nativeTask>[0]["controls"],
      workspace, employee: { employeeId: "1", enterpriseId: "2", serverUrl: "https://local.invalid" },
      engine: "test", session: "test", current: () => true, signal: new AbortController().signal,
      scale: () => undefined, probe: async () => undefined,
    });
    try {
      const args = { app: "fixture", key: "cmd+v", window_id: 43, observation_id: "native-id" };
      const guard = { kind: "image", targetPID: 22, generation: 4567 } as const;
      const press = () => task.invoke("press_key", args, async () => true, undefined, guard);
      const out = await press();
      expect(out.liveClipboardGeneration).toBe(4567);
      expect(out.liveDispatchTime).toEqual({ source: "event_post", startUs: clock.startUs, issuedUs: clock.issuedUs });
      expect(JSON.stringify(responses[0])).not.toContain("liveDispatchTime");
      expect(out.receipt).toEqual({ dispatch: "sent" });
      expect(worker[0]).toEqual(args);
      expect(JSON.stringify(responses[0])).not.toContain("liveClipboardGeneration");
      expect(seen[0]).toEqual({ ...args, _memmate_sidedive_transfer: { kind: "image", generation: 4567 } });
      for (const bad of [{ pid: 23 }, { targetWindowID: 44 }, { actionDispatched: false },
        { deliveryMethod: "app_post_pointer" }, { liveClipboardGeneration: 0 }, { liveClipboardGeneration: "4567" }]) {
        current = { ...initial, ...bad };
        expect((await press()).liveClipboardGeneration).toBeUndefined();
      }
      for (const bad of [{ pid: 23 }, { targetWindowID: 44 }, { actionDispatched: false },
        ...[{ action: "click" }, { source: "native_start" }, { source: "unknown" }, { issuedUs: 1 },
          { issuedUs: 12.5 }, { issuedUs: Number.MAX_SAFE_INTEGER + 1 }].map(fields =>
            ({ liveDispatchTime: { ...clock, ...fields } }))]) {
        current = { ...initial, ...bad };
        const sent = await press();
        expect(sent.liveDispatchTime).toBeUndefined();
        // A malformed clock does not certify delivery. A conflicting target,
        // action or dispatch flag must never be accepted as this input.
        if ("pid" in bad || "targetWindowID" in bad || "actionDispatched" in bad ||
            ("liveDispatchTime" in bad && bad.liveDispatchTime.action !== "press_key"))
          expect(sent.receipt?.dispatch).not.toBe("sent");
        else expect(sent.receipt?.dispatch).toBe("sent");
      }
      current = initial;
      const authorizedCalls = seen.length;
      await expect(task.invoke("press_key", args)).rejects.toThrow("inactive");
      expect(seen).toHaveLength(authorizedCalls);
      expect((await task.invoke("press_key", args, async () => true)).liveDispatchTime?.source).toBe("event_post");
      expect(JSON.stringify(responses)).not.toContain("liveDispatchTime");
      expect((await task.invoke("press_key", args, async () => true)).liveClipboardGeneration).toBeUndefined();
      expect(seen.at(-1)).toEqual(args);
      await expect(task.invoke("click", args, async () => true, undefined, guard)).rejects.toThrow("inactive");
      const image = { kind: "image", targetPID: 22, imageRegion: true } as const;
      const copyArgs = { ...args, key: "cmd+c" };
      const copy = await task.invoke("press_key", copyArgs, async () => true, undefined, image);
      expect(copy.liveClipboardGeneration).toBe(4567);
      expect(seen.at(-1)).toEqual({ ...copyArgs, _memmate_sidedive_transfer: { kind: "image", imageRegion: true } });
      expect(worker.at(-1)).toEqual(copyArgs);
      expect(JSON.stringify(responses)).not.toContain("imageRegion");
      const last = seen.length;
      for (const change of [{ key: "cmd+v" }, { key: "cmd+a" }, { duration_ms: 30 }, { system_shortcut: "spotlight" }])
        await expect(task.invoke("press_key", { ...copyArgs, ...change }, async () => true, undefined, image))
          .rejects.toThrow("inactive");
      for (const invalid of [{ ...image, generation: 4567 }, { ...image, kind: "file" as const }])
        await expect(task.invoke("press_key", copyArgs, async () => true, undefined, invalid)).rejects.toThrow("inactive");
      expect(seen).toHaveLength(last);
    } finally {
      task.dispose();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("native transfer boundaries", () => {
  it("imports only a paste veto from an existing or malformed selection, keeping normal observation usable", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "receiver-selection-"));
    let focusedTextRange: unknown;
    const task = nativeTask({
      controls: {
        async prepareLiveResolution() {},
        async handleRuntimeRequest() {
          return { result: { content: [{ type: "text", text: "editor" }], _meta: { memmyComputerUse: {
            pid: 22, targetWindowID: 43, windowFrame: [0, 0, 300, 400], observationID: "seen", focusedTextRange,
          } } } };
        },
      } as unknown as Parameters<typeof nativeTask>[0]["controls"],
      workspace, employee: { employeeId: "1", enterpriseId: "2", serverUrl: "https://local.invalid" },
      engine: "test", session: "test", current: () => true, signal: new AbortController().signal,
      scale: () => undefined, probe: async () => undefined,
    });
    try {
      for (const range of [undefined, { startUTF16: 3, lengthUTF16: 0 }, { startUTF16: 3, lengthUTF16: 2 },
        { startUTF16: -1, lengthUTF16: 0 }, { startUTF16: 3, lengthUTF16: "0" }]) {
        focusedTextRange = range;
        const { view } = await task.invoke("get_app_state", { app: "fixture" });
        expect(view?.text).toBe("editor");
        expect(view).not.toHaveProperty("focusedTextRange");
        expect(view?.unsafePasteSelection).toBe(!range || (range.lengthUTF16 === 0 && range.startUTF16 === 3) ? undefined : true);
      }
    } finally {
      task.dispose();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
