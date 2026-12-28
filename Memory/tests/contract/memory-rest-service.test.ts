import "../fixtures/isolated-user-home.js";
import { DesktopProjectMemory } from "../../src/server/project-memory.js";
import { assignedEpisodeId } from "../fixtures/memory-service-fixture.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSourceExecutor } from "../../src/agent-source/runtime.js";
import { canonicalJson, sha256Hex } from "../../src/contracts/index.js";
import {
  DEFAULT_MEMMY_CONFIG,
  MemoryDb,
  MemoryRestClient,
  API_ROUTES,
  createMemoryHttpServer,
  type LlmClient
} from "../../src/index.js";
import { Repositories } from "../../src/storage/repositories.js";
import {
  accountRuntimeConfig,
  addAgentSourceImport,
  createCapturingEmbedder,
  createBatchReflectionLlm,
  createFailingLlm,
  createMemoryServiceFixture,
  runWorkerRounds,
  runWorkerRoundsWithDueRetries,
  setRawTurnActivityAt
} from "../fixtures/memory-service-fixture.js";

const roots: string[] = [];
const {
  cleanup: cleanupMemoryServiceFixture,
  createTestMemoryService,
  createTestService
} = createMemoryServiceFixture();

afterEach(async () => {
  await cleanupMemoryServiceFixture();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function withServerClosed(
  server: ReturnType<typeof createMemoryHttpServer>,
  run: () => Promise<void>
): Promise<void> {
  try {
    await run();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createDeterministicSummaryLlm(summary: string): LlmClient {
  return {
    config: {
      ...DEFAULT_MEMMY_CONFIG.summary,
      provider: "host",
      endpoint: "http://127.0.0.1/summary",
      model: "summary-test"
    },
    isConfigured: () => true,
    async complete() {
      return "{}";
    },
    async completeJson<T extends Record<string, unknown>>(_selectionMessages: unknown, selectionOptions: { operation: string }) {
      if (selectionOptions.operation === "episode.select.v1") return { episodeId: null, title: "Test task", summary: "Test task summary" } as unknown as T;
      return { title: "Beach trip", summary } as unknown as T;
    },
    status: () => ({
      provider: "host",
      model: "summary-test",
      configured: true,
      remote: true
    })
  };
}

async function runUntilQueuedEmbedding(
  service: ReturnType<typeof createTestService>["service"],
  repos: Repositories,
  memoryId: string
): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const pending = repos.runtime.getPendingJob(memoryId, "embedding");
    if (pending?.status === "queued" && !repos.memories.hasVector(memoryId, "vec_summary")) {
      return;
    }
    if (repos.memories.hasVector(memoryId, "vec_summary")) {
      throw new Error(`import ${memoryId} embedded before its embedding job could be interrupted`);
    }
    await service.runWorkerOnce(1);
  }
  throw new Error(`import ${memoryId} did not queue an embedding job`);
}

async function runUntilSummaryIndexed(
  service: ReturnType<typeof createTestService>["service"],
  repos: Repositories,
  memoryId: string
): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const state = repos.processing.get(memoryId)?.state;
    if (
      repos.memories.hasVector(memoryId, "vec_summary")
      && state !== "summary_pending"
      && state !== "summarizing"
    ) {
      return;
    }
    await service.runWorkerOnce(10);
  }
  throw new Error(`import ${memoryId} did not finish summary indexing`);
}

