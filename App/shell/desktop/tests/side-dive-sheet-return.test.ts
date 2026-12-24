import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveFocus, verifiedSheetReturn, type Focus, type LiveFocusResult } from "../desktop-tools/native-live-focus.js";

const restore = vi.hoisted(() => vi.fn(async () => false));
vi.mock(
  "../../../memmy-agent/src/tools/computer-use/mac-focus-guard.js",
  async (original) => {
    const guard =
      await original<
        typeof import("../../../memmy-agent/src/tools/computer-use/mac-focus-guard.js")
      >();
    return {
      ...guard,
      restoreNativeFocus: restore,
      nativeFocusSnapshot: () => {
        throw Error("No live snapshot in tests");
      },
    };
  },
);
vi.mock(
  "@memmy/local-api-contracts",
  () => import("../../../backend/local-api-contracts/src/index.js"),
);

const doc: Focus = {
  pid: 410,
  name: "Desk",
  bundleId: "example.desk",
  windowId: 153,
  inputIdle: 12,
  inputSequence: 785,
};
const sheet = { ...doc, windowId: 160 };
function response(extra: Record<string, unknown> = {}): LiveFocusResult {
  return {
    _meta: {
      memmyComputerUse: {
        pid: doc.pid,
        targetWindowID: doc.windowId,
        observationID: "fresh-state",
        relatedWindowIDs: [],
        actionDispatched: true,
        deliveryMethod: "accessibility_action",
        liveDismissedSheet: sheet.windowId,
        ...extra,
      },
    },
  };
}
function simulate(before: Focus, after: Focus, result: LiveFocusResult) {
  const live = new LiveFocus();
  const controller = new AbortController();
  const frames = [before, after, after];
  const sample = vi
    .spyOn(live as unknown as { sample(): Promise<Focus> }, "sample")
    .mockImplementation(async () => {
      const current = frames.shift();
      if (!current) throw Error("Unexpected read");
      return current;
    });
  const invoke = vi.fn(async () => result);
  const run = (tool = "click") =>
    live.guard(doc.bundleId, tool, invoke, undefined, {
      targetWindowId: doc.windowId,
      signal: controller.signal,
      yieldOnUserInput: true,
      maxWaitMs: 1,
    });
  return { live, run, sample, invoke, controller };
}
afterEach(() => {
  vi.restoreAllMocks();
  restore.mockClear();
});

describe("return from the active sheet to its own document", () => {
  it("settles a native press without attempting to restore a dismissed window", async () => {
    const current = response();
    const { run, sample, invoke } = simulate(sheet, doc, current);
    await expect(run()).resolves.toBe(current);
    expect(invoke).toHaveBeenCalledOnce();
    expect(sample).toHaveBeenCalledTimes(2);
    expect(restore).not.toHaveBeenCalled();
  });
  it("preserves ordinary restoration when the native action supplies no dismissal proof", async () => {
    const { run, invoke } = simulate(sheet, doc, response({ liveDismissedSheet: undefined }));
    await expect(run()).rejects.toThrow(/could not restore/);
    expect(restore).toHaveBeenCalledWith(doc.pid, doc.pid, sheet.windowId, doc.windowId);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it("cannot use an earlier closure for the next operation", async () => {
    const { live, run, sample } = simulate(sheet, doc, response());
    await run();
    sample.mockResolvedValueOnce(sheet).mockResolvedValueOnce(doc);
    await expect(
      live.guard(doc.bundleId, "click", async () => response({ liveDismissedSheet: undefined }), undefined, {
        targetWindowId: doc.windowId,
      }),
    ).rejects.toThrow(/could not restore/);
    expect(restore).toHaveBeenCalledOnce();
  });
  it.each([
    "cycle",
    "abort",
    "physical",
    "zero",
    "wrongOwner",
    "wrongPID",
    "differentSheet",
    "keyboard",
  ] as const)("fails closed without replay or activation after %s", async (mode) => {
    const pre = { ...sheet };
    const next = { ...doc };
    if (mode === "physical") next.inputSequence++;
    if (mode === "zero") pre.inputSequence = next.inputSequence = 0;
    if (mode === "wrongOwner") pre.bundleId = "example.owner";
    if (mode === "wrongPID") pre.pid++;
    if (mode === "differentSheet") pre.windowId++;
    const current = response();
    const { run, invoke, controller, live } = simulate(pre, next, current);
    invoke.mockImplementationOnce(async () => {
      if (mode === "cycle") live.close();
      if (mode === "abort") controller.abort();
      return current;
    });
    await expect(run(mode === "keyboard" ? "press_key" : "click")).rejects.toThrow();
    expect(invoke).toHaveBeenCalledOnce();
    expect(restore).not.toHaveBeenCalled();
  });
  it.each([
    { pid: 999 },
    { targetWindowID: 130 },
    { liveDismissedSheet: 999 },
    { actionDispatched: false },
    { noActionDispatched: true },
    { guardDispatch: "uncertain" },
    { noReplay: true },
    { userYield: true },
    { observationID: "" },
    { observationUnavailable: true },
    { stateChanged: true },
    { targetWindowUnavailable: true },
    { deliveryMethod: "app_post_pointer" },
    { liveSheet: {} },
    { liveRevealedWindow: 153 },
    { relatedWindowIDs: [178] },
  ])("rejects inconsistent post-action metadata %o", async (override) => {
    const { run } = simulate(sheet, doc, response(override));
    await expect(run()).rejects.toThrow();
    expect(restore).not.toHaveBeenCalled();
  });
  it("does not grant credit on an absent, unbound, failed or mismatched observation", () => {
    expect(verifiedSheetReturn("click", undefined, doc.windowId, sheet, doc)).toBe(false);
    expect(verifiedSheetReturn("click", { ...response(), isError: true }, doc.windowId, sheet, doc)).toBe(
      false,
    );
    expect(verifiedSheetReturn("click", response(), doc.windowId, sheet, { ...doc, windowId: 0 })).toBe(
      false,
    );
    expect(verifiedSheetReturn("click", response(), doc.windowId, { ...sheet, windowId: 0 }, doc)).toBe(
      false,
    );
    expect(verifiedSheetReturn("click", response(), doc.windowId, doc, doc)).toBe(false);
  });
});
