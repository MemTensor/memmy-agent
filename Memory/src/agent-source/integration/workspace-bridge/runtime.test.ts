import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMemmyWorkspaceBridgeRuntimeAsset } from "./runtime-loader.js";
import type { SourceTurn } from "@memmy/agent-source-core";
import {
  completeSourceTurn,
  createRuntimeDeadline,
  loadRuntimeL3,
  notifyRuntimeBoundary,
  openRuntimeSession,
  readRuntimeConfig,
  startRuntimeTurn,
  type RuntimeSession,
} from "./runtime.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Memory lifecycle runtime", () => {
  it("reads Memory connection and owner settings without a workspace scanning flag", async () => {
    const fixture = createFixture();
    const configUrl = pathToFileURL(join(fixture, "memmy-memory-config.json"));
    const configPath = join(fixture, "config.yaml");
    writeFileSync(configUrl, JSON.stringify({
      memmy_config_path: configPath,
      userId: "installed-owner",
      workspaceHostId: "a".repeat(64),
    }));
    writeFileSync(configPath, [
      "memmyMemory:",
      "  workspaceBridge:",
      "    enabled: false",
      "  storage:",
      "    endpoint: http://127.0.0.1:18888",
      "    token: test-token",
      "",
    ].join("\n"));

    await expect(readRuntimeConfig(configUrl, true)).resolves.toEqual({
      configUrl: configUrl.href,
      endpoint: "http://127.0.0.1:18888",
      token: "test-token",
      userId: "__memmy_device_memory__",
      workspaceHostId: "a".repeat(64),
    });
  });

  it.each([undefined, "pending-session"])("submits the pinned owner with pending Session %s across account changes", async (sessionId) => {
    const fixture = createFixture();
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (request, response) => {
      requests.push({ path: request.url ?? "", body: await requestBody(request) });
      return json(response, 200, { status: "stored" });
    });
    const endpoint = await listen(server);
    const configUrl = runtimeConfig(fixture, endpoint);
    const turn: SourceTurn = {
      source: "codex", conversationId: "native-conversation", turnId: "native-turn",
      startedAt: "2026-09-09T10:00:00.000Z", completedAt: "2026-09-09T10:00:01.000Z",
      sequence: 1, completionEvidence: "final_answer:native-turn", query: "Fix parser", answer: "Fixed",
      status: "succeeded", toolCalls: [], toolResults: [], workspacePath: fixture,
    };
    try {
      await completeSourceTurn({ configUrl, turn, sessionId, profileId: "work", sourceMemoryIds: ["recalled-1"] });
      writeFileSync(join(fixture, "missing.yaml"), [
        "app:", "  userId: switched-app-owner", "memmyMemory:", "  userId: switched-memory-owner", "",
      ].join("\n"));
      await completeSourceTurn({ configUrl, turn, sessionId, profileId: "work", sourceMemoryIds: ["recalled-1"] });

      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      for (const request of requests) {
        expect(request.path).toBe("/api/v1/source-turns/complete");
        expect(request.body.namespace).toEqual({
          source: "codex", profileId: "work", userId: "__memmy_device_memory__", sessionKey: "native-conversation",
        });
        expect(request.body).toMatchObject({
          sourceTurn: { source: "codex", profileId: "work", conversationId: "native-conversation" },
          sourceMemoryIds: ["recalled-1"], workspacePath: fixture,
        });
        if (sessionId) expect(request.body.sessionId).toBe(sessionId);
        else expect(request.body).not.toHaveProperty("sessionId");
      }
    } finally {
      await close(server);
    }
  });

  it("opens a v2 project Session with only canonical workspace identity", async () => {
    const fixture = createFixture();
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (request, response) => {
      if (request.url === "/api/v1/health") {
        return json(response, 200, { features: { l3WorldModelProtocolVersions: [2] } });
      }
      requests.push({ path: request.url ?? "", body: await requestBody(request) });
      return json(response, 200, { sessionId: "memory-session-1", projectId: "project-1" });
    });
    const endpoint = await listen(server);
    try {
      const session = await openRuntimeSession({
        configUrl: runtimeConfig(fixture, endpoint),
        source: "codex",
        sessionKey: "codex-memory-project",
        workspaceRoot: fixture,
        transition: "allow_legacy_rollover",
        pinnedOwner: true,
      });

      expect(session).toMatchObject({
        protocol: "v2",
        projectId: "project-1",
        workspaceRoot: realpathSync(fixture),
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        path: "/api/v1/sessions/open",
        body: {
          l3WorldModelProtocolVersion: 2,
          workspaceUri: pathToFileURL(realpathSync(fixture)).href,
          workspaceHostId: "a".repeat(64),
        },
      });
      expect(JSON.stringify(requests)).not.toContain("environment-sync");
    } finally {
      await close(server);
    }
  });

  it("keeps the v2 Turn pipeline when an explicit workspace cannot be used", async () => {
    const fixture = createFixture();
    const requests: Array<Record<string, unknown>> = [];
    const server = createServer(async (request, response) => {
      if (request.url === "/api/v1/health") {
        return json(response, 200, { features: { l3WorldModelProtocolVersions: [2] } });
      }
      requests.push(await requestBody(request));
      return json(response, 200, { sessionId: "memory-session-1", projectId: null });
    });
    const endpoint = await listen(server);
    try {
      const session = await openRuntimeSession({
        configUrl: runtimeConfig(fixture, endpoint),
        source: "codex",
        sessionKey: "codex-memory-invalid-root",
        workspaceRoot: process.platform === "win32" ? "C:\\" : "/",
        transition: "allow_legacy_rollover",
        pinnedOwner: true,
      });
      expect(session).toMatchObject({ protocol: "v2", projectId: null, workspaceRoot: null });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ l3WorldModelProtocolVersion: 2 });
      expect(requests[0]).not.toHaveProperty("workspaceUri");
      expect(requests[0]).not.toHaveProperty("workspaceHostId");
    } finally {
      await close(server);
    }
  });

  it("falls back to the exact legacy request only for a resume-only legacy conflict", async () => {
    const fixture = createFixture();
    const requests: Array<Record<string, unknown>> = [];
    const server = createServer(async (request, response) => {
      if (request.url === "/api/v1/health") {
        return json(response, 200, { features: { l3WorldModelProtocolVersions: [2] } });
      }
      requests.push(await requestBody(request));
      if (requests.length === 1) {
        return json(response, 409, {
          error: { code: "l3_world_model_v2_session_not_open", message: "l3_world_model_v2_session_not_open" },
        });
      }
      return json(response, 200, { sessionId: "legacy-memory-session" });
    });
    const endpoint = await listen(server);
    try {
      const session = await openRuntimeSession({
        configUrl: runtimeConfig(fixture, endpoint),
        source: "claude_code",
        sessionKey: "claude_code-memory-existing",
        transition: "resume_only",
        pinnedOwner: true,
      });
      expect(session).toMatchObject({ protocol: "legacy", sessionId: "legacy-memory-session" });
      expect(requests[0]).toMatchObject({
        l3WorldModelProtocolVersion: 2,
        l3WorldModelTransition: "resume_only",
      });
      expect(requests[1]).toEqual({
        sessionId: "claude_code-memory-existing",
        source: "claude_code",
      });
    } finally {
      await close(server);
    }
  });

  it("sends a compaction boundary only when Memory has an L1 head", async () => {
    const fixture = createFixture();
    const requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    let throughL1MemoryId = "";
    const server = createServer(async (request, response) => {
      requests.push({
        method: request.method ?? "",
        path: request.url ?? "",
        body: request.method === "POST" ? await requestBody(request) : {},
      });
      if (request.method === "GET") return json(response, 200, { throughL1MemoryId });
      return json(response, 200, { scheduled: true });
    });
    const endpoint = await listen(server);
    const session = runtimeSession(fixture, endpoint);
    try {
      await expect(notifyRuntimeBoundary(session, "token_compaction")).resolves.toBe(false);
      expect(requests).toHaveLength(1);

      throughL1MemoryId = "l1-1";
      await expect(notifyRuntimeBoundary(session, "token_compaction")).resolves.toBe(true);
      expect(requests).toHaveLength(3);
      expect(requests[2]).toMatchObject({
        method: "POST",
        body: { trigger: "token_compaction", throughL1MemoryId: "l1-1" },
      });
    } finally {
      await close(server);
    }
  });

  it("preserves a caller cancellation during session discovery", async () => {
    const fixture = createFixture();
    let markCheckingHealth!: () => void;
    const checkingHealth = new Promise<void>((resolve) => { markCheckingHealth = resolve; });
    const paths: string[] = [];
    const server = createServer((request) => {
      paths.push(request.url ?? "");
      markCheckingHealth();
    });
    const endpoint = await listen(server);
    const controller = new AbortController();
    const reason = new Error("test caller cancellation");
    const input = {
      configUrl: runtimeConfig(fixture, endpoint),
      source: "deepseek-harness",
      sessionKey: "cancelled-session",
      transition: "allow_legacy_rollover" as const,
    };
    try {
      const opened = openRuntimeSession(input, { signal: controller.signal });
      const rejected = expect(opened).rejects.toBe(reason);
      await checkingHealth;
      controller.abort(reason);
      await rejected;
      await expect(openRuntimeSession(input, { signal: controller.signal })).rejects.toBe(reason);
      expect(paths).toEqual(["/api/v1/health"]);
    } finally {
      server.closeAllConnections();
      await close(server);
    }
  });

  it("enforces the runtime request timeout while reading a response body", async () => {
    const fixture = createFixture();
    let started = false;
    const server = createServer((_request, response) => {
      started = true;
      response.setHeader("content-type", "application/json");
      response.write('{"turnId":');
    });
    const endpoint = await listen(server);
    try {
      await expect(startRuntimeTurn(runtimeSession(fixture, endpoint), "test-turn", "test query", {
        timeoutMs: 200,
        signal: new AbortController().signal,
      })).rejects.toMatchObject({ cause: { name: "TimeoutError" } });
      expect(started).toBe(true);
    } finally {
      server.closeAllConnections();
      await close(server);
    }
  });

  it("uses the caller's abort reason when loading a legacy session", async () => {
    const session = { ...runtimeSession("fixture-workspace", "https://memory.example.test"), protocol: "legacy" } as const;
    const reason = new Error("fixture recall cancelled");
    await expect(loadRuntimeL3(session, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it("does not schedule a deadline when the caller has already cancelled", () => {
    const signal = AbortSignal.abort(new Error("fixture recall cancelled"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const deadline = createRuntimeDeadline(3_000, signal);
      expect(deadline.signal.reason).toBe(signal.reason);
      expect(vi.getTimerCount()).toBe(0);
      deadline.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes credentials only while the session endpoint matches", async () => {
    const fixture = createFixture();
    const received: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      received.push(request.headers.authorization);
      json(response, 200, { turnId: "fixture-turn" });
    });
    const endpoint = await listen(server);
    const configUrl = runtimeConfig(fixture, endpoint);
    const session = runtimeSession(fixture, endpoint);
    session.config.configUrl = configUrl.href;
    const writeSnapshot = (baseUrl: string) => writeFileSync(configUrl, JSON.stringify({
      endpoint: baseUrl,
      token: "fixture-rotated",
      memmy_config_path: join(fixture, "missing.yaml"),
    }));
    try {
      writeSnapshot(endpoint);
      await startRuntimeTurn(session, "fixture-turn", "fixture query");
      expect(received).toEqual(["Bearer fixture-rotated"]);
      writeSnapshot("https://other-memory.example.test");
      await expect(startRuntimeTurn(session, "fixture-turn", "fixture query"))
        .rejects.toThrow("Memory endpoint changed");
      expect(received).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      await close(server);
    }
  });

  it("ships a self-contained lifecycle asset without environment scanning code", async () => {
    const asset = await loadMemmyWorkspaceBridgeRuntimeAsset();
    const imports = [...asset.matchAll(/(?:from\s+|import\s*)["']([^"']+)["']/gu)]
      .map((match) => match[1]);
    expect(imports.every((specifier) => specifier?.startsWith("node:"))).toBe(true);
    expect(asset).not.toContain("environment-sync");
    expect(asset).not.toContain("RuntimeWorkspaceBridge");
  });
});

function createFixture(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "memmy-runtime-lifecycle-")));
  temporaryDirectories.push(directory);
  return directory;
}

function runtimeConfig(directory: string, endpoint: string): URL {
  const configUrl = pathToFileURL(join(directory, "memmy-memory-config.json"));
  writeFileSync(configUrl, JSON.stringify({
    endpoint,
    userId: "installed-owner",
    workspaceHostId: "a".repeat(64),
    memmy_config_path: join(directory, "missing.yaml"),
  }));
  return configUrl;
}

function runtimeSession(workspaceRoot: string, endpoint: string): RuntimeSession {
  return {
    protocol: "v2",
    sessionId: "session-1",
    projectId: "project-1",
    sessionKey: "codex-memory-session-1",
    source: "codex",
    adapterId: "memmy-codex-hook",
    profileId: "default",
    workspaceRoot,
    config: {
      endpoint,
      token: "",
      userId: "user-1",
      workspaceHostId: "a".repeat(64),
    },
  };
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) as Record<string, unknown> : {};
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}
