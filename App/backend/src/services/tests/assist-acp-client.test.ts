import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AcpError, assistFailureReason, runAcpAgent } from "../assist/acp-client.js";

/** A fake agent that talks properly: it answers initialize, session/new and session/prompt in ACP order. */
const FAKE_AGENT = String.raw`
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") reply(message.id, { protocolVersion: 1, agentCapabilities: {} });
    else if (message.method === "session/new") reply(message.id, { sessionId: "s-1" });
    else if (message.method === "session/prompt") {
      // Say one thing, make one tool call, ask for approval midway, then give the result.
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "先看版本。" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "tool_call", title: "运行 sw_vers" } } });
      send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s-1", options: [ { optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "never", name: "Reject", kind: "reject_once" } ] } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "tool_call_update", title: "运行 sw_vers", status: "completed", content: [ { type: "content", content: { type: "text", text: "macOS 15.6" } } ] } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "版本是 15.6。" } } } });
        reply(message.id, { stopReason: "end_turn" });
      }, 10);
    }
  }
});
process.stdin.resume();
`;

/** The fake agent records what we answered to its approval request; the last stdout line carries it out. */
const RECORDING_AGENT = String.raw`
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-2" } });
    else if (message.method === "session/prompt") {
      send({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: { options: [ { optionId: "allow", name: "Allow", kind: "allow_once" } ] } });
      setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }), 40);
    } else if (message.id === 77) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(message.result) } } } });
    }
  }
});
process.stdin.resume();
`;

/** A fake agent that asks for approval and offers a reject option: it records which one we picked. */
const DENYING_AGENT = String.raw`
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-3" } });
    else if (message.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-3", update: { sessionUpdate: "tool_call", toolCallId: "t-1", title: "删除缓存目录" } } });
      send({
        jsonrpc: "2.0", id: 88, method: "session/request_permission",
        params: {
          sessionId: "s-3",
          toolCall: { title: "删除缓存目录", rawInput: { command: "rm -rf ~/Library/Caches/foo" } },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "never", name: "Reject once", kind: "reject_once" },
            { optionId: "never-always", name: "Always reject", kind: "reject_always" }
          ]
        }
      });
      setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }), 40);
    } else if (message.id === 88) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-3", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(message.result) } } } });
    }
  }
});
process.stdin.resume();
`;

/** A fake agent that only offers "allow": with no reject option we answer cancelled. */
const ALLOW_ONLY_AGENT = String.raw`
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-4" } });
    else if (message.method === "session/prompt") {
      send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { sessionId: "s-4", toolCall: { title: "删除缓存目录", rawInput: { command: "rm -rf ~/Library/Caches" } }, options: [ { optionId: "allow", name: "Allow", kind: "allow_once" } ] } });
      setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }), 40);
    } else if (message.id === 99) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-4", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(message.result) } } } });
    }
  }
});
process.stdin.resume();
`;

function scriptPath(source: string): string {
  return fileURLToPath(new URL(`data:text/javascript,${encodeURIComponent(source)}`, "file:"));
}

