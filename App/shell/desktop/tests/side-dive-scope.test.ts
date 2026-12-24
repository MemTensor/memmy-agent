import { describe, expect, it, vi } from "vitest";
import { prepareScope, readScope, TaskBrief, type ScopeReader } from "../src/main/side-dive/task-brief.js";

describe("SideDive spoken request boundaries", () => {
  it("accepts a free request without assigning work categories or a list of steps", () => {
    expect(readScope({ recipient: "assistant" })).toEqual({ recipient: "assistant", kind: "direct" });
    expect(readScope({ recipient: "assistant", command: { op: "click" } })).toBeUndefined();
    expect(readScope({ singleInput: "click" })).toBeUndefined();
    expect(readScope({ recipient: "assistant", kind: "compose_with_style" })).toBeUndefined();
  });

  it("keeps arbitrary menu queries advisory and never shortcuts a conditional action", async () => {
    const instruction = "Σβήσε το φως αν είναι αναμμένο";
    const classify = vi.fn<ScopeReader["classify"]>().mockResolvedValue({
      recipient: "assistant", kind: "direct", menuTitles: ["Σβήσε"], singleInput: "click", visualCondition: "αν είναι αναμμένο",
    });
    const brief = new TaskBrief({ classify }, new AbortController().signal, "scope");
    brief.update({ instruction });
    expect(await brief.recipient).toBe("assistant");
    expect(brief.menuTitles).toEqual(["Σβήσε"]);
    expect(brief.visualCondition).toBe("αν είναι αναμμένο");
    expect(brief.verifyAfter).toBeUndefined();
    expect(classify.mock.calls[0][0].instruction).toBe(instruction);
  });

  it("retires an unfinished joint reading and its previous evidence choice together", async () => {
    const prior = [{ request: "Prior", taskID: 2, observations: [], operations: {}, delivered: [], outcome: "completed" }];
    const withHistory = vi.fn<NonNullable<ScopeReader["withHistory"]>>()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ scope: { kind: "direct", recipient: "assistant" }, source: { source: "history", taskID: 2 } });
    const classify = vi.fn<ScopeReader["classify"]>();
    const life = new AbortController();
    const brief = new TaskBrief({ classify, withHistory }, life.signal, "scope");
    brief.update({ instruction: "Original" }, prior);
    const abandoned = brief.evidenceSource;
    expect(abandoned).toBeInstanceOf(Promise);
    brief.update({ instruction: "Earlier please" }, prior);
    expect(await abandoned).toBeUndefined();
    expect(withHistory.mock.calls[0][2].aborted).toBe(true);
    expect(await brief.evidenceSource).toEqual({ source: "history", taskID: 2 });
    expect(await brief.recipient).toBe("assistant");
    brief.update({ instruction: "Earlier please" });
    expect(withHistory).toHaveBeenCalledTimes(2);
    expect(classify).not.toHaveBeenCalled();
  });

  it("shares the read-only preview only with an identical final request", async () => {
    const classify = vi.fn<ScopeReader["classify"]>().mockResolvedValue({
      recipient: "assistant", kind: "direct", singleInput: "move",
    });
    const life = new AbortController();
    const preview = prepareScope(classify, "ひとつ", life.signal);
    const brief = new TaskBrief({ classify }, life.signal, "scope", preview);
    brief.update({ instruction: "ひとつ" });
    expect(await brief.recipient).toBe("assistant");
    expect(brief.verifyAfter).toBe("move");
    expect(classify).toHaveBeenCalledTimes(1);
    classify.mockResolvedValue({ recipient: "other", kind: "direct", singleInput: "move" });
    brief.update({ instruction: "ひとつ", audioReading: "ふたつ" });
    expect(brief.verifyAfter).toBeUndefined();
    expect(await brief.recipient).toBe("other");
    expect(brief.verifyAfter).toBeUndefined();
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("retires stale evidence and resolves outstanding recipients even when a reader does not return", async () => {
    const classify = vi.fn<ScopeReader["classify"]>().mockImplementation(() => new Promise(() => {}));
    const life = new AbortController();
    const brief = new TaskBrief({ classify }, life.signal, "scope");
    brief.update({ instruction: "first" });
    const first = brief.recipient;
    brief.update({ instruction: "second" });
    expect(await first).toBeUndefined();
    expect(classify.mock.calls[0][1].aborted).toBe(true);
    life.abort();
    expect(await brief.recipient).toBeUndefined();
    expect(classify.mock.calls[1][1].aborted).toBe(true);
  });

  it("cancels an obsolete microphone handoff without triggering an extra read", async () => {
    const life = new AbortController();
    const classify = vi.fn<ScopeReader["classify"]>().mockResolvedValue({ recipient: "none", kind: "direct" });
    const preview = prepareScope(classify, "first", life.signal, true);
    const brief = new TaskBrief({ classify }, life.signal, "scope", preview);
    brief.update({ instruction: "withdrawn" });
    preview.start("drag");
    expect(await preview.scope).toBeUndefined();
    expect(await brief.recipient).toBe("none");
    expect(classify).toHaveBeenCalledTimes(1);
    expect(brief.verifyAfter).toBeUndefined();
  });
});
