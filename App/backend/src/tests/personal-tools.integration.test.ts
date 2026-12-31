import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import YAML from "yaml";
import { afterEach, expect, it, vi } from "vitest";
import { createPersonalToolsClient } from "../../../frontend/desktop/src/api/personal-tools-client.js";
import { PersonalToolLoader } from "../../../memmy-agent/src/core/agent-runtime/personal-tools.js";
import type { McpState } from "../../../memmy-agent/src/core/agent-runtime/tools/mcp.js";
import { ToolRegistry } from "../../../memmy-agent/src/core/agent-runtime/tools/registry.js";
import { ToolDiscovery } from "../../../memmy-agent/src/core/agent-runtime/tool-discovery.js";
import { createLocalBackend, type LocalBackend } from "../index.js";
import { createAppStateStore } from "../infrastructure/app-state-store/index.js";
import { createPersonalToolsRepository } from "../infrastructure/app-state-store/repositories/personal-tools-repo.js";
import { createMockCloudClient } from "./support/mock-cloud-client.js";
import { createMockMemoryClient } from "./support/mock-memory-client.js";

const secret = "test-only-credential";
const input = { name: "测试查询", type: "api", method: "GET", description: "查询订单", auth: "key" } as const;
afterEach(() => {
  vi.restoreAllMocks();
});