describe("runAcpAgent", () => {
  it("creates a session, streams messages and tool steps, and ends with the reply", async () => {
    const steps: string[] = [];
    const result = await runAcpAgent({
      command: process.execPath,
      args: ["-e", FAKE_AGENT],
      cwd: process.cwd(),
      prompt: "看一下版本",
      onStep: (step) => steps.push(`${step.text}${step.output ? ` → ${step.output}` : ""}`),
      timeoutMs: 5_000
    });

    expect(result.sessionId).toBe("s-1");
    expect(result.reply).toBe("先看版本。版本是 15.6。");
    // A tool call is recorded once when it starts and again with the output when it finishes: the UI shows them in
    // order
    // and the last entry carries the result.
    expect(steps[0]).toBe("运行 sw_vers");
    expect(steps.at(-1)).toBe("运行 sw_vers → macOS 15.6");
  });

  it("allows one permission request when she allowed this run", async () => {
    const result = await runAcpAgent({
      command: process.execPath,
      args: ["-e", RECORDING_AGENT],
      cwd: process.cwd(),
      prompt: "看一下版本",
      // She clicked allow in the authorization dialog: this call may pass, once only (allow_always is not chosen).
      approval: "allow",
      timeoutMs: 5_000
    });

    expect(result.reply).toContain('"outcome":"selected"');
    expect(result.reply).toContain('"optionId":"allow"');
    expect(result.skipped).toEqual([]);
  });

  it("never allows a permission request when the run started on its own", async () => {
    const skipped: Array<{ title: string; detail?: string }> = [];
    const result = await runAcpAgent({
      command: process.execPath,
      args: ["-e", DENYING_AGENT],
      cwd: process.cwd(),
      prompt: "清理缓存后重新复现",
      // The run started automatically under a time-limited grant: whenever the agent asks for approval, it is refused.
      approval: "deny",
      onSkipped: (item) => skipped.push(item),
      timeoutMs: 5_000
    });

    // The agent gets a rejection, not an allow.
    expect(result.reply).toContain('"optionId":"never"');
    expect(result.reply).not.toContain('"optionId":"allow"');
    // This step is recorded as a skipped operation: both the title and the command are kept and delivered back with
    // the result.
    expect(skipped).toEqual([{ title: "删除缓存目录", detail: "rm -rf ~/Library/Caches/foo" }]);
    expect(result.skipped).toEqual([{ title: "删除缓存目录", detail: "rm -rf ~/Library/Caches/foo" }]);
    const tool = result.transcript.find((item) => item.kind === "tool");
    expect(tool?.kind === "tool" ? tool.status : null).toBe("skipped");
  });

  it("answers with cancelled when the Agent offers no way to refuse", async () => {
    const result = await runAcpAgent({
      command: process.execPath,
      args: ["-e", ALLOW_ONLY_AGENT],
      cwd: process.cwd(),
      prompt: "清理缓存",
      approval: "deny",
      timeoutMs: 5_000
    });

    // It only offered "allow": never go along with that, cancel this step instead.
    expect(result.reply).toContain('"outcome":"cancelled"');
    expect(result.skipped).toHaveLength(1);
  });

  it("does not count the history a resumed session replays as part of this run", async () => {
    // As ACP specifies, session/load replays the session history before answering the load; this run comes only after
    // that.
    const RESUMING_AGENT = String.raw`
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-old", update: u } });
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    else if (message.method === "session/load") {
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "上一次：打印今天吃什么" } });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "上一次的思考" } });
      update({ sessionUpdate: "tool_call", toolCallId: "old", title: "print 今天吃什么", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "今天吃什么？" } });
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    } else if (message.method === "session/prompt") {
      update({ sessionUpdate: "tool_call", toolCallId: "new", title: "print hello kitty" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "new", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello kitty" } });
      send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.resume();
`;
    const steps: string[] = [];
    const result = await runAcpAgent({
      command: process.execPath,
      args: ["-e", RESUMING_AGENT],
      cwd: process.cwd(),
      prompt: "打印 hello kitty",
      sessionId: "s-old",
      onStep: (step) => steps.push(step.text),
      timeoutMs: 5_000
    });

    expect(result.sessionId).toBe("s-old");
    expect(result.reply).toBe("hello kitty");
    expect(steps.every((step) => !step.includes("今天吃什么"))).toBe(true);
    const text = JSON.stringify(result.transcript);
    expect(text).toContain("print hello kitty");
    expect(text).not.toContain("今天吃什么");
    expect(text).not.toContain("上一次的思考");
  });

  it("says the Agent is not installed when the command does not exist", async () => {    await expect(runAcpAgent({
      command: "/definitely/not/here/memmy-assist-agent",
      args: [],
      cwd: process.cwd(),
      prompt: "在小红书…",
      timeoutMs: 5_000
    })).rejects.toBeInstanceOf(AcpError);
  });
});

