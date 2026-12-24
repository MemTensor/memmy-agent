import { employeeChat } from "./managed-model-fixture.js";

import { describe, it, expect, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import { type Request } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";

const request: Request = {
  instruction: "Read the test page", preferences: defaults, submissionID: "t",
  guideOnly: false, en: true, conversation: [],
};
const answer = { op: "done", text: "OK" };
const content = JSON.stringify(answer);
const frame = (data: unknown) => "data: " + JSON.stringify(data) + "\n\n";
const first = frame({ choices: [{ delta: { content }, finish_reason: null }] });
const terminal = (reason: string) => frame({ choices: [{ delta: {}, finish_reason: reason }] });
const done = "data: [DONE]\n\n";
const sse = (wire: string) => new Response(wire, { headers: { "Content-Type": "text/event-stream" } });
const json = (finish_reason?: string) => Response.json({ choices: [{ message: { content }, finish_reason }] });

function fixture(response: () => Response) {
  const send = vi.fn(async () => response());
  const plan = planner(employeeChat(send));
  const seen: unknown[] = [];
  const withdraw = vi.fn();
  const read = async () => {
    for await (const item of plan(request, new AbortController().signal, withdraw))
      if (item.plan) seen.push(...item.plan.steps);
  };
  return { send, read, seen, withdraw };
}

describe("model end versus a complete command", () => {
  it.each([
    ["DONE only", () => sse(first + done)],
    ["CR separators", () => sse((first + done).replaceAll("\n", "\r"))],
    ["empty event between records", () => sse(first + "event: error\n\n" + done)],
    ["stop with usage", () => sse(first + terminal("stop") + frame({ choices: [], usage: { total_tokens: 2 } }) + done)],
    ["stop without a trailing separator", () => sse(first + terminal("stop").trimEnd())],
    ["message_stop", () => sse(first + frame({ type: "message_stop" }))],
    ["message_stop event", () => sse(first + "event: message_stop\n" + frame({}))],
    ["JSON without optional metadata", () => json()],
    ["JSON with stop", () => json("stop")],
  ] as const)("preserves %s", async (_, response) => {
    const f = fixture(response);
    await f.read();
    expect(f.seen).toEqual([answer]);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each([
    ["bare EOF", ""],
    ["EOF after usage", frame({ choices: [], usage: { total_tokens: 2 } })],
    ["length and DONE", terminal("length") + done],
    ["content filter after stop", terminal("stop") + terminal("content_filter") + done],
    ["provider error", frame({ type: "error", message: "fixture" }) + done],
    ["extra content after stop", terminal("stop") + first + done],
    ["error event without error property", "event: error\n" + frame({ message: "fixture" }) + done],
    ["interrupted after stop", terminal("stop") + frame({ error: { code: "MODEL_STREAM_INTERRUPTED" } }) + done],
  ])("does not accept %s as completion after an early answer", async (_, tail) => {
    const f = fixture(() => sse(first + tail));
    await expect(f.read()).rejects.toMatchObject({ reason: "connection" });
    expect(f.seen).toEqual([answer]);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("does not deliver a JSON error envelope that also contains an answer", async () => {
    const f = fixture(() => Response.json({ error: { code: "interrupted" }, choices: [{ message: { content } }] }));
    await expect(f.read()).rejects.toMatchObject({ reason: "connection" });
    expect(f.seen).toEqual([]);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each(["length", "content_filter", "tool_calls"])("never releases or regenerates a blocked %s packet", async reason => {
    for (const response of [
      () => json(reason),
      () => sse(frame({ choices: [{ delta: { content }, finish_reason: reason }] }) + done),
    ]) {
      const f = fixture(response);
      await expect(f.read()).rejects.toBeInstanceOf(Error);
      expect(f.seen).toEqual([]);
      expect(f.send).toHaveBeenCalledOnce();
    }
  });

  it("retains a prior withdrawal when the response then fails", async () => {
    const cancelled = { type: "computer.commands", batch_seq: 1, updates: [{ op: "cancelled", command_id: "a" }] };
    const f = fixture(() => sse(frame({ choices: [{ delta: { content: JSON.stringify(cancelled) } }] }) + terminal("length")));
    await expect(f.read()).rejects.toBeInstanceOf(Error);
    expect(f.withdraw).toHaveBeenCalledWith(new Set(["a"]));
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.seen).toEqual([]);
  });
});

describe("sequential input in one streamed reply", () => {
  const press = (index: string) => ({ op: "click", index });
  const wire = (value: string) => frame({ choices: [{ delta: { content: value }, finish_reason: null }] });
  it("accepts distinct command records and keeps repeated presses separate across transport chunks", async () => {
    const presses = [press("13"), press("19"), press("19")];
    const text = presses.map(p => JSON.stringify(p)).join("\n");
    const f = fixture(() => sse(wire(text.slice(0, 12)) + wire(text.slice(12)) + terminal("stop") + done));
    await f.read();
    expect(f.seen).toEqual(presses);
    expect(f.send).toHaveBeenCalledOnce();
  });
  it("does not allow two writes to share one plan and one dispatch check", async () => {
    const f = fixture(() => sse(wire(JSON.stringify({ steps: [press("13"), press("19")] })) + terminal("stop") + done));
    await expect(f.read()).rejects.toThrow();
    expect(f.seen).toEqual([]);
  });
});
