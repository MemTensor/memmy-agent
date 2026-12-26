import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  interactiveModelSignal, interactiveWorkBudget, RetrievalDeadlineError, withDirectInference, withInteractiveModelRequest
} from "../src/model/request-scope.js";

describe("interactive retrieval scope", () => {
  beforeEach(() => { vi.stubEnv("MEMMY_INTERACTIVE_RETRIEVAL_TIMEOUT_MS", undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ["12000", 12_000], ["450", 450], ["0", 8_000], ["-1", 8_000],
    ["1.5", 8_000], ["12000ms", 8_000], ["2147483648", 8_000]
  ] as const)("uses the configured ceiling for %s without resetting nested budgets", async (setting, expected) => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.stubEnv("MEMMY_INTERACTIVE_RETRIEVAL_TIMEOUT_MS", setting);
    try {
      await withInteractiveModelRequest(async () => {
        const deadline = Date.now() + expected;
        await vi.advanceTimersByTimeAsync(100);
        await withInteractiveModelRequest(async () => {
          expect(interactiveWorkBudget(30_000).deadlineAt).toBe(deadline);
        });
      }, { timeoutMs: 30_000 });
    } finally { vi.useRealTimers(); }
  });

  it("applies the retrieval deadline only to retrieval work", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      expect(withDirectInference(() => interactiveWorkBudget(30_000))).toEqual({
        signal: undefined, deadlineAt: Date.now() + 30_000
      });
      await withInteractiveModelRequest(async () => {
        expect(interactiveWorkBudget(30_000).deadlineAt).toBe(Date.now() + 1_500);
      }, { timeoutMs: 1_500 });
    } finally { vi.useRealTimers(); }
  });

  it("only shortens the stage limit and charges earlier work to later phases", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      await withInteractiveModelRequest(async () => {
        const signal = interactiveModelSignal();
        expect(interactiveWorkBudget(5_000)).toEqual({ signal, deadlineAt: Date.now() + 5_000 });
        await vi.advanceTimersByTimeAsync(7_920);
        expect(interactiveWorkBudget(5_000)).toEqual({ signal, deadlineAt: Date.now() + 80 });
      });
    } finally { vi.useRealTimers(); }
  });

  it("recovers a lost deadline reason only for cancellation errors", async () => {
    vi.useFakeTimers();
    try {
      for (const failure of [new DOMException("cancelled", "AbortError"), new Error("write failed")]) {
        const pending = withInteractiveModelRequest(async () => {
          await new Promise(resolve => setTimeout(resolve, 20));
          throw failure;
        }, { timeoutMs: 10 }).catch(error => error);
        await vi.advanceTimersByTimeAsync(20);
        if (failure.name === "AbortError") expect(await pending).toBeInstanceOf(RetrievalDeadlineError);
        else expect(await pending).toBe(failure);
      }
    } finally { vi.useRealTimers(); }
  });
});