describe("assistFailureReason", () => {
  it("skips the Node version line and reports the real error", () => {
    // The shape of the failure we measured: when Node crashes, the last line is only the runtime version.
    const stderr = [
      "Error: Cannot find module '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/bin.js'",
      "    at Module._resolveFilename (node:internal/modules/cjs/loader:1210:15)",
      "Node.js v22.23.1",
      ""
    ].join("\n");
    expect(assistFailureReason(stderr)).toBe(
      "Error: Cannot find module '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/bin.js'"
    );
  });

  it("also accepts lowercase errors and failures", () => {
    expect(assistFailureReason("loading profile\nerror: profile \"acp\" does not exist\nNode.js v22.23.1"))
      .toBe('error: profile "acp" does not exist');
    expect(assistFailureReason("start\ninitialization failed\nv0.1.0"))
      .toBe("initialization failed");
  });

  it("falls back to the last line that is not a version", () => {
    expect(assistFailureReason("one\ntwo\nNode.js v22.23.1\n")).toBe("two");
  });

  it("has nothing to say when only a version was printed", () => {
    expect(assistFailureReason("Node.js v22.23.1\n")).toBeNull();
    expect(assistFailureReason("   \n\n")).toBeNull();
  });
});

describe("runAcpAgent failures", () => {
  it("reports what the Agent said on stderr, not the Node version below it", async () => {
    const CRASHING_AGENT = String.raw`
process.stderr.write("Error: Cannot find module '/tmp/nope.js'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1210:15)\nNode.js v22.23.1\n");
process.exit(1);
`;
    const error = await runAcpAgent({
      command: process.execPath,
      args: ["-e", CRASHING_AGENT],
      cwd: process.cwd(),
      prompt: "看一下版本",
      timeoutMs: 5_000
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AcpError);
    expect((error as AcpError).message).toContain("Cannot find module '/tmp/nope.js'");
    expect((error as AcpError).message).not.toContain("Node.js v22");
  });

  it("passes a JSON-RPC error from session/prompt through as the reason", async () => {
    // This is how DSH answers when the model is misconfigured: both sides have to be told as-is, otherwise all they
    // see is "interrupted".
    const FAILING_AGENT = String.raw`
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-3" } });
    else if (message.method === "session/prompt") send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal error: turn failed: llm-pi-ai: no credential for provider route \"deepseek-official\"" } });
  }
});
process.stdin.resume();
`;
    const error = await runAcpAgent({
      command: process.execPath,
      args: ["-e", FAILING_AGENT],
      cwd: process.cwd(),
      prompt: "只回复两个字：你好。",
      timeoutMs: 5_000
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AcpError);
    expect((error as AcpError).message).toContain("no credential for provider route");
  });
});

describe("runAcpAgent cancellation", () => {
  it("stops when the person stops it, without waiting for the Agent", async () => {
    const controller = new AbortController();
    const run = runAcpAgent({
      command: process.execPath,
      args: ["-e", "process.stdin.resume();"],
      cwd: process.cwd(),
      prompt: "慢慢来",
      signal: controller.signal,
      timeoutMs: 5_000
    });
    controller.abort();
    const error = await run.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AcpError);
    expect((error as AcpError).kind).toBe("cancelled");
  });

  it("stops an Agent that never answers when the time is up", async () => {
    // A hung request must not hold forever: it ends on its own when time is up, and the reason is visible on both
    // sides.
    const error = await runAcpAgent({
      command: process.execPath,
      args: ["-e", "process.stdin.resume();"],
      cwd: process.cwd(),
      prompt: "慢慢来",
      timeoutMs: 100
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AcpError);
    expect((error as AcpError).kind).toBe("timeout");
    expect((error as AcpError).message).toContain("已停止");
  });
});