import { describe, it, expect, vi } from "vitest";
import { LiveSession, NewObservation } from "../src/main/side-dive/live-session.js";
import type { ScreenFeed } from "../src/main/side-dive/watch.js";
import type { Request } from "../src/main/side-dive/model.js";
import { LiveInput } from "../src/main/model-platform/audio-input.js";

const request = (id: string) => ({ submissionID: id } as Request);
function session() {
  const seen: Request[] = [];
  const runtime = new LiveSession({
    feed: {} as ScreenFeed,
    plan: async function* (input) {
      seen.push(input);
      yield { plan: { steps: [{ op: "done", text: "ok" }] } };
    },
  });
  function start(id: string) {
    return runtime.start({ submissionID: id, controller: new AbortController(), revision: 0,
      pending: false, dirty: false, draft: false });
  }
  return { runtime, start, seen };
}
describe("live panel ownership", () => {
  it("retains an in-flight operation across a correction until that exact input settles", async () => {
    const { runtime, start, seen } = session();
    const first = start("a");
    const signal = first.begin();
    const ticket = first.reserve("click")!;
    expect(first.authorize(ticket)).toBe(true);
    runtime.retire(true);
    const second = start("b");
    expect(signal.aborted).toBe(true);
    expect(second.reserve("type")).toBeUndefined();
    const ready = second.settled();
    first.settle(ticket, { receipt: { dispatch: "sent", text_effect: "matched" }, text: "private" });
    expect(await ready).toBe(true);
    const gen = second.begin();
    for await (const _packet of second.decisions(request("b"), gen, vi.fn(), vi.fn())) { /* drain */ }
    expect(seen[0].previousActions).toEqual([{ id: 1, op: "click", state: "sent" }]);
    expect(JSON.stringify(seen[0])).not.toContain("private");
    const next = second.reserve("type")!;
    first.settle(ticket);
    expect(second.authorize(next)).toBe(true);
    runtime.close();
  });
  it("requires native readback for a confirmed edit and clears the handoff on stop", async () => {
    const { runtime, start, seen } = session();
    const first = start("a");
    const ticket = first.reserve("set")!;
    first.authorize(ticket);
    first.settle(ticket, { receipt: { dispatch: "sent", text_effect: "matched" }, liveWritten: true, text: "" });
    runtime.retire(true);
    const second = start("b");
    for await (const _packet of second.decisions(request("b"), second.begin(), vi.fn(), vi.fn())) { /* drain */ }
    expect(seen[0].previousActions?.[0].state).toBe("confirmed");
    runtime.stop();
    const next = start("c");
    for await (const _packet of next.decisions(request("c"), next.begin(), vi.fn(), vi.fn())) { /* drain */ }
    expect(seen[1].previousActions).toBeUndefined();
    runtime.close();
  });
  it("retires one decision without retiring the user's task", async () => {
    const { runtime, start, seen } = session();
    const task = start("a");
    const first = task.begin();
    task.invalidate(new NewObservation());
    expect(first.aborted).toBe(true);
    const next = task.begin();
    for await (const _packet of task.decisions(request("a"), next, vi.fn(), vi.fn())) { /* drain */ }
    expect(seen.length).toBe(1);
    expect(next.aborted).toBe(false);
    const waiting = task.wait();
    runtime.stop();
    await waiting;
    expect(next.aborted).toBe(true);
  });
  it("drops microphone bytes on replacement before the connection opens", async () => {
    let grant!: () => void;
    const opened = new Promise<void>(resolve => { grant = resolve; });
    const send = vi.fn(), cancel = vi.fn();
    const voice = new LiveInput(opened, send, cancel);
    voice.push(Buffer.alloc(1280, 5));
    const id = voice.seal();
    voice.discard();
    grant();
    await opened;
    expect(voice.claim(id)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
