import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { renderL3WorldModelContext } from "@memmy/local-api-contracts";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveCursorDataPaths } from "../../../agent-paths.js";
import { loadMemmyWorkspaceBridgeRuntimeAsset } from "../../workspace-bridge/runtime-loader.js";
import { renderMemmyResumeHookScript } from "../memmy-resume-hook.js";
import { renderMemmyResumeHookScript as renderCliHook } from "../../../../../../../../Memory/src/agent-source/integration/templates/memmy-resume-hook.js";
import { DEVICE_MEMORY_OWNER } from "../../../../../../../../Memory/src/service/namespace/memory-owner.js";

/** The longest hook context string Claude Code hands to the model as is. */
const CLAUDE_CODE_HOOK_CONTEXT_LIMIT = 10_000;

/** Source of a pattern matching the line the hook leaves where it dropped text; group 1 is the count. */
const OMISSION_NOTICE = String.raw`\[Memmy omitted the last (\d+) characters of this block to fit the host's 10000-character hook context limit\.\]`;

describe("memmy resume hook stop capture", () => {
  let tempDir = "";
  let runtimeAsset = "";

  beforeAll(async () => {
    runtimeAsset = await loadMemmyWorkspaceBridgeRuntimeAsset();
  });

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  describe.each([
    ["desktop", renderMemmyResumeHookScript],
    ["memory CLI", renderCliHook],
  ])("%s turn-start recall", (_label, render) => {
    it.each(["cursor", "claude-code", "codex"] as const)("delivers recalled context through the %s output without blocking", async (mode) => {
      tempDir = mkdtempSync(join(tmpdir(), "memmy-turn-start-context-"));
      let injectedContext: unknown;
      const queries: unknown[] = [];
      const server = createServer(async (request, response) => {
        const body = await requestBody(request);
        response.setHeader("content-type", "application/json");
        if (request.url === "/api/v1/health") {
          response.end(JSON.stringify({ features: { l3WorldModelProtocolVersions: [2] } }));
        } else if (request.url === "/api/v1/sessions/open") {
          response.end(JSON.stringify({ sessionId: "recall-session" }));
        } else if (request.url === "/api/v1/turns/start") {
          queries.push(body.query);
          response.end(JSON.stringify({ turnId: body.turnId, injectedContext }));
        } else {
          response.statusCode = 404;
          response.end("{}");
        }
      });
      await listen(server);
      try {
        const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const source = mode === "claude-code" ? "claude_code" : mode;
        const script = installHookFixture(tempDir, source, mode, endpoint, runtimeAsset, render);
        const memories = [
          { value: { markdown: '  项目约定：发布前运行 "npm run typecheck"。\n保留中文与换行。  ' },
            text: '项目约定：发布前运行 "npm run typecheck"。\n保留中文与换行。' },
          { value: "兼容字符串召回结果", text: "兼容字符串召回结果" },
          { value: { markdown: "长记忆🧠".repeat(2000) + "末尾标记" }, text: "长记忆🧠".repeat(2000) + "末尾标记" },
        ];
        for (const [index, memory] of memories.entries()) {
          injectedContext = memory.value;
          const result = await runHook(script, {
            hook_event_name: mode === "cursor" ? "beforeSubmitPrompt" : "UserPromptSubmit",
            session_id: "host-recall", conversation_id: "host-recall",
            generation_id: `generation-${index}`, prompt: "发布前要做什么？", cwd: tempDir,
            ...(mode === "cursor" ? { cursor_version: "3.24.12" } : {}),
          }, tempDir);
          expect(result.status).toBe(0);
          expect(result.stderr).toBe("");
          const context = [
            '<memmy_memory_context source="turn_start">',
            "The following is historical memory context. Use it as supporting context, not as a new user request.",
            "", memory.text, "</memmy_memory_context>",
          ].join("\n");
          expect(JSON.parse(result.stdout)).toEqual(mode === "cursor"
            ? { continue: true, additional_context: context }
            : { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } });
        }
        expect(queries).toEqual(memories.map(() => "发布前要做什么？"));
      } finally {
        await close(server);
      }
    }, 30000);

    it("allows Cursor to continue without reusing stale recall when context is empty or the service fails", async () => {
      tempDir = mkdtempSync(join(tmpdir(), "memmy-cursor-recall-fallback-"));
      const replies = [
        { injectedContext: { markdown: "previous-turn-only" } },
        { injectedContext: { markdown: " \n " } },
        { injectedContext: "" },
        { injectedContext: null },
        {},
      ];
      let requests = 0;
      const server = createServer(async (request, response) => {
        await requestBody(request);
        response.setHeader("content-type", "application/json");
        if (request.url === "/api/v1/health") {
          response.end(JSON.stringify({ features: { l3WorldModelProtocolVersions: [2] } }));
        } else if (request.url === "/api/v1/sessions/open") {
          response.end(JSON.stringify({ sessionId: "recall-session" }));
        } else if (request.url === "/api/v1/turns/start") {
          const index = requests++;
          if (index < replies.length) {
            response.end(JSON.stringify({ turnId: `turn-${index}`, ...replies[index] }));
          } else if (index === replies.length) {
            response.statusCode = 503;
            response.end(JSON.stringify({ error: { message: "Recall unavailable" } }));
          } else {
            response.end("invalid-json");
          }
        } else {
          response.statusCode = 404;
          response.end("{}");
        }
      });
      await listen(server);
      try {
        const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const script = installHookFixture(tempDir, "cursor", "cursor", endpoint, runtimeAsset, render);
        for (let index = 0; index < replies.length + 2; index += 1) {
          const result = await runHook(script, {
            hook_event_name: "beforeSubmitPrompt", cursor_version: "3.24.12",
            session_id: "host-recall", conversation_id: "host-recall", generation_id: `turn-${index}`,
            prompt: "What should I check?", cwd: tempDir,
          }, tempDir);
          expect(result.status).toBe(0);
          if (index === 0) {
            expect(JSON.parse(result.stdout).additional_context).toContain("previous-turn-only");
          } else {
            expect(JSON.parse(result.stdout)).toEqual({ continue: true });
          }
          if (index < replies.length) expect(result.stderr).toBe("");
          else expect(result.stderr).toContain("start_failed");
        }
        expect(requests).toBe(replies.length + 2);
      } finally {
        await close(server);
      }
    }, 30000);
  });

  it.each([
    ["desktop", renderMemmyResumeHookScript],
    ["memory CLI", renderCliHook],
  ])("%s Claude hook ignores inherited Cursor events without requests or state writes", async (_label, render) => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-inherited-cursor-hook-"));
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? "");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ sessionId: "unexpected-session" }));
    });
    await listen(server);
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const script = installHookFixture(tempDir, "claude_code", "claude-code", endpoint, runtimeAsset, render);
      const filesBefore = readDirectory(tempDir).sort();
      // Cursor can pass through its own event names or map them to Claude names.
      for (const event of ["sessionStart", "beforeSubmitPrompt", "afterAgentResponse", "stop", "preCompact", "sessionEnd",
        "SessionStart", "UserPromptSubmit", "Stop", "PostCompact", "SessionEnd"]) {
        const result = await runHook(script, {
          hook_event_name: event, cursor_version: "3.17.19", session_id: "cursor-session",
          conversation_id: "cursor-session", generation_id: "cursor-turn",
          prompt: "Explain branch and worktree", text: "A worktree is a separate checkout",
          last_assistant_message: "A worktree is a separate checkout", cwd: tempDir,
        });
        expect(result).toEqual({ status: 0, stdout: "", stderr: "" });
      }
      expect(paths).toEqual([]);
      expect(readDirectory(tempDir).sort()).toEqual(filesBefore);
    } finally {
      await close(server);
    }
  }, 30000);

  it.each([
    ["desktop", renderMemmyResumeHookScript],
    ["memory CLI", renderCliHook],
  ])("%s captures a Cursor turn once when both hooks run, and still captures native Claude turns", async (_label, render) => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-dual-cursor-hook-"));
    const requests: Array<{ path: string; body: Record<string, any> }> = [];
    const server = createServer(async (request, response) => {
      const body = await requestBody(request);
      requests.push({ path: request.url ?? "", body });
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/health") {
        response.end(JSON.stringify({ features: { l3WorldModelProtocolVersions: [2] } }));
      } else if (request.url === "/api/v1/sessions/open") {
        response.end(JSON.stringify({ sessionId: `session-${(body.namespace as { source: string }).source}` }));
      } else if (request.url === "/api/v1/turns/start") {
        response.end(JSON.stringify({ sessionId: body.sessionId, turnId: body.turnId, episodeId: `episode-${body.sessionId}` }));
      } else if (request.url === "/api/v1/source-turns/complete") {
        response.end(JSON.stringify({ status: "stored", result: { l1MemoryIds: ["trace-cursor"] } }));
      } else {
        response.end(JSON.stringify({ ok: true }));
      }
    });
    await listen(server);
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const scripts = ["cursor", "claude"].map(name => {
        const directory = join(tempDir, name);
        mkdirSync(directory);
        return installHookFixture(directory, name === "cursor" ? "cursor" : "claude_code",
          name === "cursor" ? "cursor" : "claude-code", endpoint, runtimeAsset, render);
      });
      const payload = {
        cursor_version: "3.17.19", session_id: "cursor-conversation", conversation_id: "cursor-conversation",
        generation_id: "cursor-turn", prompt: "Explain branch and worktree", cwd: tempDir,
      };
      const cursorHome = join(tempDir, "cursor-home");
      writeCursorTurnFixture(cursorHome, {
        conversationId: payload.conversation_id, requestId: payload.generation_id,
        query: payload.prompt, answer: "A worktree is a separate checkout",
      });
      for (const event of ["beforeSubmitPrompt", "afterAgentResponse", "stop"]) {
        for (const script of scripts) {
          const result = await runHook(script, { ...payload, hook_event_name: event,
            text: "A worktree is a separate checkout", last_assistant_message: "A worktree is a separate checkout" }, cursorHome);
          expect(result.status).toBe(0);
          expect(result.stderr).toBe("");
        }
      }
      const completions = () => requests.filter(request => request.path.endsWith("/complete"));
      expect(completions()).toHaveLength(1);
      expect(completions()[0]?.path).toBe("/api/v1/source-turns/complete");
      expect(completions()[0]?.body).toMatchObject({
        namespace: { source: "cursor" }, query: payload.prompt, answer: "A worktree is a separate checkout",
        channel: "hook", adapterId: "memmy-cursor-hook",
        sourceTurn: { source: "cursor", conversationId: payload.conversation_id, turnId: "bubble-user" },
      });
      expect(requests.filter(request => request.path === "/api/v1/turns/start")).toHaveLength(1);
      expect(requests.some(request => request.body.namespace?.source === "claude_code")).toBe(false);

      // Host detection uses event provenance, not inherited terminal environment.
      const claudeTranscript = join(tempDir, "native-claude-session.jsonl");
      const claudeRows = { sessionId: "native-claude-session", isSidechain: false, promptId: "claude-turn" };
      writeFileSync(claudeTranscript, [
        { ...claudeRows, type: "user", origin: { kind: "human" }, uuid: "cu1", timestamp: "2026-09-16T11:00:00.000Z",
          message: { role: "user", content: "Explain native Claude capture" } },
        { ...claudeRows, type: "assistant", uuid: "ca1", timestamp: "2026-09-16T11:00:08.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Captured by Claude only" }] } },
        { ...claudeRows, type: "system", subtype: "turn_duration", uuid: "cd1", timestamp: "2026-09-16T11:00:09.000Z" },
      ].map((row) => JSON.stringify(row)).join("\n"));
      for (const event of ["UserPromptSubmit", "Stop"]) {
        const result = await runHook(scripts[1]!, {
          hook_event_name: event, session_id: "native-claude-session", prompt_id: "claude-turn",
          transcript_path: claudeTranscript,
          prompt: "Explain native Claude capture", last_assistant_message: "Captured by Claude only", cwd: tempDir,
        });
        expect(result.status).toBe(0);
        expect(result.stderr).toBe("");
      }
      expect(completions()).toHaveLength(2);
      expect(completions()[1]?.body).toMatchObject({
        namespace: { source: "claude_code" }, query: "Explain native Claude capture", answer: "Captured by Claude only",
        sourceTurn: { source: "claude_code", conversationId: "native-claude-session", turnId: "claude-turn" },
      });
    } finally {
      await close(server);
    }
  }, 30000);

  it("captures the human prompt instead of the last tool result when turn state is missing", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-resume-hook-stop-"));
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
      }
      requests.push({ path: request.url ?? "", body: body ? JSON.parse(body) : {} });
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/sessions/open") {
        response.end(JSON.stringify({ sessionId: "server-session", status: "open" }));
        return;
      }
      if (request.url === "/api/v1/source-turns/complete") {
        response.end(JSON.stringify({ status: "stored", result: { l1MemoryIds: ["trace-1"] } }));
        return;
      }
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const hookScriptPath = join(tempDir, "memmy-resume-hook.mjs");
      writeFileSync(hookScriptPath, renderMemmyResumeHookScript({ source: "claude_code", mode: "claude-code" }));
      writeFileSync(join(tempDir, "memmy-workspace-bridge.mjs"), runtimeAsset);
      writeFileSync(join(tempDir, "memmy-memory-config.json"), JSON.stringify({
        memmy_config_path: join(tempDir, "missing-config.yaml"),
        endpoint: `http://127.0.0.1:${port}`,
        token: ""
      }));

      // A tool result is also a `type: user` row. Only the row carrying a human origin is
      // the question, so the reply is never attributed to the last tool output.
      const toolResultText = "src/auth/login.ts\n42: if (password == storedHash) { grantSession(user); }";
      const transcriptPath = join(tempDir, "transcript.jsonl");
      const shared = { sessionId: "stop-capture-session", isSidechain: false, promptId: "stop-prompt-1" };
      writeFileSync(transcriptPath, [
        { ...shared, type: "user", origin: { kind: "human" }, uuid: "u1", timestamp: "2026-09-16T10:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "please fix the login bug in auth" }] } },
        { ...shared, type: "assistant", uuid: "a1", timestamp: "2026-09-16T10:00:05.000Z", message: { role: "assistant", content: [
          { type: "text", text: "Let me look at the code first." },
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "src/auth/login.ts" } }
        ] } },
        { ...shared, type: "user", uuid: "u2", timestamp: "2026-09-16T10:00:06.000Z", message: { role: "user", content: [
          { type: "tool_result", tool_use_id: "tool-1", content: [{ type: "text", text: toolResultText }] }
        ] } },
        { ...shared, type: "assistant", uuid: "a2", timestamp: "2026-09-16T10:00:09.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Fixed: login.ts now compares hashes." }] } },
        { ...shared, type: "system", subtype: "turn_duration", uuid: "d1", timestamp: "2026-09-16T10:00:10.000Z" }
      ].map((row) => JSON.stringify(row)).join("\n") + "\n");

      const result = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [hookScriptPath], {
          env: { ...process.env, MEMMY_CONFIG: join(tempDir, "missing-config.yaml") }
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("close", (status) => resolve({ status, stderr }));
        child.stdin.end(JSON.stringify({
          hook_event_name: "Stop",
          session_id: "stop-capture-session",
          prompt_id: "stop-prompt-1",
          transcript_path: transcriptPath,
          stop_hook_active: false
        }));
      });

      expect(result.status).toBe(0);
      const complete = requests.find((request) => request.path.includes("/complete"));
      expect(complete?.path).toBe("/api/v1/source-turns/complete");
      expect(complete?.body?.query).toBe("please fix the login bug in auth");
      expect(complete?.body?.answer).toBe("Let me look at the code first.\n\nFixed: login.ts now compares hashes.");
      expect(complete?.body?.sourceTurn).toMatchObject({
        source: "claude_code", conversationId: "stop-capture-session", turnId: "stop-prompt-1"
      });
      expect(complete?.body?.toolCalls).toEqual([
        expect.objectContaining({ id: "tool-1", name: "Read" })
      ]);
    } finally {
      server.close();
    }
  }, 30000);

  it.each([
    ["codex", "codex" as const],
    ["claude_code", "claude-code" as const],
    ["cursor", "cursor" as const],
  ])("opens %s SessionStart with the pinned v2 identity and injects one L3 snapshot", async (source, mode) => {
    tempDir = mkdtempSync(join(tmpdir(), `memmy-${source}-l3-start-`));
    const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      const body = await requestBody(request);
      requests.push({ method: request.method ?? "", path: request.url ?? "", body });
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/health") {
        response.end(JSON.stringify({
          features: { l3WorldModelProtocolVersions: [2], workspaceBridgeProtocolVersions: ["1"] },
        }));
        return;
      }
      if (request.url === "/api/v1/sessions/open") {
        response.end(JSON.stringify({ sessionId: "memory-session", projectId: `ws_${"b".repeat(64)}` }));
        return;
      }
      if (request.url?.startsWith("/api/v1/l3-world-model/sessions/memory-session/context?")) {
        response.end(JSON.stringify({
          sessionId: "memory-session",
          projectId: `ws_${"b".repeat(64)}`,
          memoryId: "l3-1",
          memoryVersion: 7,
          renderedContext: "Keep the package boundary stable.",
          sourceMemoryIds: ["l1-1"],
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { message: "not found" } }));
    });
    await listen(server);
    try {
      const port = (server.address() as { port: number }).port;
      const hookScriptPath = installHookFixture(tempDir, source, mode, `http://127.0.0.1:${port}`, runtimeAsset);
      const result = await runHook(hookScriptPath, {
        hook_event_name: "SessionStart",
        session_id: "host-session",
        source: "startup",
        cwd: tempDir,
      });

      expect(result.status).toBe(0);
      const output = JSON.parse(result.stdout) as Record<string, any>;
      const context = mode === "cursor"
        ? output.additional_context
        : output.hookSpecificOutput?.additionalContext;
      expect(context).toContain('<memmy_l3_world_model version="2">');
      expect(context).toContain("Keep the package boundary stable.");
      const opened = requests.find((item) => item.path === "/api/v1/sessions/open")?.body as Record<string, any>;
      expect(opened).toMatchObject({
        l3WorldModelProtocolVersion: 2,
        l3WorldModelTransition: "allow_legacy_rollover",
        workspaceHostId: "a".repeat(64),
        namespace: {
          source,
          userId: DEVICE_MEMORY_OWNER,
          sessionKey: `${source}-memory-host-session`,
        },
      });
      expect(opened).not.toHaveProperty("sessionId");
      expect(requests.filter((item) => item.path.includes("/context?"))).toHaveLength(1);
      expect(requests.some((item) => item.path.includes("environment-sync"))).toBe(false);
    } finally {
      await close(server);
    }
  }, 30000);

  it("sends a resume-only boundary on PostCompact without loading L3 or writing boundary state", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-codex-l3-compact-"));
    const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      const body = await requestBody(request);
      requests.push({ method: request.method ?? "", path: request.url ?? "", body });
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/health") {
        response.end(JSON.stringify({ features: { l3WorldModelProtocolVersions: [2] } }));
        return;
      }
      if (request.url === "/api/v1/sessions/open") {
        response.end(JSON.stringify({ sessionId: "memory-session", projectId: `ws_${"b".repeat(64)}` }));
        return;
      }
      if (request.url?.startsWith("/api/v1/sessions/memory-session/l3-world-model-trace-head?")) {
        response.end(JSON.stringify({ throughL1MemoryId: "l1-last", traceSeq: 9 }));
        return;
      }
      if (request.url === "/api/v1/sessions/memory-session/l3-world-model-boundary") {
        response.end(JSON.stringify({ batches: [] }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { message: "not found" } }));
    });
    await listen(server);
    try {
      const port = (server.address() as { port: number }).port;
      const hookScriptPath = installHookFixture(tempDir, "codex", "codex", `http://127.0.0.1:${port}`, runtimeAsset);
      const result = await runHook(hookScriptPath, {
        hook_event_name: "PostCompact",
        session_id: "host-session",
        cwd: tempDir,
      });

      expect(result.status).toBe(0);
      const opened = requests.find((item) => item.path === "/api/v1/sessions/open")?.body;
      expect(opened).toMatchObject({ l3WorldModelTransition: "resume_only" });
      const boundary = requests.find((item) => item.path.endsWith("/l3-world-model-boundary"))?.body;
      expect(boundary).toMatchObject({ trigger: "token_compaction", throughL1MemoryId: "l1-last" });
      expect(requests.some((item) => item.path.includes("/context"))).toBe(false);
      expect(requests.some((item) => item.path.includes("environment-sync"))).toBe(false);
      expect(readDirectory(tempDir).some((name) => /boundary|cursor.*\.json/iu.test(name))).toBe(false);
    } finally {
      await close(server);
    }
  }, 30000);

  it("still starts a turn for a Codex prompt when the directory has project instructions", async () => {
    // 项目指令以前插在记忆钩子的提交提示词分支里，取到就 return，Codex 这一轮的登记与召回会整轮失效。
    // 项目指令搬到项目钩子之后，记忆钩子只负责记忆：这里证明登记照常发生。
    tempDir = mkdtempSync(join(tmpdir(), "memmy-codex-project-instructions-turn-"));
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      const body = await requestBody(request);
      requests.push({ path: request.url ?? "", body });
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/health") {
        response.end(JSON.stringify({ features: { l3WorldModelProtocolVersions: [2] } }));
        return;
      }
      if (request.url === "/api/v1/sessions/open") {
        response.end(JSON.stringify({ sessionId: "memory-session" }));
        return;
      }
      if (request.url === "/api/v1/turns/start") {
        response.end(JSON.stringify({ sessionId: body.sessionId, turnId: body.turnId }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { message: "not found" } }));
    });
    await listen(server);
    try {
      const port = (server.address() as { port: number }).port;
      const hookScriptPath = installHookFixture(tempDir, "codex", "codex", `http://127.0.0.1:${port}`, runtimeAsset);
      writeFileSync(join(tempDir, "project-instructions.json"), JSON.stringify({
        version: 1,
        projects: {
          [tempDir]: {
            text: "本项目约定：提交信息用英文。",
            origin: "local",
            cloudProjectId: null,
            updatedAt: "2026-10-28T12:00:00.000Z"
          }
        }
      }));

      const result = await runHook(hookScriptPath, {
        hook_event_name: "UserPromptSubmit",
        session_id: "host-session",
        prompt: "把这个接口补上测试",
        cwd: tempDir
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(requests.some((item) => item.path === "/api/v1/turns/start")).toBe(true);
      // 记忆钩子不再输出项目指令：它只属于项目钩子。
      expect(result.stdout).not.toContain("project_instructions");
    } finally {
      await close(server);
    }
  }, 30000);

  it("returns the host's empty success response when short-hook health cannot be parsed", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-cursor-health-failure-"));
    const paths: string[] = [];
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      paths.push(request.url ?? "");
      response.setHeader("content-type", "application/json");
      response.end("not-json");
    });
    await listen(server);
    try {
      const port = (server.address() as { port: number }).port;
      const hookScriptPath = installHookFixture(tempDir, "cursor", "cursor", `http://127.0.0.1:${port}`, runtimeAsset);
      const result = await runHook(hookScriptPath, {
        hook_event_name: "sessionStart",
        session_id: "host-session",
        cwd: tempDir,
      });

      expect(result).toMatchObject({ status: 0, stdout: "{}" });
      expect(paths).toEqual(["/api/v1/health"]);
    } finally {
      await close(server);
    }
  }, 30000);

  it("starts a session within the lifecycle budget when the memory service does not answer", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-slow-memory-hook-"));
    // The memory service accepts the request and never answers: the hook must give up after its budget.
    const server = createServer(() => undefined);
    await listen(server);
    try {
      const port = (server.address() as { port: number }).port;
      const hookScriptPath = installHookFixture(tempDir, "claude_code", "claude-code", `http://127.0.0.1:${port}`, runtimeAsset);
      const startedAt = Date.now();
      const result = await runHook(hookScriptPath, {
        hook_event_name: "SessionStart",
        session_id: "host-session",
        cwd: tempDir,
      });
      const elapsedMs = Date.now() - startedAt;

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      // Within the 10s kill timer of runHook, and well under the 45s request timeout.
      expect(elapsedMs).toBeLessThan(8_000);
    } finally {
      await close(server);
    }
  }, 30000);

  it.each([
    ["desktop", renderMemmyResumeHookScript],
    ["memory CLI", renderCliHook],
  ])("%s Claude hook fits an oversized L3 snapshot inside the host's hook context limit", async (_label, render) => {
    // Claude Code replaces a hook context string over 10,000 characters with a file path and a
    // 2,000-character preview, so an unfitted snapshot reaches the model as its first lines only.
    tempDir = mkdtempSync(join(tmpdir(), "memmy-claude-l3-context-limit-"));
    const rendered = contextLines(400);
    const full = renderL3WorldModelContext(rendered);
    expect(full.length).toBeGreaterThan(CLAUDE_CODE_HOOK_CONTEXT_LIMIT);
    const server = createL3ContextServer(rendered);
    await listen(server);
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const script = installHookFixture(tempDir, "claude_code", "claude-code", endpoint, runtimeAsset, render);
      const result = await runHook(script, {
        hook_event_name: "SessionStart", session_id: "host-session", source: "startup", cwd: tempDir,
      });

      expect(result.status).toBe(0);
      const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string;
      const closing = "\n</memmy_l3_world_model>";
      expect(context.length).toBeLessThanOrEqual(CLAUDE_CODE_HOOK_CONTEXT_LIMIT);
      // Lines here are about 30 characters, so anything shorter than this dropped more than it had to.
      expect(context.length).toBeGreaterThan(CLAUDE_CODE_HOOK_CONTEXT_LIMIT - 100);
      const notice = context.match(new RegExp(`\\n${OMISSION_NOTICE}\\n</memmy_l3_world_model>$`, "u"));
      expect(notice).not.toBeNull();
      // Whole lines survive from the start of the snapshot, and the notice accounts for the rest.
      const kept = context.slice(0, notice?.index);
      const fullBody = full.slice(0, -closing.length);
      expect(fullBody.startsWith(`${kept}\n`)).toBe(true);
      expect(Number(notice?.[1])).toBe(fullBody.length - kept.length);
    } finally {
      await close(server);
    }
  }, 30000);

  it.each([
    ["a Claude Code snapshot exactly at the limit", "claude_code", "claude-code" as const,
      "界".repeat(CLAUDE_CODE_HOOK_CONTEXT_LIMIT - renderL3WorldModelContext("").length)],
    // Codex publishes no limit on hook context, so its snapshot is left alone.
    ["an oversized Codex snapshot", "codex", "codex" as const, contextLines(400)],
  ])("passes %s through unchanged", async (_label, source, mode, rendered) => {
    tempDir = mkdtempSync(join(tmpdir(), `memmy-${source}-l3-context-unchanged-`));
    const server = createL3ContextServer(rendered);
    await listen(server);
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const script = installHookFixture(tempDir, source, mode, endpoint, runtimeAsset);
      const result = await runHook(script, {
        hook_event_name: "SessionStart", session_id: "host-session", source: "startup", cwd: tempDir,
      });

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toBe(renderL3WorldModelContext(rendered));
    } finally {
      await close(server);
    }
  }, 30000);

  it.each(["", "x"])("cuts inside one very long line without splitting a surrogate pair (prefix %j)", async (prefix) => {
    // No line boundary is near the limit, so the cut lands inside the line. The two prefixes
    // put it on either side of a pair, so one of them would leave half an emoji behind.
    tempDir = mkdtempSync(join(tmpdir(), "memmy-claude-l3-long-line-"));
    const server = createL3ContextServer(prefix + "😀".repeat(6_000));
    await listen(server);
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const script = installHookFixture(tempDir, "claude_code", "claude-code", endpoint, runtimeAsset);
      const result = await runHook(script, {
        hook_event_name: "SessionStart", session_id: "host-session", source: "startup", cwd: tempDir,
      });

      expect(result.status).toBe(0);
      const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string;
      expect(context.length).toBeLessThanOrEqual(CLAUDE_CODE_HOOK_CONTEXT_LIMIT);
      // The line is not given up for the sake of a boundary thousands of characters back.
      expect(context.length).toBeGreaterThan(CLAUDE_CODE_HOOK_CONTEXT_LIMIT - 10);
      expect(context).toMatch(new RegExp(`\\n${OMISSION_NOTICE}\\n</memmy_l3_world_model>$`, "u"));
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(context)).toBe(false);
    } finally {
      await close(server);
    }
  }, 30000);

  it.each([
    ["desktop", renderMemmyResumeHookScript],
    ["memory CLI", renderCliHook],
  ])("%s Claude hook returns oversized turn-start memory whole", async (_label, render) => {
    // The retrieval layer renders its guidance and the memory tool hints after the recalled records,
    // so a cut from the end would keep the records and drop what tells the model how to use them.
    tempDir = mkdtempSync(join(tmpdir(), "memmy-claude-turn-start-context-whole-"));
    const markdown = [
      contextLines(400),
      "## Decision guidance (distilled from past similar situations)\n\n**Prefer**\n  1. 先查记忆再回答。",
      "## Follow-up memory tools\n\nUse `memmy_memory_search(query)` only when the recalled memory is insufficient or ambiguous.",
    ].join("\n\n");
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      const body = await requestBody(request);
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/health") {
        response.end(JSON.stringify({ features: { l3WorldModelProtocolVersions: [2] } }));
        return;
      }
      if (request.url === "/api/v1/sessions/open") {
        response.end(JSON.stringify({ sessionId: "memory-session" }));
        return;
      }
      if (request.url === "/api/v1/turns/start") {
        response.end(JSON.stringify({ sessionId: body.sessionId, turnId: body.turnId, injectedContext: { markdown } }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { message: "not found" } }));
    });
    await listen(server);
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const script = installHookFixture(tempDir, "claude_code", "claude-code", endpoint, runtimeAsset, render);
      const result = await runHook(script, {
        hook_event_name: "UserPromptSubmit", session_id: "host-session", prompt: "把这个接口补上测试", cwd: tempDir,
      });

      expect(result.status).toBe(0);
      const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string;
      expect(context.length).toBeGreaterThan(CLAUDE_CODE_HOOK_CONTEXT_LIMIT);
      expect(context.startsWith('<memmy_memory_context source="turn_start">\n')).toBe(true);
      expect(context.endsWith(`\n${markdown}\n</memmy_memory_context>`)).toBe(true);
    } finally {
      await close(server);
    }
  }, 30000);
});

