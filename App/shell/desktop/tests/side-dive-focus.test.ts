import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LiveFocus,
  sameInputBoundary,
  verifiedReveal,
  type Focus,
} from "../desktop-tools/native-live-focus.js";
import { OcuUserYielded } from "../../../memmy-agent/src/tools/computer-use/mac-focus-guard.js";

vi.mock(
  "@memmy/local-api-contracts",
  () => import("../../../backend/local-api-contracts/src/index.js"),
);

const initial: Focus = {
  name: "Desk",
  pid: 410,
  bundleId: "example.desk",
  windowId: 153,
  inputSequence: 785,
  inputIdle: 14,
};
const next = { ...initial, inputIdle: 0.48 };
const sent = {
  actionDispatched: true,
  pid: initial.pid,
  targetWindowID: initial.windowId,
  observationID: "button-2",
  liveButtonObservation: "source-1",
};
const response = (meta = sent) => ({ _meta: { memmyComputerUse: meta } });
const simulate = (...frames: Focus[]) => {
  const live = new LiveFocus();
  const sample = vi
    .spyOn(live as unknown as { sample(): Promise<Focus> }, "sample")
    .mockImplementation(async () => {
      const frame = frames.shift();
      if (!frame) throw new Error("No frame");
      return frame;
    });
  const invoke = vi.fn(async () => response());
  const run = (tool = "click", signal?: AbortSignal) =>
    live.guard(initial.bundleId, tool, invoke, undefined, { targetWindowId: initial.windowId, signal });
  return { live, sample, invoke, run };
};

afterEach(() => vi.restoreAllMocks());

