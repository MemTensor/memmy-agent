import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionLedger, type ExecutionTicket } from "../src/main/side-dive/execution-ledger.js";

function dispatched(ledger: ExecutionLedger, owner = "first"): ExecutionTicket {
  const ticket = ledger.begin(owner, "click")!;
  expect(ledger.authorize(ticket)).toBe(true);
  return ticket;
}

describe("session execution evidence", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("revokes an interrupted preflight even when the replacement reuses its submission ID", () => {
    const ledger = new ExecutionLedger();
    const stale = ledger.begin("first", "key")!;
    expect(ledger.pending).toBe(true);
    expect(ledger.snapshot()).toEqual([]);
    expect(ledger.begin("second", "type")).toBeUndefined();
    ledger.interrupt("first");
    const next = ledger.begin("first", "key")!;
    expect(ledger.authorize(stale)).toBe(false);
    expect(ledger.settle(stale, { dispatch: "sent" })).toBe(false);
    expect(ledger.authorize(next)).toBe(true);
    expect(ledger.authorize(next)).toBe(false);
    expect(ledger.snapshot()).toEqual([{ id: 2, op: "key", state: "pending" }]);
  });

  it("keeps an interrupted native action exclusive until its own receipt arrives", async () => {
    const ledger = new ExecutionLedger();
    const first = dispatched(ledger);
    ledger.interrupt("another");
    expect(ledger.snapshot()[0].state).toBe("pending");
    ledger.interrupt("first");
    expect(ledger.snapshot()[0].state).toBe("uncertain");
    expect(ledger.pending).toBe(true);
    expect(ledger.authorize(first)).toBe(false);
    expect(ledger.confirm(first)).toBe(false);
    expect(ledger.begin("second", "drag")).toBeUndefined();
    const waiting = ledger.wait(new AbortController().signal);
    expect(ledger.settle(first, { dispatch: "sent" })).toBe(true);
    expect(await waiting).toBe(true);
    const next = dispatched(ledger, "second");
    expect(ledger.settle(first, { dispatch: "not_sent" })).toBe(false);
    expect(ledger.confirm(first)).toBe(true);
    expect(ledger.pending).toBe(true);
    expect(ledger.snapshot("second")).toEqual([{ id: 1, op: "click", state: "confirmed" }]);
    expect(ledger.snapshot("first")).toEqual([{ id: 2, op: "click", state: "pending" }]);
    expect(ledger.settle(next, { dispatch: "not_sent" })).toBe(true);
    expect(ledger.confirm(next)).toBe(false);
    expect(ledger.snapshot()[1].state).toBe("not_sent");
  });

  it("never treats text metadata or delivery as proof, and exports only frozen operation evidence", () => {
    const ledger = new ExecutionLedger();
    expect(ledger.begin("owner", "observe")).toBeUndefined();
    const ticket = ledger.begin("private submission", "type")!;
    ledger.authorize(ticket);
    const receipt = { dispatch: "sent" as const, text_effect: "matched", text: "private draft",
      clipboard: "private clipboard", picture: "data:image/jpeg;base64,private" };
    ledger.settle(ticket, receipt);
    const before = ledger.snapshot();
    expect(before).toEqual([{ id: 1, op: "type", state: "sent" }]);
    expect(Object.isFrozen(before)).toBe(true);
    expect(Object.isFrozen(before[0])).toBe(true);
    expect(ledger.confirm(Symbol("1"))).toBe(false);
    expect(ledger.confirm(ticket)).toBe(true);
    expect(before[0].state).toBe("sent");
    expect(ledger.snapshot()[0].state).toBe("confirmed");
  });

  it.each([undefined, "unreported", "uncertain"] as const)(
    "keeps an inconclusive native completion (%s) distinct from both dispatch and refusal", dispatch => {
      const ledger = new ExecutionLedger();
      const ticket = dispatched(ledger);
      ledger.settle(ticket, dispatch ? { dispatch } : undefined);
      expect(ledger.pending).toBe(false);
      expect(ledger.confirm(ticket)).toBe(false);
      expect(ledger.snapshot()[0].state).toBe("uncertain");
      expect(ledger.authorize(ticket)).toBe(false);
    },
  );

  it("cannot settle an unrelated session even when the public IDs coincide", () => {
    const a = new ExecutionLedger(), b = new ExecutionLedger();
    const ticket = dispatched(a);
    dispatched(b);
    expect(a.snapshot()).toEqual(b.snapshot());
    expect(b.settle(ticket, { dispatch: "sent" })).toBe(false);
    expect(b.pending).toBe(true);
  });

  it("limits history and discards any later effect proof for an evicted ticket", () => {
    const ledger = new ExecutionLedger();
    const first = dispatched(ledger);
    ledger.settle(first, { dispatch: "sent" });
    for (let i = 0; i < 8; i++) ledger.settle(dispatched(ledger), { dispatch: "sent" });
    expect(ledger.snapshot().map(row => row.id)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(ledger.confirm(first)).toBe(false);
  });

  it("times out and cancels individual waits without granting or releasing input", async () => {
    vi.useFakeTimers();
    const ledger = new ExecutionLedger();
    const ticket = dispatched(ledger);
    const a = new AbortController(), b = new AbortController();
    const cancelled = ledger.wait(a.signal);
    const timed = ledger.wait(b.signal, 25);
    const live = ledger.wait(b.signal);
    a.abort();
    expect(await cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(25);
    expect(await timed).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    expect(ledger.begin("second", "key")).toBeUndefined();
    ledger.settle(ticket, { dispatch: "sent" });
    expect(await live).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(await ledger.wait(a.signal)).toBe(false);
  });

  it("forgets a stopped run but keeps its native call exclusive and its late reply hidden", async () => {
    const ledger = new ExecutionLedger();
    const ticket = dispatched(ledger);
    const signal = new AbortController().signal;
    const old = ledger.wait(signal);
    ledger.reset();
    expect(await old).toBe(false);
    expect(ledger.snapshot()).toEqual([]);
    expect(ledger.begin("next", "set")).toBeUndefined();
    const next = ledger.wait(signal);
    ledger.settle(ticket, { dispatch: "sent" });
    expect(await next).toBe(true);
    expect(ledger.confirm(ticket)).toBe(false);
    expect(ledger.snapshot()).toEqual([]);
    dispatched(ledger, "next");
    expect(ledger.snapshot()).toEqual([{ id: 2, op: "click", state: "pending" }]);
  });

  it("invalidates a wake-up racing a reset or another reservation", async () => {
    const ledger = new ExecutionLedger();
    const signal = new AbortController().signal;
    const first = dispatched(ledger);
    const waiting = ledger.wait(signal);
    ledger.settle(first, { dispatch: "sent" });
    ledger.reset();
    expect(await waiting).toBe(false);
    const second = dispatched(ledger);
    const race = ledger.wait(signal);
    ledger.settle(second, { dispatch: "sent" });
    const reserved = ledger.begin("new", "secondary")!;
    expect(await race).toBe(false);
    ledger.reset();
    expect(ledger.authorize(reserved)).toBe(false);
    expect(ledger.pending).toBe(false);
  });

  it("closes permanently, cancelling all pending waits and discarding late receipts", async () => {
    const ledger = new ExecutionLedger();
    const ticket = dispatched(ledger);
    const signal = new AbortController().signal;
    const waiting = ledger.wait(signal);
    ledger.close();
    ledger.reset();
    expect(await waiting).toBe(false);
    expect(await ledger.wait(signal)).toBe(false);
    expect(ledger.settle(ticket, { dispatch: "sent" })).toBe(false);
    expect(ledger.begin("new", "type")).toBeUndefined();
    expect(ledger.snapshot()).toEqual([]);
  });
});
