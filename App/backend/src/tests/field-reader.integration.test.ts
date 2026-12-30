import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { createMemoryHttpServer, closeMemoryHttpServer } from "../../../../Memory/src/server/http.js";
import { createMemoryServiceFixture } from "../../../../Memory/tests/fixtures/memory-service-fixture.js";
import { DEVICE_MEMORY_OWNER } from "../../../../Memory/src/service/namespace/memory-owner.js";
import { indexFieldItem } from "../../../../Memory/src/service/l3-field/field-index.js";
import { Repositories } from "../../../../Memory/src/storage/repositories.js";
import { createHttpMemoryClient } from "../adapters/outbound/memory-client/http-memory-client.js";
import { registerPanelRoutes } from "../adapters/inbound/local-api/routes/agent-runtime/panel.js";
import type { AgentRuntimeRouteDeps } from "../adapters/inbound/local-api/routes/agent-runtime/index.js";
import { createPanelService } from "../services/panel-service.js";

const fixture = createMemoryServiceFixture();
afterEach(fixture.cleanup);

it("authorizes local field reads and item deletion across the desktop and Memory HTTP boundaries", async () => {
  const { service, db, root } = fixture.createTestService({});
  const repos = new Repositories(db.db);
  const { unitKey } = repos.l3Field.ensureMachineUnit({ userId: DEVICE_MEMORY_OWNER, machineId: "f".repeat(64) });
  const item = repos.l3Field.insertItem({
    unitKey,
    kind: "env_fact",
    content: "The system Python has no YAML module.",
    evidence: { fragmentIds: [], l1MemoryIds: [] },
    evidenceAt: "2026-01-01T00:00:00.000Z"
  });
  repos.l3Field.refreshSnapshot(unitKey);
  indexFieldItem(repos, item.id);
  const memory = createMemoryHttpServer({
    service,
    configPath: root + "/test.json",
    auth: {
      localServiceToken: "memory-local-test",
      cloudAccessTokens: {
        "cloud-test": { userId: "a", source: "codex", profileId: "default" }
      }
    },
    workerStartupFallbackMs: 3600000,
    workerPostHealthDelayMs: 3600000,
    workerIdlePollMs: 3600000,
    startAgentSourceAutomation: false
  });
  const app = Fastify();
  try {
    await new Promise<void>((resolve, reject) => {
      memory.once("error", reject);
      memory.listen(0, "127.0.0.1", resolve);
    });
    const address = memory.address();
    if (!address || typeof address === "string") throw new Error("No Memory listener");
    const client = (token: string) =>
      createHttpMemoryClient({
        baseUrl: "http://127.0.0.1:" + address.port,
        token,
        timeoutMs: 5000,
        maxRetries: 0
      });
    const panel = createPanelService({ memoryClient: client("memory-local-test"), getUserId: () => "a" });
    registerPanelRoutes(app, {
      services: { panel },
      authenticateRuntimeToken: async (request, reply) => {
        if (request.headers["x-memmy-local-token"] !== "desktop-local-test")
          return reply.code(401).send({ error: "unauthorized" });
      }
    } as unknown as AgentRuntimeRouteDeps);
    const url = "/api/v1/panel/fields";
    const post = async (payload: Record<string, unknown>) => {
      const result = await app.inject({
        method: "POST",
        url,
        payload,
        headers: { "x-memmy-local-token": "desktop-local-test" }
      });
      expect(result.statusCode).toBe(200);
      return result.json();
    };
    expect((await app.inject({ method: "POST", url, payload: { op: "catalog" } })).statusCode).toBe(401);
    await expect(client("cloud-test").panelFields({ op: "catalog" }, { userId: "a" })).rejects.toMatchObject({
      status: 403
    });
    const { projects } = await post({ op: "catalog" });
    expect(projects).toMatchObject([{ kind: "machine", count: 1 }]);
    const scope = projects[0].id;
    const { refs } = await post({ op: "open", scope });
    expect(refs).toMatchObject([{ id: item.id, copy: false }]);
    expect(await post({ op: "page", scope, refs })).toMatchObject({
      cards: [{ raw: item.content, evidence: [] }]
    });
    const remove = { op: "delete", scope, ref: refs[0] };
    expect(await post(remove)).toMatchObject({ ok: true });
    expect(await post(remove)).toMatchObject({ ok: false });
    expect(await post({ op: "page", scope, refs })).toMatchObject({ cards: [] });
  } finally {
    await app.close();
    await closeMemoryHttpServer(memory);
  }
});