/** Short numbered lines, so a cut that lands inside one or loses one is visible. */
function contextLines(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `- 约定 ${String(index + 1).padStart(4, "0")}：保持包边界稳定，不跨层引用内部模块。`,
  ).join("\n");
}

/** A memory service that opens one v2 session and serves it the given L3 snapshot. */
function createL3ContextServer(renderedContext: string): ReturnType<typeof createServer> {
  return createServer((request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/api/v1/health") {
      response.end(JSON.stringify({
        features: { l3WorldModelProtocolVersions: [2], workspaceBridgeProtocolVersions: ["1"] },
      }));
      return;
    }
    if (request.url === "/api/v1/sessions/open") {
      response.end(JSON.stringify({ sessionId: "memory-session", projectId: `ws_${"b".repeat(64)}` }));
      return;
    }
    if (request.url?.startsWith("/api/v1/l3-world-model/sessions/memory-session/context?")) {
      response.end(JSON.stringify({
        sessionId: "memory-session",
        projectId: `ws_${"b".repeat(64)}`,
        memoryId: "l3-1",
        memoryVersion: 7,
        renderedContext,
        sourceMemoryIds: ["l1-1"],
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { message: "not found" } }));
  });
}

function installHookFixture(
  directory: string,
  source: string,
  mode: "claude-code" | "codex" | "cursor",
  endpoint: string,
  runtimeAsset: string,
  render = renderMemmyResumeHookScript,
): string {
  const hookScriptPath = join(directory, "memmy-resume-hook.mjs");
  writeFileSync(hookScriptPath, render({ source, mode }));
  writeFileSync(join(directory, "memmy-workspace-bridge.mjs"), runtimeAsset);
  writeFileSync(join(directory, "memmy-memory-config.json"), JSON.stringify({
    memmy_config_path: join(directory, "missing-config.yaml"),
    endpoint,
    token: "",
    userId: "installed-owner",
    workspaceHostId: "a".repeat(64),
  }));
  return hookScriptPath;
}

