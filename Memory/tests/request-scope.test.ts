import { describe, expect, it, vi } from "vitest";
import {
  interactiveModelSignal, interactiveWorkBudget, RetrievalDeadlineError, withDirectInference, withInteractiveModelRequest
} from "../src/model/request-scope.js";

describe("interactive retrieval scope", () => {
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
