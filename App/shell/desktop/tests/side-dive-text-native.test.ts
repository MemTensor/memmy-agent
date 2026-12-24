import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { nativeTask } from "../src/main/side-dive/native.js";

const fake = vi.hoisted(() => ({ exposed: [] as unknown[] }));
vi.mock("../src/main/desktop-tools-service.js", () => ({
  DesktopToolsService: class {
    constructor(private options: { request(raw: unknown, ctx: unknown): Promise<unknown> }) {}
    async handleRequest(call: { args: unknown; name: string }, ctx: unknown) {
      const result = await this.options.request({
        type: "memmate:native-control:request", operation: "computer-use-call", name: call.name, args: call.args,
      }, ctx);
      fake.exposed.push(result);
      return { ok: true, result: { content: [] } };
    }
    dispose() {}
  },
}));

it("requires a private matching live write and native dispatch for the same observation", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "live-text-"));
  const initial = { pid: 22, targetWindowID: 43, windowFrame: [20, 50, 640, 400], observationID: "new",
    actionDispatched: true, textEffect: "matched", deliveryMethod: "accessibility_value",
    liveWrittenObservation: "before" };
  let meta: Record<string, unknown> = initial;
  let failed = false;
  const task = nativeTask({
    controls: {
      async handleRuntimeRequest() {
        return { result: { content: [{ type: "text", text: "editor" }], isError: failed, _meta: { memmyComputerUse: meta } } };
      },
    } as unknown as Parameters<typeof nativeTask>[0]["controls"],
    workspace, employee: { employeeId: "1", enterpriseId: "2", serverUrl: "https://local.invalid" },
    engine: "test", session: "test", current: () => true, signal: new AbortController().signal,
    scale: () => undefined, probe: async () => undefined,
  });
  try {
    const args = { app: "fixture", window_id: 43, observation_id: "before", element_index: "4", value: "abc" };
    const ok = { dispatch: "sent", text_effect: "matched" };
    const set = () => task.invoke("set_value", args, async () => true);
    const result = await set();
    expect(result.liveWritten).toBe(true);
    expect(result.receipt).toEqual(ok);
    expect(result.view?.observation).toBe("new");
    expect(JSON.stringify(result.view)).not.toContain("liveWritten");
    const authorizedResponses = fake.exposed.length;
    await expect(task.invoke("set_value", args)).rejects.toThrow("inactive");
    expect(fake.exposed).toHaveLength(authorizedResponses);
    for (const bad of [{ actionDispatched: false }, { targetWindowID: 44 }, { observationID: "before" },
      { liveWrittenObservation: undefined }, { liveWrittenObservation: "other" }, { noReplay: true },
      { noActionDispatched: true }, { userYield: true }, { guardDispatch: "uncertain" },
      { deliveryMethod: "keyboard" }, { deliveryMethod: "clipboard_paste" }, { textEffect: "unconfirmed" }]) {
      meta = { ...initial, ...bad };
      expect((await set()).liveWritten).toBeUndefined();
    }
    for (const bad of [{ liveDispatchTime: { action: "type_text" } }, { actionDispatched: undefined },
      { textEffect: "mismatch" }, { textEffect: undefined }]) {
      meta = { ...initial, ...bad };
      const unconfirmed = await set();
      expect(unconfirmed.liveWritten).toBeUndefined();
      expect(unconfirmed.receipt?.text_effect).not.toBe("matched");
      expect(unconfirmed.receipt?.no_replay).toBe(true);
    }
    meta = initial;
    failed = true;
    expect((await set()).liveWritten).toBeUndefined();
    failed = false;
    for (const deliveryMethod of ["keyboard", "accessibility_selected_text", "accessibility_value", "clipboard_paste"]) {
      meta = { ...initial, deliveryMethod };
      const typed = await task.invoke("type_text", { ...args, text: "abc" }, async () => true);
      expect(typed.liveWritten).toBe(deliveryMethod === "keyboard" ? true : undefined);
    }
    expect(JSON.stringify(fake.exposed)).not.toContain("liveWrittenObservation");
  } finally {
    task.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("encodes the native fallback only if read, without changing the input coordinate space", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "live-pixels-"));
  const encode = vi.fn(() => "data:image/jpeg;base64,AAAA");
  let allowed = true;
  const task = nativeTask({
    controls: {
      async handleRuntimeRequest() {
        return { result: { content: [{ type: "text", text: "editor" },
          { type: "image", mimeType: "image/png", data: "AAAA" }], isError: !allowed,
          _meta: { memmyComputerUse: { pid: 22, targetWindowID: 43,
            windowFrame: [20, 50, 1280, 800], observationID: "test" } } } };
      },
    } as unknown as Parameters<typeof nativeTask>[0]["controls"],
    workspace, employee: { employeeId: "1", enterpriseId: "2", serverUrl: "https://local.invalid" },
    engine: "test", session: "test", current: () => true, signal: new AbortController().signal,
    scale: () => ({ size: [2560, 1600], pictureSize: [1280, 800], get image() { return encode(); } }),
  });
  const read = async () => (await task.invoke("get_app_state", { app: "fixture" })).view;
  try {
    const replaced = (await read())!;
    expect(replaced.imageSize).toEqual([2560, 1600]);
    expect(replaced.pictureSize).toEqual([1280, 800]);
    replaced.image = "live";
    replaced.pictureSize = [960, 600];
    expect(replaced.image).toBe("live");
    expect(replaced.imageSize).toEqual([2560, 1600]);
    expect(replaced.pictureSize).toEqual([960, 600]);
    const fallback = (await read())!;
    expect(encode).not.toHaveBeenCalled();
    expect(fallback.image).toBe("data:image/jpeg;base64,AAAA");
    expect({ ...fallback }.image).toBe(fallback.image);
    expect(encode).toHaveBeenCalledTimes(1);
    fallback.image = undefined;
    expect(fallback.image).toBeUndefined();
    allowed = false;
    expect(await read()).toBeUndefined();
    expect(encode).toHaveBeenCalledTimes(1);
  } finally {
    task.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("keeps current live focus private and ignores stale, malformed or unrelated evidence", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "live-ax-focus-"));
  const frame = [2, 4, 20, 21];
  const control = { role: "AXCheckBox", title: "Preview", press: true, disabled: false };
  const focus = { pid: 22, targetWindowID: 43, observationID: "new", index: "4", role: control.role };
  const base = { pid: 22, targetWindowID: 43, observationID: "new", windowFrame: [2, 3, 640, 400],
    controls: { 4: control }, elementFrames: { 4: frame }, liveFocus: focus };
  let meta: Record<string, unknown> = base;
  let failed = false;
  const task = nativeTask({
    controls: {
      async prepareLiveResolution() {},
      async handleRuntimeRequest() {
        return { result: { content: [{ type: "text", text: "window" }], isError: failed, _meta: { memmyComputerUse: meta } } };
      },
    } as unknown as Parameters<typeof nativeTask>[0]["controls"],
    workspace, employee: { employeeId: "1", enterpriseId: "2", serverUrl: "https://local.invalid" },
    engine: "test", session: "test", current: () => true, signal: new AbortController().signal,
    scale: () => undefined, probe: async () => undefined,
  });
  const args = { app: "fixture", window_id: 43 };
  const read = (window_id = 43) => task.invoke("get_app_state", { ...args, window_id });
  const key = (observation_id = "old") => task.invoke("press_key",
    { ...args, observation_id, key: "space" }, async () => true);
  try {
    const editor = { ...base, controls: { 4: { ...control, role: "AXTextField", press: false } },
      liveFocus: { ...focus, role: "AXTextField" } };
    const field = { pid: 22, observationID: "new", windows: [43, 61], saveNameIndex: "4" };
    meta = { ...editor, liveSheet: field };
    expect((await read()).view?.saveNameIndex).toBe("4");
    expect((await read(11)).view?.saveNameIndex).toBeUndefined();
    for (const change of [
      { pid: 30 }, { observationID: "prior" }, { windows: [43, 61, 63] },
      ...[4, "0", "04", "5", "2500", null, undefined].map(saveNameIndex => ({ saveNameIndex })),
    ]) {
      meta = { ...editor, liveSheet: { ...field, ...change } };
      expect((await read()).view?.saveNameIndex).toBeUndefined();
    }
    for (const change of [
      { controls: base.controls }, { liveFocus: focus }, { liveFocus: undefined }, { elementFrames: {} },
      { controls: { 4: { ...editor.controls[4], disabled: true } } },
    ]) {
      meta = { ...editor, liveSheet: field, ...change };
      expect((await read()).view?.saveNameIndex).toBeUndefined();
    }
    const sheet = { pid: 22, observationID: "new", windows: [43, 61, 78] };
    meta = { ...base, liveSheet: sheet };
    expect((await read()).view?.liveSheet).toEqual(sheet.windows);
    expect((await read(42)).view?.liveSheet).toBeUndefined();
    expect((await task.invoke("get_app_state", { ...args, observation_id: "new" })).view?.liveSheet).toBeUndefined();
    for (const invalid of [
      { pid: 11 }, { observationID: "old" }, { windows: [12, 61] }, { windows: [43, 43] },
      { windows: [43] }, { windows: [43, -1] }, { windows: [43, 0x100000000] },
      { windows: [43, 1, 2, 3, 4, 5] }, { windows: [43, "61"] }, { title: "never-expose" },
    ]) {
      meta = { ...base, liveSheet: { ...sheet, ...invalid } };
      const view = (await read()).view;
      expect(view?.liveSheet).toBeUndefined();
      expect(view?.text).toBe("window");
    }
    meta = base;
    expect((await read()).view?.liveFocus).toEqual({ app: "fixture", ...focus });
    expect((await read(42)).view?.liveFocus).toBeUndefined();
    expect((await task.invoke("get_app_state", { ...args, observation_id: "new" })).view?.liveFocus).toBeUndefined();
    for (const bad of [
      { pid: 7 }, { targetWindowID: 42 }, { observationID: "old" }, { index: "04" }, { index: "5" },
      { index: "2500" }, { role: "AXButton" }, { title: "never-expose" }, { value: "never-expose" },
    ]) {
      meta = { ...base, liveFocus: { ...focus, ...bad } };
      const view = (await read()).view;
      expect(view?.text).toBe("window");
      expect(view?.liveFocus).toBeUndefined();
    }
    for (const role of ["AXSecureTextField", "AXCustomPrivate", "AXMenuItem"]) {
      meta = { ...base, controls: { 4: { ...control, role } }, liveFocus: { ...focus, role } };
      expect((await read()).view?.liveFocus).toBeUndefined();
    }
    for (const patch of [{ controls: {} }, { elementFrames: {} }, { liveFocus: undefined }, { liveFocus: null }]) {
      meta = { ...base, ...patch };
      const view = (await read()).view;
      expect(view?.text).toBe("window");
      expect(view?.liveFocus).toBeUndefined();
    }
    meta = { ...base, actionDispatched: true };
    expect((await key()).view?.liveFocus).toEqual({ app: "fixture", ...focus });
    expect((await key("new")).view?.liveFocus).toBeUndefined();
    for (const actionDispatched of [false, undefined, "true"]) {
      meta = { ...base, actionDispatched };
      expect((await key()).view?.liveFocus).toBeUndefined();
    }
    failed = true;
    expect((await read()).view).toBeUndefined();
    expect(JSON.stringify(fake.exposed)).not.toMatch(/liveSheet|liveFocus|never-expose/);
  } finally {
    task.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});
