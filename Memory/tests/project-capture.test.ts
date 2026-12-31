import { expect, it, vi } from "vitest";
import { DesktopProjectMemory } from "../src/server/project-memory.js";
import type { SourceTurnIdentity } from "../src/types.js";

const time = (second: number) => `2026-12-16T08:00:0${second}.000Z`;
const turn: SourceTurnIdentity = {
  source: "codex", profileId: "default", conversationId: "session", turnId: "turn",
  startedAt: time(1), completedAt: time(8), completionEvidence: "final_answer:turn"
};

async function capture(toolCalls: unknown[], toolResults: unknown[], native?: SourceTurnIdentity) {
  const project = new DesktopProjectMemory();
  const send = vi.spyOn(project, "call").mockResolvedValue({});
  await project.capture({
    source: native?.source ?? "memmy-agent", sessionId: "session", query: "Check", answer: "Done",
    toolCalls, toolResults
  }, "turn", native);
  const [path, body] = send.mock.calls[0]!;
  expect(path).toBe("add");
  return body.messages as Array<{ role: string; content: string; chat_time?: string; tool_call_id?: string }>;
}

it("keeps untimed hook tools before the final answer on delayed submission and retry", async () => {
  const calls = [{ id: "a", name: "read" }, { id: "b", name: "test" }];
  const results = [{ toolCallId: "b", output: "passed" }, { toolCallId: "a", output: "file" }];
  const messages = await capture(calls, results, turn);
  expect(messages.map(m => m.chat_time)).toEqual([time(1), time(8), time(8), time(8), time(8), time(8)]);
  expect(messages.map(m => m.content)).toEqual(["Check", "", "file", "", "passed", "Done"]);
  expect(await capture(calls, results, turn)).toEqual(messages);
});

it("keeps native tool times and matches out-of-order parallel results by ID", async () => {
  const messages = await capture([
    { id: "a", name: "read", startedAt: time(2), endedAt: time(6) },
    { id: "b", name: "test", started_at: time(3) }
  ], [{ toolCallId: "b", output: "passed", ended_at: time(4) }, { toolCallId: "a", output: "file" }], turn);
  expect(messages.map(m => m.chat_time)).toEqual([time(1), time(2), time(6), time(3), time(4), time(8)]);
  expect(messages.filter(m => m.role === "tool").map(m => [m.tool_call_id, m.content]))
    .toEqual([["a", "file"], ["b", "passed"]]);
});

it("bounds partial and invalid tool timestamps to the source turn without reversing a pair", async () => {
  const messages = await capture([
    { id: "ignored", startedAt: time(2) },
    { id: "a", name: "read", endedAt: time(3) },
    { id: "b", name: "test", startedAt: time(5), endedAt: time(4) },
    { id: "c", name: "check", startedAt: time(0), endedAt: time(9) },
    { id: "d", name: "list", startedAt: "bad", endedAt: "bad" }
  ], [], turn);
  expect(messages.map(m => m.chat_time)).toEqual([
    time(1), time(3), time(3), time(5), time(8), time(8), time(8), time(8), time(8), time(8)
  ]);
});

it("leaves desktop-assigned times in place for turns without a source clock", async () => {
  const messages = await capture([{ id: "a", name: "read", startedAt: time(2), output: "file" }], []);
  expect(messages.map(m => m.content)).toEqual(["Check", "", "file", "Done"]);
  expect(messages.every(m => m.chat_time === undefined)).toBe(true);
});