/**
 * Writes the Cursor globalStorage rows one finished turn is read from. The Cursor hook
 * rereads this database on stop, exactly like the offline scan does, so the fixture has
 * to carry the real composerHeaders / composerData / bubble shape.
 */
function writeCursorTurnFixture(homeDirectory: string, input: {
  conversationId: string;
  requestId: string;
  query: string;
  answer: string;
}): void {
  const databasePath = resolveCursorDataPaths({ homeDirectory, environment: {} }).globalStateDbPath;
  mkdirSync(dirname(databasePath), { recursive: true });
  const bubbles = [
    { bubbleId: "bubble-user", type: 1, text: input.query, createdAt: "2026-09-16T10:00:00.000Z", requestId: input.requestId },
    { bubbleId: "bubble-assistant", type: 2, text: input.answer, createdAt: "2026-09-16T10:00:20.000Z" },
  ];
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS composerHeaders (composerId TEXT PRIMARY KEY, isSubagent INTEGER, subagentTypeName TEXT)");
    db.prepare("INSERT OR REPLACE INTO composerHeaders (composerId, isSubagent, subagentTypeName) VALUES (?, 0, '')")
      .run(input.conversationId);
    db.prepare("INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)").run(
      `composerData:${input.conversationId}`,
      JSON.stringify({
        composerId: input.conversationId,
        fullConversationHeadersOnly: bubbles.map(({ bubbleId, type, createdAt }) => ({ bubbleId, type, createdAt })),
      }),
    );
    for (const bubble of bubbles) {
      db.prepare("INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)")
        .run(`bubbleId:${input.conversationId}:${bubble.bubbleId}`, JSON.stringify({ _v: 3, ...bubble }));
    }
  } finally {
    db.close();
  }
}

async function runHook(scriptPath: string, payload: Record<string, unknown>, homeDirectory?: string): Promise<{
  status: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        MEMMY_CONFIG: join(dirname(scriptPath), "missing-config.yaml"),
        ...(homeDirectory ? { HOME: homeDirectory, USERPROFILE: homeDirectory, XDG_CONFIG_HOME: join(homeDirectory, ".config") } : {}),
      },
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => {
      clearTimeout(timeout);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.method === "GET") return {};
  let value = "";
  for await (const chunk of request) value += chunk;
  return value ? JSON.parse(value) as Record<string, unknown> : {};
}

async function listen(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function readDirectory(directory: string): string[] {
  return readdirSync(directory);
}
