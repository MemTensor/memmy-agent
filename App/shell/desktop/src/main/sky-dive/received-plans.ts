import { ModelError, type Planner, type Request, type StreamItem } from "./model-protocol.js";
import type { Withdraw } from "./app-events.js";

// Match the desktop action stream's bufferingOldest bound. This is a ceiling,
// never an increase to the decoder's record, batch, byte or command limits.
const capacity = 1024;
type PlanStream = AsyncGenerator<StreamItem> & { onWait?: () => (() => void) | undefined };

/**
 * One reader per planning call. It can finish a turn while the session is
 * waiting for review or a native receipt. Only the session may dispatch.
 */
export function receivedPlans(
  plan: Planner,
  request: Request,
  signal: AbortSignal,
  interrupt: (reason: "stop" | "review", packet: StreamItem) => void,
  retired?: Withdraw,
): PlanStream {
  const reader = new AbortController();
  const active = AbortSignal.any([signal, reader.signal]);
  const pending: StreamItem[] = [];
  // A gesture's press, intermediate events and release are one input.
  // Keep just their identities until this reader closes. A withdrawal can
  // still arrive after dequeue while the native host is requesting approval.
  const groups = new Map<string, readonly string[]>();
  const withdrawn = new Set<string>();
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: { error: unknown } | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const discard = () => {
    pending.length = 0;
    notify();
  };
  const malformed = () => {
    // Freeze the queue before awaiting the underlying iterator's return.
    failure = { error: new ModelError("format") };
    discard();
    reader.abort();
    return false;
  };
  const withdraw: Withdraw = ids => {
    if (active.aborted || ended) return;
    const all = new Set(ids);
    for (const id of ids) for (const member of groups.get(id) ?? []) all.add(member);
    for (const id of all) withdrawn.add(id);
    for (let i = pending.length - 1; i >= 0; --i) {
      const { commandID, tokens } = pending[i];
      if (commandID && all.has(commandID)) {
        if (tokens) pending[i] = { tokens };
        else pending.splice(i, 1);
      }
    }
    retired?.(all);
  };
  const admit = (item: StreamItem) => {
    const { commandID: id, groupIDs } = item;
    if (!id) return !groupIDs || malformed();
    if (item.typing) {
      // These are wake-ups for a single insertion, not completed commands.
      // Its writer keeps the latest prefix even while dispatch is blocked.
      if (groups.has(id) || groupIDs) return malformed();
      const last = pending.at(-1);
      return !withdrawn.has(id) && !(last?.typing && last.commandID === id);
    }
    const members = groupIDs ?? [id];
    if (!members.includes(id) || new Set(members).size !== members.length) return malformed();
    const prior = groups.get(id);
    if (prior) {
      if (members.length !== prior.length || members.some((key, i) => key !== prior[i])) return malformed();
      return false;
    }
    if (members.some(key => groups.has(key))) return malformed();
    for (const key of members) groups.set(key, members);
    if (!members.some(key => withdrawn.has(key))) return true;
    if (members.some(key => !withdrawn.has(key))) withdraw(new Set(members));
    return false;
  };
  async function read() {
    try {
      for await (let packet of plan(request, active, withdraw)) {
        if (active.aborted) return;
        // Stop and review cancellation always preempt the FIFO, even when
        // the provider reused an identity from a preceding packet.
        if (packet.cancelled || packet.plan?.steps.some((s) => s.op === "cancelConfirmation")) {
          interrupt(packet.cancelled ? "stop" : "review", packet);
          if (active.aborted) return;
        } else if (!admit(packet)) {
          if (active.aborted) return;
          if (!packet.tokens) continue;
          packet = { tokens: packet.tokens };
        }
        if (pending.length >= capacity) {
          malformed();
          return;
        }
        pending.push(packet);
        notify();
      }
    } catch (error) {
      if (!active.aborted) {
        // An already delivered action may have a real receipt. The consumer
        // finishes that action, then handles the error without replaying it.
        failure = { error };
        discard();
      }
    } finally {
      ended = true;
      notify();
    }
  }
  const stream: PlanStream = consume();
  return stream;
  async function* consume(): AsyncGenerator<StreamItem> {
    signal.throwIfAborted();
    signal.addEventListener("abort", discard, { once: true });
    void read();
    try {
      for (;;) {
        signal.throwIfAborted();
        if (failure) throw failure.error;
        if (pending.length) yield pending.shift()!;
        else if (ended) return;
        else {
          // Arm the owner only when it is actually waiting for the decoder.
          // A buffered command, an in-progress review and native execution
          // must never race an idle deadline. Install wake before the hook
          // because an already visible change can synchronously abort us.
          const ready = new Promise<void>(resolve => { wake = resolve; });
          const release = stream.onWait?.();
          try { await ready; } finally { release?.(); }
        }
      }
    } finally {
      signal.removeEventListener("abort", discard);
      // A planner waiting on I/O must not hold up Stop, replacement or a
      // fresh observation. Never abort a normally drained local turn.
      if (!ended) reader.abort();
      discard();
    }
  }
}
