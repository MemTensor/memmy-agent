import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { nativeTask } from "../src/main/side-dive/native.js";

const fake = vi.hoisted(() => ({
  exposed: [] as unknown[],
  sent: [] as unknown[],
  override: {} as Record<string, unknown>,
}));
vi.mock("../src/main/desktop-tools-service.js", () => ({
  DesktopToolsService: class {
    constructor(private options: { request(raw: unknown, ctx: unknown): Promise<unknown> }) {}
    async handleRequest(call: { args: Record<string, unknown>; name: string }, ctx: unknown) {
      fake.sent.push(call.args);
      const result = await this.options.request(
        {
          type: "memmate:native-control:request",
          operation: "computer-use-call",
          name: call.name,
          args: { ...call.args, ...fake.override },
        },
        ctx,
      );
      fake.exposed.push(result);
      return { ok: true, result: { content: [] } };
    }
    dispose() {}
  },
}));

it("binds both receipts and keeps all selection fields private, including in a mixed-version client", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "choice-test-"));
  const proof = { source: "first", from: "1", observed: "second", index: "7" };
  const checked = {
    pid: 22,
    targetWindowID: 43,
    observationID: "second",
    windowFrame: [1, 2, 600, 400],
    actionDispatched: true,
    deliveryMethod: "app_post_pointer",
    liveSelection: proof,
    controls: { "7": { title: "chosen", role: "AXImage", disabled: false, press: false } },
    elementFrames: { "7": [10, 20, 40, 40] },
  };
  const copied = {
    pid: 22,
    targetWindowID: 43,
    actionDispatched: true,
    deliveryMethod: "app_post_keyboard",
    liveClipboardGeneration: 402,
    liveFileCopy: true,
  };
  const seen: unknown[] = [];
  let meta: Record<string, unknown> = checked;
  const task = nativeTask({
    controls: {
      async handleRuntimeRequest(_owner: unknown, r: { args: unknown }) {
        seen.push(r.args);
        return { result: { content: [{ type: "text", text: "tree" }], _meta: { memmyComputerUse: meta } } };
      },
    } as unknown as Parameters<typeof nativeTask>[0]["controls"],
    workspace,
    employee: { employeeId: "1", enterpriseId: "2", serverUrl: "https://fixture.invalid" },
    engine: "test",
    session: "test",
    current: () => true,
    signal: new AbortController().signal,
    scale: () => undefined,
    probe: async () => undefined,
  });
  try {
    const args = { app: "fixture", window_id: 43, observation_id: "first", element_index: "1" };
    const c = { ...args, element_index: undefined, observation_id: "second", key: "cmd+c" };
    const file = { kind: "file", targetPID: 22 } as const;
    const click = () =>
      task.invoke("click", args, async () => true, undefined, undefined, undefined, "probe");
    const copy = () => task.invoke("press_key", c, async () => true, undefined, file, undefined, "recheck");
    const badDispatch = [
      { liveSheet: { pid: 22, observationID: "second", windows: [43, 45] } },
      { liveSheet: {} },
      { actionDispatched: false },
      { noActionDispatched: true },
      { noReplay: true },
      { guardDispatch: "uncertain" },
      { userYield: true },
      { targetWindowID: 1 },
      { deliveryMethod: "keyboard" },
    ];
    const first = await click();
    expect(first.liveSelection).toEqual(proof);
    expect(first.view).not.toHaveProperty("liveSelection");
    expect(seen.at(-1)).toEqual({ ...args, _memmate_sidedive_selection: true });
    for (const bad of [
      ...badDispatch,
      { liveSelection: undefined },
      { controls: {} },
      { elementFrames: {} },
      { observationID: "first" },
      ...[{ source: "old" }, { from: "8" }, { index: "9" }, { observed: "before" }, { path: "private" }].map(
        (changes) => ({ liveSelection: { ...proof, ...changes } }),
      ),
    ]) {
      meta = { ...checked, ...bad };
      expect((await click()).liveSelection).toBeUndefined();
    }
    meta = checked;
    expect((await task.invoke("click", args, async () => true)).liveSelection).toBeUndefined();
    expect(seen.at(-1)).toEqual(args);
    meta = { ...checked, actionDispatched: undefined };
    expect((await click()).liveSelection).toBeUndefined();
    meta = copied;
    expect((await copy()).liveClipboardGeneration).toBe(402);
    expect(seen.at(-1)).toEqual({ ...c, _memmate_sidedive_transfer: { kind: "file", selected: true } });
    for (const bad of [
      ...badDispatch,
      { pid: 29 },
      { liveFileCopy: undefined },
      { liveFileCopy: false },
      { liveClipboardGeneration: -1 },
    ]) {
      meta = { ...copied, ...bad };
      expect((await copy()).liveClipboardGeneration).toBeUndefined();
    }
    meta = copied;
    expect(
      (await task.invoke("press_key", c, async () => true, undefined, file)).liveClipboardGeneration,
    ).toBe(402);
    expect(seen.at(-1)).toEqual({ ...c, _memmate_sidedive_transfer: { kind: "file" } });
    for (const key of ["cmd+s", "cmd+v", "cmd+a"])
      await expect(
        task.invoke("press_key", { ...c, key }, async () => true, undefined, file, undefined, "recheck"),
      ).rejects.toThrow();
    fake.override = { observation_id: "stale" };
    const count = seen.length;
    await expect(copy()).rejects.toThrow();
    expect(seen).toHaveLength(count);
    expect(JSON.stringify(fake.exposed)).not.toMatch(
      /liveSelection|liveFileCopy|liveClipboardGeneration|liveSheet/,
    );
    expect(JSON.stringify(fake.sent)).not.toMatch(/_memmate_sidedive_/);
  } finally {
    task.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});
