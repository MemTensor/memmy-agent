import { isInput, type Receipt, type Step } from "./contract.js";

// A local capability cannot be reconstructed from a model's command ID or
// the sequence number in a snapshot. A new ticket is needed for every write.
export type ExecutionTicket = symbol;
// "point" is an overlay. Only the display executor can request an actual move.
export type ExecutionOperation = Step["op"] | "move" | "open_app";
export type ExecutionEvidence = Readonly<{
  id: number;
  op: ExecutionOperation;
  state: "pending" | "uncertain" | "not_sent" | "sent" | "confirmed";
}>;

type Entry = {
  ticket: ExecutionTicket;
  submissionID: string;
  id: number;
  op: ExecutionOperation;
  state: "reserved" | ExecutionEvidence["state"];
};

// One instance per live session. No command payload, observation, target,
// modifier, native response or continuation is retained here.
export class ExecutionLedger {
  private next = 0;
  private generation = 0;
  private closed = false;
  private active?: Entry;
  private readonly history: Entry[] = [];
  private readonly waiters = new Set<(ready: boolean) => void>();

  get pending(): boolean {
    return !!this.active;
  }

  // A reservation cannot have dispatched input. Once authorize succeeds,
  // even a cancellation must wait for the native handler's final receipt.
  reservedBy(submissionID: string) {
    return this.active?.submissionID === submissionID && this.active.state === "reserved";
  }

  begin(submissionID: string, op: ExecutionOperation): ExecutionTicket | undefined {
    if (this.closed || this.active || !submissionID || (op !== "move" && op !== "open_app" && !isInput({ op }))) return;
    const ticket = Symbol();
    this.active = { ticket, submissionID, op, id: ++this.next, state: "reserved" };
    return ticket;
  }

  // Last synchronous step in the host's pre-input callback, after every
  // application, permission, observation and cancellation check.
  authorize(ticket: ExecutionTicket): boolean {
    const entry = this.active;
    if (!entry || entry.ticket !== ticket || entry.state !== "reserved") return false;
    entry.state = "pending";
    this.history.push(entry);
    if (this.history.length > 8) this.history.shift();
    return true;
  }

  interrupt(submissionID: string): void {
    const entry = this.active;
    if (!entry || entry.submissionID !== submissionID) return;
    if (entry.state === "reserved") {
      this.active = undefined;
      this.notify(true);
    } else {
      // The old native call may still deliver the action after cancellation.
      entry.state = "uncertain";
    }
  }

  // Called at native completion (also on rejection), even when the owner
  // is no longer current. Never reinsert an entry forgotten by reset().
  settle(ticket: ExecutionTicket, receipt?: Receipt): boolean {
    const entry = this.active;
    if (!entry || entry.ticket !== ticket) return false;
    const dispatch = receipt?.dispatch;
    entry.state = dispatch === "sent" || dispatch === "not_sent" ? dispatch : "uncertain";
    this.active = undefined;
    this.notify(true);
    return true;
  }

  // Only the host can supply the ticket after independently checking the
  // effect. Even a native "sent" with text metadata is only a dispatch.
  confirm(ticket: ExecutionTicket): boolean {
    const entry = this.history.find(row => row.ticket === ticket);
    if (entry?.state !== "sent") return false;
    entry.state = "confirmed";
    return true;
  }

  snapshot(excludeSubmissionID?: string): readonly ExecutionEvidence[] {
    const rows: ExecutionEvidence[] = [];
    for (const { id, op, state, submissionID } of this.history) {
      if (submissionID === excludeSubmissionID || state === "reserved") continue;
      rows.push(Object.freeze({ id, op, state }));
    }
    return Object.freeze(rows);
  }

  // Wake-up is only a hint to check the *current* run and acquire a fresh
  // ticket. Neither cancellation nor a timeout can release the active one.
  async wait(signal: AbortSignal, timeoutMs = 1500): Promise<boolean> {
    if (this.closed || signal.aborted) return false;
    if (!this.active) return true;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
    const generation = this.generation;
    const ready = await new Promise<boolean>(resolve => {
      const finish = (ok: boolean) => {
        if (!this.waiters.delete(finish)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(ok);
      };
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, Math.min(timeoutMs, 2_147_483_647));
      this.waiters.add(finish);
      signal.addEventListener("abort", cancel, { once: true });
    });
    return ready && generation === this.generation && !this.pending && !this.closed && !signal.aborted;
  }

  private notify(ready: boolean): void {
    for (const finish of this.waiters) finish(ready);
  }

  reset(): void {
    this.generation++;
    this.history.length = 0;
    if (this.active?.state === "reserved") this.active = undefined;
    this.notify(false);
  }

  close(): void {
    this.closed = true;
    this.active = undefined;
    this.reset();
  }
}