describe("MemoryService / REST contract", () => {

  it("exposes the current embedding model through a read-scoped inference endpoint", async () => {
    const seenTexts: string[] = [];
    const seenRoles: Array<"query" | "document" | undefined> = [];
    const { db, service } = createTestService({ embedder: createCapturingEmbedder(seenTexts, seenRoles) });
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/models/embedding/infer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: ["section", "evidence"], role: "document" })
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        embeddings: [[1, 0, 0], [0, 1, 0]],
        model: { provider: "local", model: "capturing-test-embedding", mode: "local", dimension: 3 }
      });
      expect(seenTexts).toEqual(["section", "evidence"]);
      expect(seenRoles).toEqual(["document", "document"]);
    });
    db.close();
  });

  it("deduplicates Agent source Skills by stable identity and content hash", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const endpoint = `http://127.0.0.1:${address.port}/api/v1/memory/add`;
      const post = async (body: Record<string, unknown>) => {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
        return {
          response,
          body: await response.json() as { id?: string; duplicate?: boolean; error?: { code?: string } }
        };
      };
      // Identity, path changes and content hashes are independent of Codex sidecar policy.
      const firstRequest = {
        adapterId: "agent-source:hermes",
        requestId: "agent-source-skill:hermes:.system/imagegen:content-hash-v1",
        namespace: { source: "hermes", profileId: "default" },
        content: "Generate images from a prompt.",
        layer: "Skill" as const,
        title: "imagegen",
        tags: ["agent-source", "cross-agent-skill", "hermes"],
        source: "hermes",
        turnId: "skill:.system/imagegen:version-1",
        createdAt: "2026-09-04T02:13:03.091Z",
        deferProcessing: true,
        sourceAgentId: "hermes",
        sourceSkillId: ".system/imagegen",
        sourceSkillPath: "/old-home/.hermes/skills/.system/imagegen/SKILL.md",
        sourceSkillVersion: "version-1",
        sourceContentHash: "content-hash-v1"
      };

      const legacy = await service.idempotent(
        "memory.add",
        firstRequest,
        { path: "/api/v1/memory/add", request: firstRequest },
        () => service.addMemory(firstRequest)
      );
      const replayed = await post({
        ...firstRequest,
        title: "Image generation",
        tags: ["agent-source", "hermes", "new-metadata"],
        turnId: "skill:.system/imagegen:parser-version-2",
        createdAt: "2026-09-17T03:24:19.000Z",
        deferProcessing: false,
        sourceSkillPath: "/new-home/.hermes/skills/.system/imagegen/SKILL.md",
        sourceSkillVersion: "parser-version-2",
        timeZone: "Asia/Shanghai"
      });
      expect(replayed.response.status).toBe(200);
      expect(replayed.body.id).toBe(legacy.id);
      expect(replayed.body.duplicate).toBeUndefined();

      const duplicate = await post({
        ...firstRequest,
        title: "Generate an image",
        tags: ["agent-source", "hermes", "latest-metadata"],
        turnId: "skill:.system/imagegen:parser-version-3",
        createdAt: "2026-09-18T03:24:19.000Z",
        sourceSkillPath: "/another-home/.hermes/skills/.system/imagegen/SKILL.md",
        sourceSkillVersion: "parser-version-3",
        timeZone: "UTC"
      });
      expect(duplicate.response.status).toBe(200);
      expect(duplicate.body.id).toBe(legacy.id);
      expect(duplicate.body.duplicate).toBeUndefined();
      const observed = new Repositories(db.db).memories.get(legacy.id)!;
      expect(observed.status).toBe("activated");
      expect(observed.properties.internal_info).toMatchObject({
        source_skill_path: "/another-home/.hermes/skills/.system/imagegen/SKILL.md",
        source_skill_version: "parser-version-3"
      });
      expect(observed.tags).toContain("latest-metadata");
      expect(db.db.prepare(
        `SELECT COUNT(*) AS count FROM memories
         WHERE json_extract(properties_json, '$.internal_info.source_skill_id') = ?`
      ).get(".system/imagegen")).toEqual({ count: 1 });

      const nextVersion = await post({
        ...firstRequest,
        content: "Generate and edit images from a prompt.",
        sourceContentHash: "content-hash-v2",
        sourceSkillVersion: "version-1"
      });
      expect(nextVersion.response.status).toBe(200);
      expect(nextVersion.body.id).toBeTypeOf("string");
      expect(nextVersion.body.id).not.toBe(legacy.id);
      expect(db.db.prepare("SELECT status FROM memories WHERE id = ?").get(legacy.id))
        .toEqual({ status: "archived" });

      const ordinaryFirst = await post({
        adapterId: "rest-test",
        requestId: "ordinary-skill",
        content: "Ordinary Skill content.",
        layer: "Skill",
        title: "ordinary"
      });
      expect(ordinaryFirst.response.status).toBe(200);
      const ordinaryChanged = await post({
        adapterId: "rest-test",
        requestId: "ordinary-skill",
        content: "Ordinary Skill content.",
        layer: "Skill",
        title: "ordinary renamed"
      });
      expect(ordinaryChanged.response.status).toBe(409);
      expect(ordinaryChanged.body.error?.code).toBe("conflict");
    });
    db.close();
  });

  it("uses the caller timezone for offset-less memory times and rejects invalid zones", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const endpoint = `http://127.0.0.1:${address.port}`;
      const client = new MemoryRestClient({ endpoint, timeZone: "Asia/Shanghai" });

      const added = await client.addMemory({
        content: "timezone-aware import",
        layer: "L2",
        createdAt: "2026-08-06T12:30:00"
      }) as { id: string; createdAt: string };
      expect(added.createdAt).toBe("2026-08-06T04:30:00.000Z");
      expect(new Repositories(db.db).memories.get(added.id)?.info.time_zone).toBe("+08:00");

      const opened = await client.openSession({ sessionId: "timezone-aware-session" }) as { sessionId: string };
      const completed = await client.completeTurn("timezone-aware-turn", {
        sessionId: opened.sessionId,
        query: "remember my local time",
        answer: "stored with timezone context"
      }) as { l1MemoryId: string };
      expect(new Repositories(db.db).memories.get(completed.l1MemoryId)?.info.time_zone)
        .toBe("+08:00");

      const invalid = await fetch(`${endpoint}/api/v1/panel/overview`, {
        headers: { "x-memmy-time-zone": "Mars/Base" }
      });
      expect(invalid.status).toBe(400);
      await expect(invalid.json()).resolves.toMatchObject({
        error: { code: "invalid_argument", message: "invalid timezone: Mars/Base" }
      });
    });
    db.close();
  });

  it("prefers the configured timezone over the caller timezone", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, timeZone: "UTC" });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const client = new MemoryRestClient({
        endpoint: `http://127.0.0.1:${address.port}`,
        timeZone: "Asia/Shanghai"
      });

      const added = await client.addMemory({
        content: "configured timezone wins",
        layer: "L2",
        createdAt: "2026-08-06T12:30:00"
      }) as { id: string; createdAt: string };
      expect(added.createdAt).toBe("2026-08-06T12:30:00.000Z");
      expect(new Repositories(db.db).memories.get(added.id)?.info.time_zone).toBe("+00:00");
    });
    db.close();
  });

  it("reconciles an Agent's skills over HTTP, including identity-only registrations and version rollback", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({ service, auth: { localServiceToken: "reconcile-test-token" } });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const anonymous = await fetch(`http://127.0.0.1:${address.port}/api/v1/agent-skills/reconcile`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}"
      });
      expect(anonymous.status).toBe(401);
      const namespace = { source: "claude_code", profileId: "default", userId: "reconcile-http-user" };
      const post = async (body: Record<string, unknown>) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/agent-skills/reconcile`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer reconcile-test-token" },
          body: JSON.stringify({ namespace, ...body })
        });
        expect(response.status).toBe(200);
        return await response.json() as { skills: Array<{ sourceSkillId: string; outcome: string; memoryId?: string }> };
      };
      const version = (content: string) => ({
        sourceSkillId: "openai-docs",
        sourceSkillPath: "/home/me/.codex/skills/.system/openai-docs/SKILL.md",
        title: "openai-docs",
        content,
        contentHash: sha256Hex(content),
        modifiedAt: "2026-10-01T00:00:00.000Z",
        unknownField: "dropped"
      });
      const registrations = [{ sourceSkillId: "plugin:x@m/brainstorming", sourceSkillPath: "/p/SKILL.md", name: "brainstorming" }];

      const first = await post({ sourceAgentId: "codex", complete: true, skills: [version("A")], registrations, registrationsComplete: true });
      await post({ sourceAgentId: "codex", complete: true, skills: [version("B")], registrations, registrationsComplete: true });
      const back = await post({ sourceAgentId: "codex", complete: true, skills: [version("A")], registrations, registrationsComplete: true });

      expect(back.skills[0]).toMatchObject({ outcome: "updated", memoryId: first.skills[0]?.memoryId });
      const active = db.db.prepare(
        `SELECT memory_value FROM memories
         WHERE json_extract(properties_json, '$.internal_info.source_skill_id') = 'openai-docs' AND status = 'activated'`
      ).all();
      expect(active).toEqual([{ memory_value: "A" }]);
      expect(db.db.prepare(
        `SELECT status, memory_value FROM memories
         WHERE json_extract(properties_json, '$.internal_info.source_skill_id') = 'plugin:x@m/brainstorming'`
      ).all()).toEqual([{ status: "archived", memory_value: "" }]);
      expect(db.db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE properties_json LIKE '%unknownField%'`).get()).toEqual({ n: 0 });
    });
    db.close();
  });

  it("serves the REST health endpoint", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/health`);
    const body = await response.json() as {
      ok: boolean;
      storage: {
        backend: string;
        backendId?: string;
        fullText?: string;
        vector?: string;
      };
      features?: {
        l3WorldModelProtocolVersions: number[];
      };
    };
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.storage.backend).toBe("sqlite");
    expect(body.storage.backendId).toBe("sqlite-local");
    expect(body.storage.fullText).toBe("fts5");
    expect(body.storage.vector).toBe("native");
    expect(body.features).toEqual({
      l3WorldModelProtocolVersions: [2]
    });
    const client = new MemoryRestClient({
      endpoint: `http://127.0.0.1:${address.port}`
    });
    const health = await client.health();
    expect(health.storage.backendId).toBe("sqlite-local");
    expect(health.capabilities.routes).toEqual([...API_ROUTES]);
    expect(health.capabilities.tools).toEqual([
      "session.open",
      "session.close",
      "turn.start",
      "turn.complete",
      "memory.search",
      "memory.add",
      "memory.get",
      "memory.delete",
      "panel.overview",
      "panel.analysis",
      "panel.items"
    ]);

    });
    db.close();
  });

  it("serves strict v2 L3 and project environment routes through MemoryRestClient", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const client = new MemoryRestClient({ endpoint: `http://127.0.0.1:${address.port}` });
      const namespace = {
        source: "codex",
        profileId: "matrix-profile",
        sessionKey: "codex:rest-v2",
        userId: "rest-v2-user"
      } as const;
      const opened = await client.openSession({
        requestId: "8c960b93-852f-4182-833c-d07591bb7c21",
        adapterId: "codex-memory",
        source: "codex",
        namespace,
        l3WorldModelProtocolVersion: 2,
        l3WorldModelTransition: "resume_only",
        workspaceUri: "file:///tmp/rest-v2-project",
        workspaceHostId: "c".repeat(64)
      }) as { sessionId: string; projectId: string };
      expect(opened.projectId).toMatch(/^ws_/u);
      expect(new Repositories(db.db).runtime.getSession(opened.sessionId)?.profileId).toBe("matrix-profile");
      const envelope = {
        requestId: "91ae733d-25af-4ab0-8cbd-49c447b34d98",
        adapterId: "codex-memory",
        source: "codex",
        namespace: { ...namespace, projectId: opened.projectId }
      } as const;
      await expect(client.l3WorldModelTraceHead(opened.sessionId, {
        ...envelope,
        requestId: "b539776a-867d-42da-b11c-fc6ab94fd65a"
      })).resolves.toMatchObject({ throughL1MemoryId: null, traceSeq: null });
      await expect(client.l3WorldModelContext(opened.sessionId, {
        ...envelope,
        requestId: "66fb88a6-66a4-4b67-8b60-fe9e68b9e82a"
      })).resolves.toMatchObject({ schemaVersion: 2, projectId: opened.projectId });
      const removedRoute = await fetch(
        `http://127.0.0.1:${address.port}/api/v1/l3-world-model/projects/${opened.projectId}/environment-sync/start`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
      );
      expect(removedRoute.status).toBe(404);
    });
    db.close();
  });

  it("serves the manual memory-processing retry endpoint", async () => {
    const root = mkdtempSync(join(tmpdir(), "mindock-memory-http-processing-retry-"));
    roots.push(root);
    const db = new MemoryDb({ path: join(root, "memory.sqlite") });
    const service = createTestMemoryService({
      db,
      mode: "dev",
      llm: createFailingLlm(),
      embedder: createCapturingEmbedder([])
    });
    const namespace = { source: "hermes", profileId: "default", userId: "http-retry-user" };
    const added = addAgentSourceImport(service, namespace, "retry through HTTP", "http-retry");
    await runWorkerRoundsWithDueRetries(service, db, [added.id], 3, 1);
    expect(service.memoryProcessingStatus([added.id], { namespace }).items[0]?.state).toBe("failed");

    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v1/memory/${encodeURIComponent(added.id)}/processing/retry`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ namespace })
      }
    );
    const body = await response.json() as {
      accepted: boolean;
      processing: { state: string; stage: string | null; manualRetryCount: number };
    };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      accepted: true,
      processing: {
        state: "summary_pending",
        stage: "summary",
        manualRetryCount: 1
      }
    });

    });
    db.close();
  });

  it("forwards recallApplied=false through HTTP without attributing undelivered recall", async () => {
    const { db, service } = createTestService();
    const opened = service.openSession({ namespace: { source: "memmy-agent", profileId: "default" } });
    const started = await service.startTurn({ sessionId: opened.sessionId, turnId: "late-recall", query: "Implement the memory timeout repair" });
    db.db.prepare("UPDATE recall_events SET injected_memory_ids_json = ? WHERE id = ?").run('["undelivered-memory"]', started.searchEventId);
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/turns/late-recall/complete`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: opened.sessionId, query: "Implement the memory timeout repair",
          answer: "The model answered after memory timed out.", sourceMemoryIds: [], recallApplied: false }),
      });
      expect(response.status).toBe(200);
      const result = await response.json() as { rawTurnId: string; l1MemoryIds: string[] };
      expect(result.l1MemoryIds).toHaveLength(1);
      const row = db.db.prepare("SELECT source_memory_ids_json FROM raw_turns WHERE id = ?").get(result.rawTurnId) as { source_memory_ids_json: string };
      expect(JSON.parse(row.source_memory_ids_json)).toEqual([]);
    });
    db.close();
  });

  it("forwards recordEvent=false through HTTP search without persisting recall or API logs", async () => {
    const { db, service } = createTestService();
    const counts = () => ({
      recalls: (db.db.prepare("SELECT COUNT(*) AS count FROM recall_events").get() as { count: number }).count,
      apiLogs: (db.db.prepare("SELECT COUNT(*) AS count FROM api_logs WHERE tool_name = 'memory_search'").get() as { count: number }).count
    });
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const search = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${address.port}/api/v1/memory/search`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
      });

      const before = counts();
      const recorded = await search({ query: "recorded search query" });
      expect(recorded.status).toBe(200);
      const afterRecorded = counts();
      expect(afterRecorded).toEqual({ recalls: before.recalls + 1, apiLogs: before.apiLogs + 1 });

      const skipped = await search({ query: "unrecorded search query", recordEvent: false });
      expect(skipped.status).toBe(200);
      expect(counts()).toEqual(afterRecorded);

      const invalid = await search({ query: "invalid search query", recordEvent: "false" });
      expect(invalid.status).toBe(400);
      expect((await invalid.json() as { error: { code: string } }).error.code).toBe("invalid_argument");
      expect(counts()).toEqual(afterRecorded);
    });
    db.close();
  });

  it("ranks workspace search results without requiring a turn and keeps explicit turns scoped", async () => {
    const { db, service } = createTestService();
    const projectMemory = new DesktopProjectMemory();
    const call = vi.spyOn(projectMemory, "call").mockImplementation(async path => path === "search/workspace"
      ? { project_mem: { decisions: [{ id: "d", project_id: "A", content: "Require release review." }] } }
      : {});
    const rank = vi.spyOn(service, "rankProjectRecall").mockResolvedValue({ indices: [0], status: ["llm_filter:llm_filtered"] });
    const server = createMemoryHttpServer({ auth: { localServiceToken: "workspace-test" }, service, projectMemory });
    await withServerClosed(server, async () => {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const client = new MemoryRestClient({ endpoint: `http://127.0.0.1:${address.port}`, token: "workspace-test" });
      const request = { query: "Release review", workspacePath: join(tmpdir(), "parent", "child"), limit: 3 };
      const result = await client.search(request) as { injectedContext: string };
      expect(result.injectedContext).toContain("Require release review.");
      expect(result.injectedContext).not.toContain("MUST call");
      expect(rank).toHaveBeenCalledOnce();
      expect(call).toHaveBeenCalledExactlyOnceWith("search/workspace", expect.objectContaining({
        cwd: request.workspacePath, query: request.query, limit: 3, source: "memmy-agent"
      }));
      call.mockClear();
      await client.search({ query: request.query });
      await client.search({ ...request, workspacePath: "relative" });
      expect(call).not.toHaveBeenCalled();
      const { sessionId } = await client.openSession({ source: "codex", workspacePath: request.workspacePath }) as { sessionId: string };
      call.mockClear();
      await client.search({ ...request, workspacePath: tmpdir(), sessionId, turnId: "turn-1" });
      expect(call).toHaveBeenCalledExactlyOnceWith("search", {
        source: "codex", conversation_id: sessionId, turn_id: "turn-1", query: request.query, limit: 3
      });
    });
    db.close();
  });

  it("returns the same project guidance to every turn adapter without requesting another search in search results", async () => {
    const { db, service } = createTestService();
    const projectMemory = new DesktopProjectMemory();
    const evidence = { project_mem: { decisions: [
      { id: "d", project_id: "p", content: "Require approval before release." }
    ] } };
    vi.spyOn(projectMemory, "call").mockImplementation(async path => path === "search" ? evidence : {});
    vi.spyOn(service, "rankProjectRecall").mockResolvedValue({ indices: [0], status: ["llm_filter:llm_filtered"] });
    const server = createMemoryHttpServer({ auth: { localServiceToken: "guidance-test" }, service, projectMemory });
    await withServerClosed(server, async () => {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const client = new MemoryRestClient({ endpoint: `http://127.0.0.1:${address.port}`, token: "guidance-test" });
      const packets = new Set<string>();
      for (const [source, adapterId] of [
        ["memmy-agent", "memmy-agent"], ["codex", "memmy-codex-hook"],
        ["claude_code", "memmy-claude_code-hook"], ["opencode", "memmy-opencode-plugin"]
      ] as const) {
        const { sessionId } = await client.openSession({ source, adapterId }) as { sessionId: string };
        const request = { source, adapterId, sessionId, turnId: `turn-${source}`, query: "Prepare a release" };
        const turn = await client.startTurn(request) as {
          injectedContext: { markdown: string };
          projectMemory: { header: string; blocks: string[]; followUp: string };
        };
        const { header, blocks, followUp } = turn.projectMemory;
        expect(followUp, adapterId).toContain("MUST call `memmy_memory_search` once");
        expect(turn.injectedContext.markdown).toBe([header, ...blocks, followUp].join("\n\n"));
        packets.add(turn.injectedContext.markdown);
        const search = await client.search({ ...request, query: "Release approvals" }) as { injectedContext: string };
        expect(search.injectedContext).toContain("Require approval before release.");
        expect(search.injectedContext).not.toContain("MUST call");
      }
      expect(packets.size).toBe(1);
    });
    db.close();
  });

  it("checks project and local access without retrieving or ranking again", async () => {
    const { db, service } = createTestService();
    const projectMemory = new DesktopProjectMemory();
    const scope = "a".repeat(64);
    const call = vi.spyOn(projectMemory, "call").mockResolvedValue({ scopes: [scope] });
    const search = vi.spyOn(projectMemory, "searchTurn").mockResolvedValue({
      recall_scope: scope, project_mem: { episodes: [
        { id: "e", project_id: "p", content: "Project memory summary ".repeat(500) },
        { id: "other", project_id: "p", content: "Project memory to filter out" }
      ] }
    });
    const rank = vi.spyOn(service, "rankProjectRecall").mockResolvedValue({ indices: [0], status: ["llm_filter:llm_filtered"] });
    const server = createMemoryHttpServer({ auth: { localServiceToken: "replay-test" }, service, projectMemory });
    await withServerClosed(server, async () => {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const post = async (path: string, fields: Record<string, unknown>) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/${path}`, {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer replay-test" },
          body: JSON.stringify({ adapterId: "memmy-agent", source: "memmy-agent", sessionId: "replay", ...fields })
        });
        expect(response.status).toBe(200);
        return await response.json() as { sessionId: string; valid: string[]; projectMemory: { replay: object; blocks: string[] } };
      };
      const { sessionId } = await post("sessions/open", {});
      const first = await post("turns/start", { sessionId, turnId: "one", query: "Apply team conventions" });
      const projectMemories = [{ id: "e", projectId: "p", kind: "episodes" }];
      const projectRecallScope = { sessionId, turnId: "one", source: "memmy-agent" };
      expect(service.recallEvidence("one")).toMatchObject({ projectMemories, projectRecallScope });
      const readEvidence = async () => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/memory/recalls/one`, {
          headers: { authorization: "Bearer replay-test" }
        });
        expect(response.status).toBe(200);
        return await response.json() as { projectMemories: unknown[] };
      };
      const injectedContent = first.projectMemory.blocks[0]!;
      expect(injectedContent).toContain("Project memory summary");
      expect(injectedContent.length).toBeLessThan(1000);
      call.mockClear();
      expect((await readEvidence()).projectMemories).toEqual([{ ...projectMemories[0], position: 0, injectedContent }]);
      expect(call).toHaveBeenCalledExactlyOnceWith("validate", {
        source: "memmy-agent", conversation_id: sessionId, turn_ids: ["one"]
      });
      expect(db.db.prepare("SELECT request_json FROM recall_events WHERE query_id='one'").pluck().get())
        .not.toContain("Project memory summary");
      call.mockResolvedValueOnce({ scopes: [] });
      expect((await readEvidence()).projectMemories).toEqual(projectMemories);
      const searchLogs = service.apiLogs({ tools: ["memory_search"] }).logs;
      expect(searchLogs).toHaveLength(1);
      expect(JSON.parse(searchLogs[0]!.outputJson)).toMatchObject({
        injectedProjectMemories: projectMemories,
        jointRanking: {
          kept: [{ project: projectMemories[0] }],
          llmFiltered: [{ project: { id: "other", projectId: "p", kind: "episodes" } }],
          llmApplied: true, projectRecalled: 2
        }
      });
      expect(searchLogs[0]!.outputJson).not.toContain("Project memory");
      const projected = await service.readPanel<{ logs: Array<{ outputJson: string }> }>("logs", [{ tools: ["memory_search"] }]);
      expect(JSON.parse(projected.data.logs[0]!.outputJson)).toMatchObject({
        stats: { ranked: 2, finalReturned: 1 }
      });
      const logDetail = await fetch(`http://127.0.0.1:${address.port}/api/v1/panel/logs/${searchLogs[0]!.id}`, {
        headers: { authorization: "Bearer replay-test" }
      });
      expect(logDetail.status).toBe(200);
      expect(await logDetail.json()).toMatchObject({ projectRecallScope });
      db.db.prepare("UPDATE api_logs SET output_json = json_remove(output_json, '$.jointRanking') WHERE id = ?")
        .run(searchLogs[0]!.id);
      db.db.prepare("UPDATE recall_events SET request_json = json_set(request_json, '$.recallEvidence.hits', json(?)) WHERE id = ?")
        .run(JSON.stringify([{ id: "trace_legacy" }]), JSON.parse(searchLogs[0]!.inputJson).searchEventId);
      const historical = await fetch(`http://127.0.0.1:${address.port}/api/v1/panel/logs/${searchLogs[0]!.id}`, {
        headers: { authorization: "Bearer replay-test" }
      });
      const history = await historical.json() as { log: { outputJson: string } };
      expect(JSON.parse(history.log.outputJson)).toMatchObject({
        injectedLocalIds: ["trace_legacy"], injectedProjectMemories: projectMemories
      });
      const check = first.projectMemory.replay;
      expect(check).toEqual({ scope, turnId: "one", local: [] });
      const validate = async (entry: object) => (await post("project-memory/validate", { sessionId, checks: [entry] })).valid;
      expect(await validate(check)).toEqual([scope]);
      expect(await validate({ ...check, local: [["removed", "revision"]] })).toEqual([]);
      const req = { namespace: { source: "memmy-agent", profileId: "default", userId: "local-user" } };
      const memory = service.addMemory({ ...req, layer: "L1", content: "original trace" });
      const local = service.projectReplayAccess([memory.id], req);
      expect(local).toHaveLength(1);
      db.db.prepare("UPDATE memories SET version = version + 1, updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), memory.id);
      expect(await validate({ ...check, local })).toEqual([scope]);
      db.db.prepare("UPDATE memories SET status = 'resolving' WHERE id = ?").run(memory.id);
      const resolving = service.projectReplayAccess([memory.id], req);
      expect(resolving).toHaveLength(1);
      expect(await validate({ ...check, local: resolving })).toEqual([scope]);
      db.db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(memory.id);
      expect(await validate({ ...check, local: resolving })).toEqual([]);
      expect(await validate({ ...check, local })).toEqual([]);
      call.mockResolvedValueOnce({ scopes: [] });
      expect(await validate(check)).toEqual([]);
      expect(search).toHaveBeenCalledOnce();
      expect(rank).toHaveBeenCalledOnce();
    });
    db.close();
  });

  it.each(["during", "after"])("merges project-only recall and local diagnostics when local search finishes %s the fallback", async (timing) => {
    const { db, service } = createTestService();
    const projectMemory = new DesktopProjectMemory();
    vi.spyOn(projectMemory, "call").mockResolvedValue({});
    vi.spyOn(projectMemory, "searchTurn").mockResolvedValue({
      project_mem: { decisions: [{ id: "decision_backup", project_id: "p", content: "Shared backup rule" }] }
    });
    let rankingStarted!: () => void;
    let releaseRanking!: () => void;
    const rankingStart = new Promise<void>(resolve => { rankingStarted = resolve; });
    const rankingGate = new Promise<void>(resolve => { releaseRanking = resolve; });
    vi.spyOn(service, "rankProjectRecall").mockImplementation(async () => {
      rankingStarted();
      await rankingGate;
      return { indices: [0], status: [] };
    });
    vi.spyOn(service, "startTurn").mockRejectedValueOnce(new Error("local unavailable"));
    const server = createMemoryHttpServer({ auth: { localServiceToken: "project-test" }, service, projectMemory });
    await withServerClosed(server, async () => {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected TCP address");
      const post = async (path: string, fields: Record<string, unknown>) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/${path}`, {
          method: "POST", headers: { "content-type": "application/json", authorization: "Bearer project-test" },
          body: JSON.stringify({ adapterId: "memmy-agent", source: "memmy-agent", ...fields })
        });
        expect(response.status).toBe(200);
        return await response.json() as {
          sessionId: string; searchEventId: string; sourceMemoryIds: string[]; status: string[];
          projectMemory?: { selectedIds: string[] };
        };
      };
      const { sessionId } = await post("sessions/open", {});
      const turn = { sessionId, turnId: "project-fallback", query: "How do we run backups?" };
      const resultPending = post("turns/start", turn);
      await rankingStart;
      const finishLocal = () => service.startTurn({ ...turn, prepareProjectRecall: { available: Promise.resolve(true) } });
      if (timing === "during") await finishLocal();
      releaseRanking();
      const result = await resultPending;
      if (timing === "after") await finishLocal();
      expect(result.status).toContain("local_unavailable");
      expect(result.sourceMemoryIds).toEqual([]);
      expect(result.projectMemory?.selectedIds).toEqual(["decision_backup"]);
      const projectMemories = [{ id: "decision_backup", projectId: "p", kind: "decisions" }];
      const evidence = async () => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/memory/recalls/${turn.turnId}`, {
          headers: { authorization: "Bearer project-test" }
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await evidence()).toMatchObject({ recallEventId: result.searchEventId, hits: [], projectMemories });
      const outputForFallback = () => {
        const logs = service.apiLogs({ tools: ["memory_search"] }).logs;
        expect(logs).toHaveLength(1);
        expect(JSON.parse(logs[0]!.inputJson)).toMatchObject({
          turnId: turn.turnId, searchEventId: result.searchEventId
        });
        return logs[0]!.outputJson;
      };
      expect(JSON.parse(outputForFallback())).toMatchObject({
        injectedProjectMemories: projectMemories, candidates: [], stats: { injectedCount: 0, raw: 0 }
      });
      expect(outputForFallback()).not.toContain("Shared backup rule");
      const recallApplied = timing === "after";
      await post(`turns/${turn.turnId}/complete`, { ...turn, answer: "Recorded response", recallApplied });
      if (recallApplied) expect(await evidence()).toMatchObject({ projectMemories });
      else expect(await evidence()).not.toHaveProperty("projectMemories");
      expect(JSON.parse(outputForFallback())).toMatchObject({
        injectedProjectMemories: recallApplied ? projectMemories : [],
        jointRanking: { kept: [{ project: projectMemories[0] }], llmApplied: false, llmFiltered: [] }
      });
    });
    db.close();
  });

  it("preserves lifecycle routing fields across the REST boundary", async () => {
    const { db, service } = createTestService();
    const analyticsEvents: string[] = [];
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      pluginRuntimeAnalytics: {
        track(eventName) {
          analyticsEvents.push(eventName);
        },
        async trackAwait(eventName) {
          analyticsEvents.push(eventName);
        },
        async flush() {}
      }
    });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = "http://127.0.0.1:" + address.port + "/api/v1";

    const openedResponse = await fetch(baseUrl + "/sessions/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "cursor-memory-http-fields",
        source: "cursor",
        workspacePath: "/tmp/hook-workspace"
      })
    });
    const opened = await openedResponse.json() as { sessionId: string };
    expect(openedResponse.status).toBe(200);
    const beforeStart = {
      episodes: (db.db.prepare("SELECT COUNT(*) AS count FROM episodes").get() as { count: number }).count,
      rawTurns: (db.db.prepare("SELECT COUNT(*) AS count FROM raw_turns").get() as { count: number }).count,
      recalls: (db.db.prepare("SELECT COUNT(*) AS count FROM recall_events").get() as { count: number }).count,
      apiLogs: (db.db.prepare("SELECT COUNT(*) AS count FROM api_logs").get() as { count: number }).count,
      idempotency: (db.db.prepare("SELECT COUNT(*) AS count FROM idempotency_keys").get() as { count: number }).count
    };

    const startRequestBody = {
      adapterId: "memmy-cursor-hook",
      requestId: "cursor-start:http-fields",
      source: "cursor",
      sessionId: opened.sessionId,
      turnId: "cursor-http-turn",
      query: "Continue the hook lifecycle repair",
      layers: ["L2"],
      contextHints: {
        agentIdentity: "cursor-agent",
        hostProvider: "cursor"
      },
      contextBudget: 37
    };
    const startResponse = await fetch(baseUrl + "/turns/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(startRequestBody)
    });
    const started = await startResponse.json() as {
      searchEventId: string;
      turnId: string;
    };
    expect(startResponse.status).toBe(200);
    expect(started.turnId).toBe("cursor-http-turn");
    expect(started).not.toHaveProperty("episodeId");
    const afterFirstStart = {
      episodes: (db.db.prepare("SELECT COUNT(*) AS count FROM episodes").get() as { count: number }).count,
      rawTurns: (db.db.prepare("SELECT COUNT(*) AS count FROM raw_turns").get() as { count: number }).count,
      recalls: (db.db.prepare("SELECT COUNT(*) AS count FROM recall_events").get() as { count: number }).count,
      apiLogs: (db.db.prepare("SELECT COUNT(*) AS count FROM api_logs").get() as { count: number }).count,
      idempotency: (db.db.prepare("SELECT COUNT(*) AS count FROM idempotency_keys").get() as { count: number }).count
    };
    expect(afterFirstStart).toEqual({
      ...beforeStart,
      recalls: beforeStart.recalls + 1,
      apiLogs: beforeStart.apiLogs + 1,
      idempotency: beforeStart.idempotency + 1
    });
    expect(db.db.prepare(
      `SELECT episode_id, assistant_text, status
       FROM raw_turns
       WHERE session_id = ? AND turn_id = ?`
    ).get(opened.sessionId, started.turnId)).toBeUndefined();
    expect(db.db.prepare(
      `SELECT tool_name, json_extract(input_json, '$.retrievalMode') AS retrieval_mode
       FROM api_logs
       ORDER BY id DESC
       LIMIT 1`
    ).get()).toEqual({
      tool_name: "memory_search",
      retrieval_mode: "turn_start"
    });
    expect(db.db.prepare(
      "SELECT layers_json FROM recall_events WHERE id = ?"
    ).get(started.searchEventId)).toEqual({ layers_json: '["L2"]' });
    const duplicateStartResponse = await fetch(baseUrl + "/turns/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(startRequestBody)
    });
    const duplicateStarted = await duplicateStartResponse.json() as {
      searchEventId: string;
      turnId: string;
    };
    expect(duplicateStartResponse.status).toBe(200);
    expect(duplicateStarted).toMatchObject(started);
    expect({
      episodes: (db.db.prepare("SELECT COUNT(*) AS count FROM episodes").get() as { count: number }).count,
      rawTurns: (db.db.prepare("SELECT COUNT(*) AS count FROM raw_turns").get() as { count: number }).count,
      recalls: (db.db.prepare("SELECT COUNT(*) AS count FROM recall_events").get() as { count: number }).count,
      apiLogs: (db.db.prepare("SELECT COUNT(*) AS count FROM api_logs").get() as { count: number }).count,
      idempotency: (db.db.prepare("SELECT COUNT(*) AS count FROM idempotency_keys").get() as { count: number }).count
    }).toEqual(afterFirstStart);
    expect(analyticsEvents).toEqual([
      "memory_plugin_hook_recall_started",
      "memory_plugin_hook_recall_succeeded",
      "memory_plugin_hook_recall_started",
      "memory_plugin_hook_recall_succeeded"
    ]);

    const completeResponse = await fetch(baseUrl + "/turns/cursor-http-turn/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        adapterId: "memmy-cursor-hook",
        requestId: "cursor-complete:http-fields",
        source: "cursor",
        sessionId: opened.sessionId,
        query: "Continue the hook lifecycle repair",
        answer: "The lifecycle now reuses its started turn and episode.",
        tags: ["hook-lifecycle"],
        artifacts: [{
          kind: "file",
          uri: "file:///tmp/hook-report.md",
          name: "hook-report.md"
        }],
        sourceMemoryIds: ["memory-from-turn-start"],
        status: "succeeded"
      })
    });
    const completed = await completeResponse.json() as { episodeId: string; rawTurnId: string };
    expect(completeResponse.status).toBe(200);
    expect(completed.episodeId).toMatch(/^episode_/u);

    const sessionRow = db.db.prepare(
      "SELECT source, profile_id, workspace_path FROM sessions WHERE id = ?"
    ).get(opened.sessionId) as {
      source: string;
      profile_id: string;
      workspace_path: string;
    };
    expect(sessionRow).toMatchObject({
      source: "cursor",
      profile_id: "default",
      workspace_path: "/tmp/hook-workspace"
    });

    const rawTurn = db.db.prepare(
      "SELECT episode_id, source_memory_ids_json FROM raw_turns WHERE id = ?"
    ).get(completed.rawTurnId) as { episode_id: string; source_memory_ids_json: string };
    expect(rawTurn.episode_id).toBe(completed.episodeId);
    expect(JSON.parse(rawTurn.source_memory_ids_json)).toEqual(["memory-from-turn-start"]);
    const artifactCount = db.db.prepare(
      "SELECT COUNT(*) AS count FROM artifacts WHERE raw_turn_id = ?"
    ).get(completed.rawTurnId) as { count: number };
    expect(artifactCount.count).toBe(1);

    });
    db.close();
  });

  it("auto-drains REST turn.complete embedding jobs", async () => {
    const embeddingTexts: string[] = [];
    const { db, service } = createTestService({
      llm: createBatchReflectionLlm([], "remember auto worker embeddings"),
      embedder: createCapturingEmbedder(embeddingTexts)
    });
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const sessionResponse = await fetch(`${baseUrl}/sessions/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        namespace: {
          source: "openclaw",
          profileId: "default",
          userId: "auto-worker-user"
        },
        sessionId: "openclaw-memory-agent:auto-worker"
      })
    });
    const session = await sessionResponse.json() as { sessionId: string };
    const completeResponse = await fetch(`${baseUrl}/turns/turn-auto-worker/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: session.sessionId,
        query: "remember auto worker embeddings",
        answer: "embedding jobs should drain after REST turn complete"
      })
    });
    const complete = await completeResponse.json() as { episodeId: string; l1MemoryId: string };
    expect(completeResponse.status).toBe(200);

    const closeResponse = await fetch(
      `${baseUrl}/sessions/${encodeURIComponent(session.sessionId)}/close`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      }
    );
    expect(closeResponse.status).toBe(200);
    await expect(closeResponse.json()).resolves.toMatchObject({
      ok: true,
      sessionId: session.sessionId,
      status: "closed",
      closedEpisodeIds: expect.any(Array),
      changeSeq: expect.any(Number),
      syncCursor: expect.any(String)
    });

    await waitFor(() => {
      const row = db.db.prepare(
        `SELECT embedding_dim
         FROM memory_vector_entries
         WHERE memory_id = ? AND vector_field = 'vec_summary'`
      ).get(complete.l1MemoryId) as { embedding_dim: number } | undefined;
      return row?.embedding_dim === 3;
    });
    expect(embeddingTexts.length).toBeGreaterThan(0);

    });
    db.close();
  });

  it("auto-drains L3 World Model jobs frozen by a REST session.close with no open episode", async () => {
    // L3 jobs wait in the queue while no evolution model is configured, so configure one.
    const { db, service } = createTestService({ skillLlm: createDeterministicSummaryLlm("unused") });
    const opened = service.openSession({
      l3WorldModelProtocolVersion: 2,
      l3WorldModelTransition: "resume_only",
      namespace: {
        source: "codex",
        profileId: "default",
        sessionKey: "auto-worker-l3-close-session",
        userId: "auto-worker-l3-close-user"
      }
    });
    const first = (await service.completeTurn("turn-auto-worker-l3-close", {
      sessionId: opened.sessionId,
      query: "Configure nginx TLS for the service",
      answer: "Use port 443 and verify the certificate chain."
    }));
    const ended = (await service.completeTurn("turn-auto-worker-l3-close-end", {
      sessionId: opened.sessionId,
      query: "结束会话",
      answer: "好的，本话题到这里结束。"
    }));
    expect(ended.closedEpisodeIds).toEqual([assignedEpisodeId(service, first)]);
    await service.runWorkerOnce(20);
    const l3Jobs = () => db.db.prepare(
      `SELECT status, attempts
       FROM evolution_jobs
       WHERE job_type = 'l3_world_model_update'`
    ).all() as Array<{ status: string; attempts: number }>;
    expect(l3Jobs()).toEqual([]);

    // Keep the startup fallback out of the wait window so only session.close can wake the worker.
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const closeResponse = await fetch(
      `${baseUrl}/sessions/${encodeURIComponent(opened.sessionId)}/close`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      }
    );
    expect(closeResponse.status).toBe(200);
    await expect(closeResponse.json()).resolves.toMatchObject({
      ok: true,
      sessionId: opened.sessionId,
      status: "closed",
      closedEpisodeIds: []
    });
    expect(l3Jobs()).toHaveLength(1);

    // The job ran once; a failed L3 run goes back to the queue to retry later.
    await waitFor(() => l3Jobs().every((job) => job.attempts > 0 && job.status !== "leased"));

    });
    db.close();
  });

  it("auto-closes idle episodes after a REST turn.complete", async () => {
    const { db, service } = createTestService();
    const idleSession = service.openSession({
      namespace: {
        source: "openclaw",
        profileId: "default",
        userId: "auto-idle-account-user",
        sessionKey: "auto-idle-session"
      }
    });
    const idleTurn = (await service.completeTurn("turn-auto-idle-old", {
      sessionId: idleSession.sessionId,
      query: "Remember the old task",
      answer: "The old task is recorded."
    }));
    await service.runWorkerOnce(20);
    setRawTurnActivityAt(
      db,
      idleTurn.rawTurnId,
      new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
    );

    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
    const sessionResponse = await fetch(`${baseUrl}/sessions/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        namespace: {
          source: "openclaw",
          profileId: "default",
          userId: "auto-idle-local-user",
          sessionKey: "auto-idle-trigger-session"
        }
      })
    });
    const triggerSession = await sessionResponse.json() as { sessionId: string };
    const completeResponse = await fetch(`${baseUrl}/turns/turn-auto-idle-trigger/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: triggerSession.sessionId,
        query: "Start the new task",
        answer: "The new task has started."
      })
    });
    expect(completeResponse.status).toBe(200);

    await waitFor(() => {
      const episode = db.db.prepare(
        `SELECT status
         FROM episodes
         WHERE id = ?`
      ).get(assignedEpisodeId(service, idleTurn)) as { status: string } | undefined;
      return episode?.status === "closed";
    });
    const reflection = db.db.prepare(
      `SELECT COUNT(*) AS count
       FROM evolution_jobs
       WHERE episode_id = ?
         AND job_type = 'reflection'`
    ).get(assignedEpisodeId(service, idleTurn)) as { count: number };
    expect(reflection.count).toBe(1);

    });
    db.close();
  });

  it("auto-closes idle episodes after a REST memory.add", async () => {
    const { db, service } = createTestService({ mode: "local" });
    const idleSession = service.openSession({
      namespace: {
        source: "memmy",
        profileId: "default",
        userId: "memory-add-account-user",
        sessionKey: "memory-add-idle-session"
      }
    });
    const idleTurn = (await service.completeTurn("turn-memory-add-idle-old", {
      sessionId: idleSession.sessionId,
      query: "Remember the old memory add task",
      answer: "The old memory add task is recorded."
    }));
    await service.runWorkerOnce(20);
    setRawTurnActivityAt(
      db,
      idleTurn.rawTurnId,
      new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
    );

    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
    const addResponse = await fetch(`${baseUrl}/memory/add`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        namespace: {
          source: "codex",
          profileId: "default",
          userId: "memory-add-local-user"
        },
        content: "A new direct memory arrived.",
        createdAt: "2025-01-01T00:00:00.000Z"
      })
    });
    const added = await addResponse.json() as { id: string };
    expect(addResponse.status).toBe(200);

    await waitFor(() => {
      const episode = db.db.prepare(
        `SELECT status
         FROM episodes
         WHERE id = ?`
      ).get(assignedEpisodeId(service, idleTurn)) as { status: string } | undefined;
      return episode?.status === "closed";
    });
    const closedEpisode = db.db.prepare(
      `SELECT meta_json
       FROM episodes
       WHERE id = ?`
    ).get(assignedEpisodeId(service, idleTurn)) as { meta_json: string };
    expect(JSON.parse(closedEpisode.meta_json)).toMatchObject({
      closeReason: "idle_timeout",
      triggerSource: "memory.add",
      triggerMemoryId: added.id
    });
    const reflection = db.db.prepare(
      `SELECT COUNT(*) AS count
       FROM evolution_jobs
       WHERE episode_id = ?
         AND job_type = 'reflection'`
    ).get(assignedEpisodeId(service, idleTurn)) as { count: number };
    expect(reflection.count).toBe(1);

    });
    db.close();
  });

  it("auto-drains queued jobs when the REST server starts", async () => {
    const embeddingTexts: string[] = [];
    const { db, service } = createTestService({
      llm: createBatchReflectionLlm([], "remember queued startup embeddings"),
      embedder: createCapturingEmbedder(embeddingTexts)
    });
    const namespace = {
      source: "openclaw",
      profileId: "default",
      userId: "auto-worker-start-user"
    };
    const session = service.openSession({
      namespace,
      sessionId: "openclaw-memory-agent:auto-worker-start"
    });
    const complete = (await service.completeTurn("turn-auto-worker-start", {
      sessionId: session.sessionId,
      query: "remember queued startup embeddings",
      answer: "queued jobs should drain when the server starts"
    }));
    const queuedRow = db.db.prepare(
      `SELECT embedding_dim
       FROM memory_vector_entries
       WHERE memory_id = ? AND vector_field = 'vec_summary'`
    ).get(complete.l1MemoryId) as { embedding_dim: number } | undefined;
    expect(queuedRow).toBeUndefined();
    service.closeSession(session.sessionId);

    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 0 });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    await waitFor(() => {
      const row = db.db.prepare(
        `SELECT embedding_dim
         FROM memory_vector_entries
         WHERE memory_id = ? AND vector_field = 'vec_summary'`
      ).get(complete.l1MemoryId) as { embedding_dim: number } | undefined;
      return row?.embedding_dim === 3;
    });
    expect(embeddingTexts.length).toBeGreaterThan(0);

    });
    db.close();
  });

  it("wakes the worker when a pending embedding retry becomes due", async () => {
    const embeddingTexts: string[] = [];
    const { db, service } = createTestService({
      embedder: createCapturingEmbedder(embeddingTexts)
    });
    const repos = new Repositories(db.db);
    const memory = service.addMemory({
      namespace: { source: "codex", profileId: "default", userId: "retry-timer-user" },
      layer: "L2",
      title: "retry timer policy",
      content: "retry this embedding when its backoff expires"
    });
    const retry = repos.runtime.enqueueEmbeddingRetry({
      targetKind: "policy",
      targetId: memory.id,
      vectorField: "vec",
      sourceText: "Summary: retry this embedding when its backoff expires",
      now: Date.now() + 100
    });

    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 0 });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    await waitFor(() => repos.runtime.getEmbeddingRetry(retry.id)?.status === "succeeded", 2_000);
    expect(repos.runtime.getEmbeddingRetry(retry.id)?.status).toBe("succeeded");
    expect(db.db.prepare(
      `SELECT embedding_dim
       FROM memory_vector_entries
       WHERE memory_id = ? AND vector_field = 'vec'`
    ).get(memory.id)).toEqual({ embedding_dim: 3 });
    expect(embeddingTexts).toContain("Summary: retry this embedding when its backoff expires");

    });
    db.close();
  });

  it("reconciles interrupted, missing, and terminally failed processing jobs on startup", async () => {
    const embeddingTexts: string[] = [];
    const { db, service } = createTestService({
      embedder: createCapturingEmbedder(embeddingTexts),
      llm: createDeterministicSummaryLlm("resumed import summary")
    });
    const repos = new Repositories(db.db);
    const namespace = {
      source: "codex",
      profileId: "default",
      userId: "startup-reconcile-user"
    };

    const interruptedMemory = addAgentSourceImport(
      service,
      namespace,
      "resume an interrupted evolution embedding job",
      "startup-interrupted"
    );
    await runUntilQueuedEmbedding(service, repos, interruptedMemory.id);
    expect(repos.runtime.getPendingJob(interruptedMemory.id, "embedding")?.jobType).toBe("embedding");
    const [interruptedJob] = repos.runtime.leaseQueuedJobs(1, 600, [interruptedMemory.id]);
    expect(interruptedJob?.jobType).toBe("embedding");
    // Startup recovery must wait for expiry rather than revoke a valid owner.
    db.db.prepare("UPDATE evolution_jobs SET leased_until = ? WHERE id = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), interruptedJob!.id);

    const failedMemory = addAgentSourceImport(
      service,
      namespace,
      "retry a terminal embedding failure on startup",
      "startup-failed"
    );
    await runUntilQueuedEmbedding(service, repos, failedMemory.id);
    const failedMemoryJob = repos.runtime.getPendingJob(failedMemory.id, "embedding");
    expect(failedMemoryJob).toBeDefined();
    repos.runtime.completeJob(failedMemoryJob!.id);
    db.db.prepare(
      `UPDATE evolution_jobs
       SET status = 'dead_letter',
           attempts = max_attempts,
           last_error = 'previous embedding worker failed',
           updated_at = ?
       WHERE id = ?`
    ).run(new Date().toISOString(), failedMemoryJob!.id);
    repos.processing.update(failedMemory.id, {
      state: "failed",
      stage: "embedding",
      activeJobId: null,
      attemptCount: failedMemoryJob!.maxAttempts,
      retryAction: "retry",
      errorCode: "embedding_failed",
      errorMessage: "previous embedding worker failed",
      failedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const orphanMemory = addAgentSourceImport(
      service,
      namespace,
      "repair an indexing memory whose embedding task disappeared",
      "startup-orphan"
    );
    await runUntilQueuedEmbedding(service, repos, orphanMemory.id);
    const orphanMemoryJob = repos.runtime.getPendingJob(orphanMemory.id, "embedding");
    expect(orphanMemoryJob).toBeDefined();
    repos.runtime.completeJob(orphanMemoryJob!.id);

    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 0 });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    const repairedMemoryIds = [interruptedMemory.id, failedMemory.id, orphanMemory.id];
    await waitFor(() => {
      const row = db.db.prepare(
        `SELECT COUNT(*) AS count
         FROM memory_vector_entries
         WHERE memory_id IN (?, ?, ?)
           AND vector_field = 'vec_summary'`
      ).get(...repairedMemoryIds) as { count: number };
      return row.count === repairedMemoryIds.length;
    }, 2_000);

    expect(repos.runtime.getJob(interruptedJob!.id)?.status).toBe("succeeded");
    expect(repos.processing.get(interruptedMemory.id)?.state).toBe("ready");
    expect(repos.processing.get(failedMemory.id)?.state).toBe("ready");
    expect(repos.processing.get(orphanMemory.id)?.state).toBe("ready");
    expect(repos.memories.hasVector(failedMemory.id, "vec_summary")).toBe(true);
    const failedMemoryJobs = db.db.prepare(
      `SELECT status
       FROM evolution_jobs
       WHERE target_memory_id = ? AND job_type = 'embedding'
       ORDER BY created_at ASC, id ASC`
    ).all(failedMemory.id) as Array<{ status: string }>;
    expect(failedMemoryJobs.map((job) => job.status)).toEqual(["dead_letter", "succeeded"]);

    });
    db.close();
  });

  it("serves the admin reload-config endpoint with admin scope", async () => {
    const root = mkdtempSync(join(tmpdir(), "mindock-memory-http-reload-"));
    roots.push(root);
    const db = new MemoryDb({
      path: join(root, "memory.sqlite")
    });
    const service = createTestMemoryService({
      db,
      mode: "dev",
      config: DEFAULT_MEMMY_CONFIG,
      configLoader: () => ({ config: accountRuntimeConfig() })
    });
    const reconcileScanPermission = vi.fn(async () => {});
    const server = createMemoryHttpServer({
      service,
      agentSourceExecutor: { reconcileScanPermission, dispose: async () => {} } as unknown as AgentSourceExecutor,
      auth: {
        scopedApiKeys: {
          "admin-token": {
            namespace: {
              source: "codex",
              profileId: "admin-profile"
            },
            scopes: ["admin:write"]
          },
          "reader-token": {
            namespace: {
              source: "codex",
              profileId: "reader-profile"
            },
            scopes: ["memory:read"]
          }
        }
      }
    });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const endpoint = `http://127.0.0.1:${address.port}`;
    const readerResponse = await fetch(`${endpoint}/api/v1/admin/reload-config`, {
      method: "POST",
      headers: {
        authorization: "Bearer reader-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({ reason: "profile_switched" })
    });
    const client = new MemoryRestClient({
      endpoint,
      token: "admin-token"
    });

    const result = await client.reloadConfig({ reason: "profile_switched" });

    expect(readerResponse.status).toBe(403);
    expect(reconcileScanPermission).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      changed: true,
      requiresRestart: false,
      models: {
        summary: { routing: expect.stringMatching(/^(follow|fixed)$/) },
        evolution: { routing: expect.stringMatching(/^(follow|fixed)$/) }
      }
    });

    });
    db.close();
  });

  it("accepts a supervised shutdown request only with admin scope", async () => {
    const { db, service } = createTestService();
    let shutdownRequests = 0;
    const server = createMemoryHttpServer({
      service,
      onShutdownRequested: () => {
        shutdownRequests += 1;
      },
      auth: {
        scopedApiKeys: {
          "admin-token": {
            namespace: { source: "codex", profileId: "admin-profile" },
            scopes: ["admin:write"]
          },
          "reader-token": {
            namespace: { source: "codex", profileId: "reader-profile" },
            scopes: ["memory:read"]
          }
        }
      }
    });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP address");
    const endpoint = `http://127.0.0.1:${address.port}/api/v1/admin/shutdown`;

    const denied = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer reader-token", "content-type": "application/json" },
      body: "{}"
    });
    expect(denied.status).toBe(403);
    expect(shutdownRequests).toBe(0);

    const accepted = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer admin-token", "content-type": "application/json" },
      body: "{}"
    });
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toMatchObject({ accepted: true });
    await waitFor(() => shutdownRequests === 1);

    });
    db.close();
  });

  it("applies REST auth principal scope and validates DTOs", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({
      service,
      auth: {
        cloudAccessTokens: {
          "cloud-token": {
            source: "codex",
            profileId: "cloud-profile",
            userId: "cloud-user",
            projectId: "cloud-project",
            workspaceId: "cloud-workspace"
          }
        }
      }
    });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const unauthorized = await fetch(`${baseUrl}/memory/search`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({ query: "test" })
    });
    expect(unauthorized.status).toBe(401);

    const invalidSearch = await fetch(`${baseUrl}/memory/search`, {
      method: "POST",
      headers: {
        authorization: "Bearer cloud-token",
        "content-type": "application/json",
        "x-request-id": "req-invalid-search"
      },
      body: JSON.stringify({})
    });
    const invalidSearchBody = await invalidSearch.json() as {
      error: { code: string; requestId?: string };
    };
    expect(invalidSearch.status).toBe(400);
    expect(invalidSearchBody.error.code).toBe("invalid_argument");
    expect(invalidSearchBody.error.requestId).toBe("req-invalid-search");

    const crossNamespace = await fetch(`${baseUrl}/sessions/open`, {
      method: "POST",
      headers: {
        authorization: "Bearer cloud-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        namespace: {
          source: "codex",
          profileId: "other",
          userId: "other-user"
        }
      })
    });
    expect(crossNamespace.status).toBe(200);

    const sessionResponse = await fetch(`${baseUrl}/sessions/open`, {
      method: "POST",
      headers: {
        authorization: "Bearer cloud-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        sessionId: "cloud-host-session"
      })
    });
    const session = await sessionResponse.json() as {
      sessionId: string;
      status: string;
      resumed: boolean;
    };
    expect(sessionResponse.status).toBe(200);
    expect(session.status).toBe("open");
    expect(session.resumed).toBe(false);

    });
    db.close();
  });

  it("passes REST search tags and limit through to recall", async () => {
    const { db, service } = createTestService({
      llm: createDeterministicSummaryLlm("shared beach trip detail")
    });
    const repos = new Repositories(db.db);
    const namespace = {
      source: "locomo-eval",
      profileId: "preloaded-direct",
      userId: "local-user"
    };
    const memories = [
      service.addMemory({
        namespace,
        layer: "L1",
        title: "conv-26 beach memory one",
        tags: ["locomo", "conv-26"],
        content: "Melanie and Caroline discussed a shared beach trip detail for LoCoMo filtering."
      }),
      service.addMemory({
        namespace,
        layer: "L1",
        title: "conv-26 beach memory two",
        tags: ["locomo", "conv-26"],
        content: "Melanie and Caroline discussed another shared beach trip detail for LoCoMo filtering."
      }),
      service.addMemory({
        namespace,
        layer: "L1",
        title: "conv-30 beach memory",
        tags: ["locomo", "conv-30"],
        content: "Jon and Gina discussed a shared beach trip detail for LoCoMo filtering."
      })
    ];
    for (const memory of memories) {
      await runUntilSummaryIndexed(service, repos, memory.id);
    }
    expect(memories.every((memory) => repos.memories.hasVector(memory.id, "vec_summary"))).toBe(true);
    expect(memories.map((memory) => repos.processing.get(memory.id)?.state)).toEqual(["ready", "ready", "ready"]);
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const response = await fetch(`${baseUrl}/memory/search`, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        namespace,
        query: "shared beach trip detail",
        layers: ["L1"],
        tags: ["conv-26"],
        limit: 1,
        contextBudget: 512,
        verbose: true
      })
    });
    const body = await response.json() as {
      debug: {
        hits: Array<{ id: string; tags: string[] }>;
      };
    };

    expect(response.status).toBe(200);
    expect(body.debug.hits).toHaveLength(1);
    expect(body.debug.hits[0]?.tags).toContain("conv-26");
    expect(body.debug.hits[0]?.tags).not.toContain("conv-30");

    });
    db.close();
  });

  it("enforces scoped API permissions, idempotency, and device resource namespace boundaries", async () => {
    const { db, service } = createTestService();
    const server = createMemoryHttpServer({
      service,
      auth: {
        scopedApiKeys: {
          "writer-a": {
            namespace: {
              source: "codex",
              profileId: "profile-a",
              userId: "user-a",
              workspaceId: "workspace-a"
            },
            scopes: ["memory:read", "memory:write", "panel:read"]
          },
          "reader-a": {
            namespace: {
              source: "codex",
              profileId: "profile-a",
              userId: "user-a",
              workspaceId: "workspace-a"
            },
            scopes: ["memory:read", "panel:read"]
          },
          "reader-b": {
            namespace: {
              source: "codex",
              profileId: "profile-b",
              userId: "user-b",
              workspaceId: "workspace-b"
            },
            scopes: ["memory:read", "panel:read"]
          }
        }
      }
    });
    await withServerClosed(server, async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const readOnlyCreate = await fetch(`${baseUrl}/sessions/open`, {
      method: "POST",
      headers: {
        authorization: "Bearer reader-b",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        adapterId: "rest-test",
        requestId: "session-readonly"
      })
    });
    expect(readOnlyCreate.status).toBe(403);

    const createBody = {
      adapterId: "rest-test",
      requestId: "session-create",
      sessionId: "host-a"
    };
    const createdResponse = await fetch(`${baseUrl}/sessions/open`, {
      method: "POST",
      headers: {
        authorization: "Bearer writer-a",
        "content-type": "application/json"
      },
      body: JSON.stringify(createBody)
    });
    const created = await createdResponse.json() as {
      sessionId: string;
      status: string;
      duplicate?: boolean;
    };
    expect(createdResponse.status).toBe(200);
    expect(created.status).toBe("open");
    expect(created.duplicate).toBeUndefined();

    const duplicateSessionResponse = await fetch(`${baseUrl}/sessions/open`, {
      method: "POST",
      headers: {
        authorization: "Bearer writer-a",
        "content-type": "application/json"
      },
      body: JSON.stringify(createBody)
    });
    const duplicateSession = await duplicateSessionResponse.json() as {
      sessionId: string;
      duplicate?: boolean;
    };
    expect(duplicateSessionResponse.status).toBe(200);
    expect(duplicateSession.sessionId).toBe(created.sessionId);
    expect(duplicateSession.duplicate).toBeUndefined();

    const completeResponse = await fetch(`${baseUrl}/turns/turn-scope/complete`, {
      method: "POST",
      headers: {
        authorization: "Bearer writer-a",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        adapterId: "rest-test",
        requestId: "turn-scope-complete",
        sessionId: created.sessionId,
        query: "write a scoped trace",
        answer: "stored scoped trace"
      })
    });
    const complete = await completeResponse.json() as {
      episodeId: string;
      l1MemoryId: string;
      rawTurnId: string;
      changeSeq: number;
    };
    expect(completeResponse.status).toBe(200);
    expect(complete.changeSeq).toBeGreaterThan(0);

    const writerItemsResponse = await fetch(baseUrl + "/panel/items?layer=L1", {
      headers: {
        authorization: "Bearer writer-a"
      }
    });
    const writerItems = await writerItemsResponse.json() as {
      items: Array<{ id: string }>;
    };
    expect(writerItemsResponse.status).toBe(200);
    expect(writerItems.items.map((item) => item.id)).toContain(complete.l1MemoryId);

    const writerGet = await fetch(baseUrl + "/memory/" + complete.l1MemoryId, {
      headers: { authorization: "Bearer writer-a" }
    });
    expect(writerGet.status).toBe(200);
    expect((await writerGet.json() as { id: string }).id).toBe(complete.l1MemoryId);

    const crossUserGet = await fetch(baseUrl + "/memory/" + complete.l1MemoryId, {
      headers: {
        authorization: "Bearer reader-b"
      }
    });
    const crossUserBody = await crossUserGet.json() as { error: { code: string } };
    expect(crossUserGet.status).toBe(404);
    expect(crossUserBody.error.code).toBe("not_found");
    });
    db.close();
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