describe("SideDive native foreground input boundaries", () => {
  it("retains the physical input boundary only for a verified button receipt in this window", async () => {
    const { run, invoke } = simulate(initial, next, next, next);
    await run();
    await run();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it.each([
    { inputSequence: 786 },
    { inputSequence: 0 },
    { pid: 411 },
    { windowId: 154 },
    { windowId: 0 },
    { bundleId: "example.other" },
  ])("requires an independent observation after a change %o", async (change) => {
    const changed = { ...initial, ...change };
    expect(sameInputBoundary(initial, changed)).toBe(false);
    const { run, invoke } = simulate(initial, next, changed, changed);
    await run();
    await expect(run()).rejects.toBeInstanceOf(OcuUserYielded);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it.each([
    { actionDispatched: false },
    { pid: 510 },
    { targetWindowID: 154 },
    { observationID: "full-view" },
    { liveButtonObservation: "" },
  ])("rechecks idle time for other receipts %o", async (change) => {
    const { run, invoke } = simulate(initial, next, next);
    invoke.mockResolvedValueOnce(response({ ...sent, ...change }));
    await run();
    await expect(run()).rejects.toThrow(/paused before sending/);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("does not transfer a button's input permission to a keyboard action", async () => {
    const { run, invoke } = simulate(initial, next, next);
    await run();
    await expect(run("press_key")).rejects.toThrow(/paused before sending/);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("forgets the last sequence when the helper closes", async () => {
    const { live, run, invoke } = simulate(initial, next, next);
    await run();
    live.close();
    await expect(run()).rejects.toThrow(/paused before sending/);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("checks cancellation again between reading focus and dispatching", async () => {
    const c = new AbortController();
    const { sample, run, invoke } = simulate();
    sample.mockImplementationOnce(async () => {
      c.abort();
      return initial;
    });
    await expect(run("click", c.signal)).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
  it("refuses a call if the worker shuts down during the focus check", async () => {
    const { live, sample, run, invoke } = simulate(next);
    sample.mockImplementationOnce(async () => {
      live.close();
      return initial;
    });
    await expect(run()).rejects.toBeInstanceOf(OcuUserYielded);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("intentionally revealing the live destination", () => {
  const prior = { ...initial, name: "Source", bundleId: "example.source", pid: 409, windowId: 19 };
  const receipt = { ...sent, liveRevealedWindow: initial.windowId };
  const result = response(receipt);
  it("leaves the revealed window visible after a verified edit", async () => {
    const { invoke, run, sample } = simulate(prior, initial);
    invoke.mockResolvedValueOnce(result);
    await expect(run("set_value")).resolves.toBe(result);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it("requires a successful delivery bound to the exact native PID and window", () => {
    expect(verifiedReveal(result, initial.windowId, initial)).toBe(true);
    for (const override of [
      { pid: prior.pid },
      { targetWindowID: prior.windowId },
      { actionDispatched: false },
      { liveRevealedWindow: prior.windowId },
      { liveRevealedWindow: undefined },
      { guardDispatch: "uncertain" },
      { noActionDispatched: true },
      { userYield: true },
    ]) {
      expect(verifiedReveal(response({ ...receipt, ...override }), initial.windowId, initial)).toBe(false);
    }
    expect(verifiedReveal({ ...result, isError: true }, initial.windowId, initial)).toBe(false);
    expect(verifiedReveal(result, initial.windowId, prior)).toBe(false);
    expect(verifiedReveal(result, undefined, initial)).toBe(false);
  });
  it.each([0, initial.inputSequence + 1])(
    "stops after a physical takeover or loss of input identity (%s)",
    async (inputSequence) => {
      const { run, invoke } = simulate(prior, { ...initial, inputSequence });
      invoke.mockResolvedValueOnce(result);
      await expect(run("type_text")).rejects.toThrow();
      expect(invoke).toHaveBeenCalledOnce();
    },
  );
});

describe("live launcher to an intentionally revealed button target", () => {
  const panel = { ...initial, name: "Panel", bundleId: "example.panel", pid: process.ppid, windowId: 207 };
  const reveal = { ...sent, liveRevealedWindow: initial.windowId };
  const register = (pid = panel.pid, window = panel.windowId) => {
    vi.stubEnv("MEMMATE_SIDE_DIVE_WORKER", "1");
    vi.stubEnv("MEMMATE_SIDE_DIVE_PANEL_PID", String(pid));
    vi.stubEnv("MEMMATE_SIDE_DIVE_PANEL_ID", String(window));
  };
  afterEach(() => vi.unstubAllEnvs());
  it("keeps a continuous verified button sequence when the first press moved focus off the launcher", async () => {
    register();
    const { run, invoke } = simulate(panel, next, next, next, next, next);
    invoke.mockResolvedValueOnce(response(reveal));
    await run();
    await run();
    await run();
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it.each(["unregistered", "other panel", "other process", "ordinary worker", "key", "no button", "no replay", "stale target"])(
    "never carries the launcher input boundary across %s", async condition => {
      if (condition !== "unregistered") register(condition === "other process" ? panel.pid + 1 : panel.pid,
        condition === "other panel" ? 808 : panel.windowId);
      if (condition === "ordinary worker") vi.stubEnv("MEMMATE_SIDE_DIVE_WORKER", "0");
      const extra = condition === "no button" ? { liveButtonObservation: "" } :
        condition === "no replay" ? { noReplay: true } : condition === "stale target" ? { stateChanged: true } : {};
      const { run, invoke } = simulate(panel, next, next);
      invoke.mockResolvedValueOnce(response({ ...reveal, ...extra }));
      await run();
      await expect(run(condition === "key" ? "press_key" : "click")).rejects.toThrow();
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );
  it.each([{ inputSequence: initial.inputSequence + 1 }, { windowId: panel.windowId }, { pid: panel.pid }])(
    "checks for takeover after the reveal (%o)", async change => {
      register();
      const { run, invoke } = simulate(panel, next, { ...next, ...change });
      invoke.mockResolvedValueOnce(response(reveal));
      await run();
      await expect(run()).rejects.toThrow();
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );
});