it("persists tools through the desktop client and runs them through the live Agent registry without Composio", async ({ onTestFinished }) => {
  let backend: LocalBackend;
  const upstream = Fastify();
  const dir = mkdtempSync(join(tmpdir(), "personal-tools-"));
  onTestFinished(async () => {
    await backend?.close();
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const databasePath = join(dir, "app.sqlite");
  const memmyConfigPath = join(dir, "config.yaml");
  const store = createAppStateStore({ databasePath });
  store.repositories.bootstrap.updateAppSettings({ userMode: "byok" });
  store.close();
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/v1/plugins") return Promise.resolve(Response.json([]));
    if (url.hostname !== "127.0.0.1") throw new Error("Unexpected external request");
    return realFetch(input, init);
  });
  let loader: PersonalToolLoader | undefined;
  const start = async () => {
    backend = await createLocalBackend({
      databasePath, memmyConfigPath, runtimeConfigPath: join(dir, "runtime.json"),
      memoryClient: createMockMemoryClient(), cloudClient: createMockCloudClient(), skipAgentMcpReload: true,
      personalToolsChanged: async () => { await loader?.update(backend.getPersonalToolConfigs()); }
    });
    return createPersonalToolsClient(backend.runtimeConfig);
  };

  const requests: unknown[] = [];
  upstream.get("/redirect", async (_request, reply) => reply.redirect("/orders"));
  upstream.get("/denied", async (_request, reply) => reply.code(403).send(secret));
  upstream.all("/orders", async request => {
    requests.push({ method: request.method, query: request.query, body: request.body,
      key: request.headers["x-api-key"], auth: request.headers.authorization });
    return { answer: "order-42", echo: request.headers["x-api-key"] };
  });
  let connections = 0;
  upstream.post("/mcp", async (request, reply) => {
    if (request.headers.authorization !== "Bearer " + secret) return reply.code(401).send();
    const { id, method, params } = request.body as { id: number; method: string; params: Record<string, unknown> };
    if (method === "initialize") connections++;
    if (method === "notifications/initialized") return reply.code(202).send();
    if (method === "tools/list" && !params?.cursor) {
      return { jsonrpc: "2.0", id, result: { tools: [], nextCursor: "next" } };
    }
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : method === "tools/list"
        ? { tools: [{ name: "double", description: "Double a number", inputSchema: { type: "object", properties: { n: { type: "number" } } } }] }
        : { content: [{ type: "text", text: params.name === "double" ? String(2 * Number((params.arguments as { n: number }).n)) : "bad name" }] };
    return { jsonrpc: "2.0", id, result };
  });
  let sse: SSEServerTransport;
  upstream.get("/sse", async (request, reply) => {
    if (request.headers["x-api-key"] !== secret) return reply.code(401).send();
    reply.hijack();
    const server = new Server({ name: "sse-test", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "greet", inputSchema: { type: "object" } }]
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
      content: [{ type: "text", text: "hello " + params.arguments?.name }]
    }));
    sse = new SSEServerTransport("/messages", reply.raw);
    await server.connect(sse);
  });
  upstream.post("/messages", async (request, reply) => {
    if (request.headers["x-api-key"] !== secret) return reply.code(401).send();
    reply.hijack();
    await sse.handlePostMessage(request.raw, reply.raw, request.body);
  });
  const base = await upstream.listen({ host: "127.0.0.1", port: 0 });
  const url = base + "/orders?fixed=1";
  const log = vi.spyOn(console, "info");
  let client = await start();
  const saved = await client.save({ ...input, url, credentials: { secret } });
  expect(saved).not.toHaveProperty("credentials");
  await backend!.close();
  client = await start();
  expect(await client.list()).toEqual([saved]);
  expect((await fetch(backend!.runtimeConfig.baseUrl + "/api/v1/personal-tools")).status).toBe(401);
  const config = readFileSync(memmyConfigPath, "utf8");
  expect(config).not.toContain(secret);
  expect(YAML.parse(config).tools.mcpServers.memmy_personal).toBeUndefined();
  expect((await fetch(backend!.runtimeConfig.baseUrl + "/mcp/personal")).status).toBe(404);
  const registry = new ToolRegistry();
  const state: McpState = { mcpServers: {}, mcpStacks: {} };
  loader = new PersonalToolLoader(() => registry, state);
  onTestFinished(() => loader!.close());
  await loader.update(backend!.getPersonalToolConfigs());
  const search = (query: string) => {
    const discovery = new ToolDiscovery();
    discovery.definitions(registry.getDefinitions());
    return JSON.parse(discovery.search({ query, limit: 1 })).tools[0]?.name as string;
  };
  const initial = search("订单");
  expect(registry.toolNames).toEqual([initial]);
  expect(initial).toMatch(/^personal_api_[a-f0-9]+$/);
  expect(JSON.stringify(registry.getDefinitions())).not.toContain(url);
  expect(requests).toHaveLength(0);
  const setMode = async (userMode: string) => {
    const response = await fetch(backend!.runtimeConfig.baseUrl + "/api/app/settings", {
      method: "PATCH",
      headers: { "x-memmy-local-token": backend!.runtimeConfig.localToken, "content-type": "application/json" },
      body: JSON.stringify({ userMode })
    });
    expect(response.status).toBe(200);
  };
  await setMode("account");
  expect(registry.toolNames).toEqual([]);
  await setMode("byok");
  expect(registry.toolNames).toEqual([initial]);
  const call = (args: Record<string, unknown>) => registry.execute(search("订单"), args);
  const result = await call({ q: "测试" });
  expect(result).toContain("order-42");
  expect(result).not.toContain(secret);
  expect(requests[0]).toMatchObject({ method: "GET", key: secret, query: { fixed: "1", q: "测试" } });
  await client.save({ ...input, url, method: "POST", name: "新名称" }, saved.id);
  expect(registry.has(initial)).toBe(false);
  expect(registry.get(search("新名称"))?.description).toContain("新名称");
  await call({ a: 1 });
  expect(requests[1]).toMatchObject({ method: "POST", key: secret, body: { a: 1 } });
  await expect(client.save({ ...input, url: base + "/other" }, saved.id)).rejects.toMatchObject({ status: 400 });
  await client.save({ ...input, url, method: "PUT", auth: "password", credentials: { username: "user", secret } }, saved.id);
  await call({ a: 2 });
  expect(requests[2]).toMatchObject({ method: "PUT", auth: "Basic " + Buffer.from("user:" + secret).toString("base64"), body: { a: 2 } });
  await client.save({ ...input, url, method: "DELETE", auth: "none" }, saved.id);
  await call({ number: 3 });
  expect(requests[3]).toMatchObject({ method: "DELETE", query: { number: "3" }, key: undefined, auth: undefined });
  await client.save({ ...input, url: base + "/redirect", credentials: { secret } }, saved.id);
  expect(await call({})).toContain("个人工具不可用");
  await client.save({ ...input, url: base + "/denied", credentials: { secret } }, saved.id);
  expect(await call({})).toBe("HTTP 403");
  const snapshot = new ToolRegistry();
  loader.registerInto(snapshot);
  await client.save({ ...input, url: base + "/denied", credentials: { secret: "changed-key" } }, saved.id);
  expect(await snapshot.execute(search("订单"), {})).toContain("个人工具不可用");
  expect(await call({})).toBe("HTTP 403");
  const stale = registry.get(search("订单"))!;
  await client.remove(saved.id);
  expect(registry.toolNames).toEqual([]);
  expect(await stale.execute({})).toContain("个人工具不可用");
  expect(requests).toHaveLength(4);

  const mcp = await client.save({ ...input, url: base + "/mcp", type: "mcp", auth: "bearer", credentials: { secret } });
  const double = search("Double a number");
  expect(double).toMatch(/^mcp_personal_[a-f0-9]+_double$/);
  expect(registry.get(double)?.parameters).toMatchObject({ properties: { n: { type: "number" } } });
  expect(await registry.execute(double, { n: 21 })).toContain("42");
  const serverName = double.slice(4, -"_double".length);
  const original = state.mcpStacks![serverName]!;
  expect(original.refreshTools).toBeTypeOf("function");
  await client.save({ ...input, name: "新计算服务", url: base + "/mcp", type: "mcp", auth: "bearer" }, mcp.id);
  expect(state.mcpStacks![serverName]).toBe(original);
  expect(search("新计算服务")).toBe(double);
  await original.refreshTools!(registry);
  expect(registry.get(double)?.description).toContain("新计算服务");
  expect(connections).toBe(1);
  const staleMcp = registry.get(double)!;
  const other = await client.save({ ...input, url: base + "/mcp", type: "mcp", auth: "bearer", credentials: { secret } });
  expect(new Set(registry.toolNames).size).toBe(2);
  await client.remove(other.id);
  expect(connections).toBe(2);
  await client.save({ ...input, url: base + "/sse", type: "mcp", credentials: { secret } }, mcp.id);
  expect(registry.has(double)).toBe(false);
  expect(await staleMcp.execute({ n: 5 })).toContain("个人工具不可用");
  expect(state.mcpStacks![serverName]).toBeUndefined();
  const greet = search("greet");
  expect(await registry.execute(greet, { name: "Memmy" })).toContain("hello Memmy");
  const offline = await client.save({ ...input, url: base + "/missing", type: "mcp", auth: "none" });
  expect(registry.toolNames).toEqual([greet]);
  await client.remove(offline.id);
  expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  await client.remove(mcp.id);
  expect(state.mcpStacks).toEqual({});
  expect(state.mcpServers).toEqual({});
  expect(state.mcpConnected).toBe(false);
  expect(await client.list()).toEqual([]);
}, 30_000);

