import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { AgentRunner, AgentRunSpec, AgentRunResult } from "../../../src/core/agent-runtime/runner.js";
import { SubagentManager } from "../../../src/core/agent-runtime/subagent.js";
import { SpawnTool } from "../../../src/core/agent-runtime/tools/spawn.js";
import { ToolRegistry } from "../../../src/core/agent-runtime/tools/registry.js";
import { ToolCallRequest } from "../../../src/providers/base.js";

it("admits five children from a six-spawn tool batch before any ten-second process finishes", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-concurrency-"));
  const manager = new SubagentManager({ workspace });
  const started: number[] = [];
  const completed: number[] = [];
  manager.runner.run = async () => {
    started.push(Date.now());
    await promisify(execFile)(process.platform === "win32" ? "powershell.exe" : "sleep",
      process.platform === "win32" ? ["-NoProfile", "-Command", "Start-Sleep -Seconds 10"] : ["10"]);
    completed.push(Date.now());
    return new AgentRunResult({ finalContent: "done", stopReason: "completed" });
  };
  const spawn = new SpawnTool({ manager });
  spawn.setContext({ sessionKey: "concurrency-test" });
  const tools = new ToolRegistry();
  tools.register(spawn);
  try {
    const calls = Array.from({ length: 6 }, (_, index) => new ToolCallRequest({
      id: `spawn-${index + 1}`, name: "spawn", arguments: {
        task: `Execute sleep 10, wait for process completion, then reply ${index + 1}. Do not modify files.`,
        label: `并发测试${index + 1}`,
      },
    }));
    const results = await new AgentRunner().executeTools(new AgentRunSpec({ tools, concurrentTools: true }), calls);
    expect(results.slice(0, 5).every(result => String(result.result).includes("started"))).toBe(true);
    expect(String(results[5].result)).toContain("concurrency limit reached (5/5 running)");
    expect(manager.getRunningCountBySession("concurrency-test")).toBe(5);
    expect(completed).toHaveLength(0);
    await Promise.all(manager.runningTasks.values());
    expect(completed).toHaveLength(5);
    expect(Math.max(...started)).toBeLessThan(Math.min(...completed));
    expect(manager.listTasks("concurrency-test").every(task => task.state === "complete")).toBe(true);
    console.info("Concurrency check:", { accepted: started.length, rejected: 1,
      launchWindowMs: Math.max(...started) - Math.min(...started), elapsedMs: Math.max(...completed) - Math.min(...started) });
  } finally {
    await Promise.allSettled(manager.runningTasks.values());
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}, 30_000);