it("isolates accounts, BYOK and signed-out access", () => {
  const dir = mkdtempSync(join(tmpdir(), "personal-tools-scope-"));
  const store = createAppStateStore({ databasePath: join(dir, "app.sqlite") });
  try {
    const repo = createPersonalToolsRepository(store);
    store.repositories.bootstrap.updateAppSettings({ userMode: "account" });
    for (const id of ["alice", "bob"]) {
      store.db.prepare("INSERT INTO cloud_accounts(uuid,user_id,nickname,created_at,updated_at) VALUES(?,?,?,datetime('now'),datetime('now'))").run(id, id, id);
    }
    const activate = (id: string | null) => store.db.prepare("UPDATE app_settings SET active_uuid = ?").run(id);
    activate("alice");
    const saved = repo.save({ ...input, url: "https://example.com", credentials: { secret } });
    activate("bob");
    expect(repo.list()).toEqual([]);
    expect(repo.forAgent()).toEqual([]);
    expect(() => repo.get(saved.id)).toThrow();
    expect(() => repo.remove(saved.id)).toThrow();
    activate(null);
    expect(() => repo.list()).toThrow();
    expect(repo.forAgent()).toEqual([]);
    activate("alice");
    expect(repo.list()).toEqual([saved]);
    expect(repo.forAgent()).toEqual([{ ...saved, credentials: { secret } }]);
    store.repositories.bootstrap.updateAppSettings({ userMode: "byok" });
    expect(repo.list()).toEqual([]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
