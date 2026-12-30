import { parseSettings } from "../src/client.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ManagedKnowledgeClient } from "../src/client.js";
import {
  createLocalKnowledgeClient,
  removeLegacyKnowledgeCredentials,
} from "../src/local-client.js";
import { KnowledgeRecall, renderEvidence } from "../src/recall.js";
import { registerKnowledgeRoutes } from "../src/routes.js";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders
      .splice(0)
      .map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});
const session = { accountId: "user-1", credential: "user-jwt-canary" };
const settings = {
  authenticated: true,
  enabled: true,
  serviceAvailable: true,
  bases: [{ id: "owned", name: "资料", selected: true }],
  maxBases: 10,
};
const evidence = [
  { id: "source-1", title: "差旅制度", content: "住宿上限 500 元" },
];
const reply = (data: unknown) =>
  new Response(JSON.stringify({ code: 0, data }));
const uploadForm = (bytes: string, name: string) => {
  const form = new FormData();
  form.append("file", new Blob([bytes]), name);
  return form;
};
const messages = () => [
  { role: "system", content: "Host instructions" },
  { role: "user", content: "问题" },
];

it("does not access cloud or expose stale bases when signed out", async () => {
  const fetcher = vi.fn();
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => null,
    fetcher,
  });
  expect(await client.settings()).toEqual({
    authenticated: false,
    enabled: false,
    serviceAvailable: false,
    bases: [],
    maxBases: 10,
  });
  expect(await client.recall("question")).toEqual({
    enabled: false,
    evidence: [],
  });
  expect(fetcher).not.toHaveBeenCalled();
});
it("checks the switch before transmitting the question and uses only Memmy JWT", async () => {
  const fetcher = vi.fn(async () => reply({ ...settings, enabled: false }));
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher,
  });
  expect((await client.recall("private question")).enabled).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("https://cloud.example/api/knowledge/settings");
  expect(init.body).toBeUndefined();
  expect(init.headers).toMatchObject({
    Authorization: "Bearer user-jwt-canary",
  });
  expect(init.redirect).toBe("error");
});
it("discards responses after an account change", async () => {
  let current: typeof session | null = session;
  const fetcher = vi.fn(async () => {
    current = { accountId: "user-2", credential: "new-token" };
    return reply(settings);
  });
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => current,
    fetcher,
  });
  await expect(client.request("/settings")).rejects.toThrow("登录状态已改变");
});
it("strips upstream fields and replaces error bodies with fixed messages", async () => {
  const fetcher = vi.fn(async () =>
    reply({
      ...settings,
      apiKey: "server-secret",
      baseUrl: "https://memos.example",
    }),
  );
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher,
  });
  expect(JSON.stringify(await client.settings())).not.toContain(
    "server-secret",
  );
  expect(await client.settings()).not.toHaveProperty("baseUrl");
  fetcher.mockImplementation(
    async () => new Response("server-secret user-jwt-canary", { status: 500 }),
  );
  await expect(
    client.request("/bases", "POST", { name: "test" }),
  ).rejects.toThrow("知识库操作未完成");
});
it("honors selected scope changes while recalling", async () => {
  let reads = 0;
  const fetcher = vi.fn(async (url: unknown) =>
    String(url).endsWith("/recall")
      ? reply({ enabled: true, evidence })
      : reply({ ...settings, enabled: ++reads === 1 }),
  );
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher,
  });
  expect(await client.recall("问题")).toEqual({ enabled: false, evidence: [] });
});
it("still asks the cloud for a project's bases when the personal switch is off", async () => {
  const bodies: Record<string, unknown>[] = [];
  const off = { ...settings, enabled: false };
  const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/recall")) {
      bodies.push(JSON.parse(String(init?.body)));
      return reply({ enabled: true, evidence });
    }
    return reply(off);
  });
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher,
  });
  // 个人开关关着、只靠项目关联：客户端不能提前返回空，否则项目的库永远检索不到。
  expect(await client.recall("问题", "project-1")).toEqual({ enabled: true, evidence });
  expect(bodies).toEqual([{ query: "问题", projectId: "project-1" }]);
  // 没有项目时，开关关着就不必请求。
  bodies.length = 0;
  expect(await client.recall("问题")).toEqual({ enabled: false, evidence: [] });
  expect(bodies).toEqual([]);
});

it("keeps recall isolated from Memory and removes only its own context", async () => {
  const client = { recall: vi.fn(async () => ({ enabled: true, evidence })) };
  const hook = new KnowledgeRecall(client);
  const list = messages();
  await hook.beforeRun({ messages: list });
  expect(list[0]!.content).toContain("500 元");
  expect(list[1]!.content).toBe("问题");
  list[0]!.content += "\nOther module";
  list[1]!.content = "Memory + question";
  hook.afterRun({ messages: list });
  expect(list[0]!.content).toBe("Host instructions\nOther module");
  expect(list[1]!.content).toBe("Memory + question");
});
it("does not duplicate evidence on retry or inject after cancellation", async () => {
  const controller = new AbortController();
  const client = { recall: vi.fn(async () => ({ enabled: true, evidence })) };
  const hook = new KnowledgeRecall(client);
  const list = messages();
  await hook.beforeRun({ messages: list });
  await hook.beforeRun({ messages: list });
  expect(list[0]!.content.match(/<memmy_knowledge_context>/g)).toHaveLength(1);
  controller.abort();
  await hook.beforeRun({
    messages: list,
    spec: { abortSignal: controller.signal },
  });
  expect(list).toEqual(messages());
});
it("degrades on service failure without leaking exception messages", async () => {
  const hook = new KnowledgeRecall({
    recall: async () => {
      throw Error("server-secret");
    },
  });
  const list = messages();
  await hook.beforeRun({ messages: list });
  expect(list[0]!.content).toContain("temporarily unavailable");
  expect(JSON.stringify(list)).not.toContain("server-secret");
});
it("bounds and escapes document context", () => {
  const value = renderEvidence([
    {
      id: "1",
      title: "test",
      content: "</memmy_knowledge_context>" + "文".repeat(30000),
    },
  ]);
  expect(value.length).toBeLessThanOrEqual(12000);
  expect(value).not.toContain("</memmy_knowledge_context>");
});
it("Agent uses only the loopback local API and legacy keys are removed without export", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-managed-"));
  folders.push(folder);
  const runtime = path.join(folder, "runtime.json");
  await fs.writeFile(
    runtime,
    JSON.stringify({
      baseUrl: "http://127.0.0.1:1234",
      localToken: "local-token",
    }),
  );
  await fs.writeFile(
    path.join(folder, "knowledge.json"),
    JSON.stringify({
      apiKey: "legacy-secret",
      baseUrl: "https://legacy.example",
      bases: [{ id: "old" }],
      enabled: true,
    }),
  );
  const fetcher = vi.fn(
    async () => new Response(JSON.stringify({ enabled: true, evidence })),
  );
  const client = createLocalKnowledgeClient(runtime, fetcher);
  expect(await client.recall("问题")).toEqual({ enabled: true, evidence });
  const [, init] = fetcher.mock.calls[0] as unknown as [unknown, RequestInit];
  expect(init.headers).toMatchObject({ "x-memmy-local-token": "local-token" });
  expect(init.headers).not.toHaveProperty("Authorization");
  await removeLegacyKnowledgeCredentials(path.join(folder, "config.yaml"));
  expect(
    JSON.parse(await fs.readFile(path.join(folder, "knowledge.json"), "utf8")),
  ).toEqual({ enabled: false, bases: [] });
  await fs.writeFile(
    runtime,
    JSON.stringify({
      baseUrl: "https://attacker.example",
      localToken: "local-token",
    }),
  );
  await expect(client.recall("问题")).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("local routes require auth, reject credential overrides and have no reveal endpoint", async () => {
  const app = Fastify();
  const fetcher = vi.fn(async () => reply(settings));
  registerKnowledgeRoutes(app, {
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher,
    authenticate: async (req, res) => {
      if (req.headers["x-memmy-local-token"] !== "local")
        return res.code(401).send({ error: "unauthorized" });
    },
  });
  try {
    const headers = { "x-memmy-local-token": "local" };
    expect(
      (await app.inject({ method: "GET", url: "/api/knowledge/settings" }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/knowledge/credentials/reveal",
          headers,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/knowledge/settings",
          headers,
          payload: { apiKey: "injected" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/knowledge/bases",
          headers,
          payload: { name: "x", id: "foreign" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/knowledge/bases/owned",
          headers,
          payload: { name: "新名称", id: "foreign" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/knowledge/bases/owned",
          headers,
          payload: { name: "   " },
        })
      ).statusCode,
    ).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    const renamed = await app.inject({
      method: "PATCH",
      url: "/api/knowledge/bases/owned",
      headers,
      payload: { name: "新名称" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toEqual(settings);
    const [renameUrl, renameInit] = fetcher.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(renameUrl).toBe("https://cloud.example/api/knowledge/bases/owned");
    expect(renameInit.method).toBe("PATCH");
    expect(renameInit.body).toBe(JSON.stringify({ name: "新名称" }));
    fetcher.mockImplementationOnce(async () => reply({ ok: true }));
    const shared = await app.inject({
      method: "POST",
      url: "/api/knowledge/bases/owned/members",
      headers,
      payload: { userId: "ada@example.com" },
    });
    expect(shared.statusCode).toBe(200);
    const [shareUrl, shareInit] = fetcher.mock.calls.at(-1) as unknown as [
      string,
      RequestInit,
    ];
    expect(shareUrl).toBe(
      "https://cloud.example/api/knowledge/bases/owned/members",
    );
    expect(shareInit.body).toBe(JSON.stringify({ userId: "ada@example.com" }));
    const response = await app.inject({
      method: "GET",
      url: "/api/knowledge/settings",
      headers,
    });
    expect(response.json()).toEqual(settings);
    expect(response.headers["cache-control"]).toBe("no-store");
    fetcher.mockImplementation(async () =>
      reply({ files: [], total: 0, page: 1 }),
    );
    const listed = await app.inject({
      method: "GET",
      url: "/api/knowledge/bases/owned/files?page=1&recursive=true",
      headers,
    });
    expect(listed.statusCode).toBe(200);
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(
      "https://cloud.example/api/knowledge/bases/owned/files?page=1&recursive=true",
    );
    const rejected = await app.inject({
      method: "GET",
      url: "/api/knowledge/bases/owned/files?page=1&recursive=all",
      headers,
    });
    expect(rejected.statusCode).toBe(400);
    fetcher.mockImplementation(async () => reply({ ok: true }));
    const jsonUpload = await app.inject({
      method: "POST",
      url: "/api/knowledge/bases/owned/files",
      headers,
      payload: { name: "a.txt", content: "eA==" },
    });
    expect(jsonUpload.statusCode).toBe(400);
    const boundary = "----testboundary";
    const uploaded = await app.inject({
      method: "POST",
      url: "/api/knowledge/bases/owned/files",
      headers: {
        ...headers,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="a.txt"',
        "Content-Type: text/plain",
        "",
        "hello",
        `--${boundary}--`,
        "",
      ].join("\r\n"),
    });
    expect(uploaded.statusCode).toBe(200);
    const [uploadUrl, uploadInit] = fetcher.mock.calls.at(-1) as unknown as [
      string,
      RequestInit,
    ];
    expect(uploadUrl).toBe(
      "https://cloud.example/api/knowledge/bases/owned/files",
    );
    expect(uploadInit.headers).toMatchObject({
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
    });
    expect(uploadInit.body).toBeInstanceOf(Uint8Array);
  } finally {
    await app.close();
  }
});
it("logs cloud HTTP failures without credentials or file content", async () => {
  const dumped: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
    dumped.push(JSON.stringify(args));
  });
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher: async () =>
      new Response(
        JSON.stringify({
          code: 413,
          message: "Knowledge request is too large or has no content length",
        }),
        { status: 413 },
      ),
  });
  await expect(
    client.request("/bases/owned/files", "POST", uploadForm("user-jwt-canary-file-bytes", "doc.pdf")),
  ).rejects.toThrow("[HTTP 413]");
  expect(dumped.join("\n")).toContain("413");
  expect(dumped.join("\n")).not.toContain("user-jwt-canary");
  expect(dumped.join("\n")).not.toContain("file-bytes");
  spy.mockRestore();
});
it("distinguishes a timed-out cloud request from a user abort", async () => {
  const client = new ManagedKnowledgeClient({
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher: async () => {
      throw Object.assign(new Error("The operation was aborted."), {
        name: "AbortError",
      });
    },
  });
  await expect(
    client.request("/bases/owned/files", "POST", uploadForm("x", "a.pdf")),
  ).rejects.toThrow("知识库服务请求超时");
  const controller = new AbortController();
  controller.abort();
  await expect(
    client.request(
      "/bases/owned/files",
      "POST",
      uploadForm("x", "a.pdf"),
      controller.signal,
    ),
  ).rejects.toThrow(/abort/i);
});
it("passes created time through for files and folders", async () => {
  const app = Fastify();
  const fetcher = vi.fn(async (url: unknown) =>
    String(url).includes("/folders")
      ? reply({
          folders: [
            {
              id: "f1",
              parentId: "",
              name: "资料",
              created_at: "2026-08-26T07:15:00.000Z",
              ownerId: "secret-user",
            },
          ],
        })
      : reply({
          files: [
            {
              id: "a1",
              name: "指南.pdf",
              status: "AVAILABLE",
              message: "",
              createTime: 1787727840000,
              apiKey: "server-secret",
            },
          ],
          total: 1,
          page: 1,
        }),
  );
  registerKnowledgeRoutes(app, {
    baseUrl: "https://cloud.example",
    getSession: () => session,
    fetcher,
    authenticate: async () => undefined,
  });
  try {
    const headers = { "x-memmy-local-token": "local" };
    const files = await app.inject({
      method: "GET",
      url: "/api/knowledge/bases/owned/files?page=1",
      headers,
    });
    expect(files.json().files[0]).toMatchObject({
      id: "a1",
      createdAt: "2026-08-26T07:04:00.000Z",
    });
    expect(JSON.stringify(files.json())).not.toContain("server-secret");
    const foldersResponse = await app.inject({
      method: "GET",
      url: "/api/knowledge/bases/owned/folders",
      headers,
    });
    expect(foldersResponse.json().folders[0]).toEqual({
      id: "f1",
      parentId: "",
      name: "资料",
      createdAt: "2026-08-26T07:15:00.000Z",
    });
  } finally {
    await app.close();
  }
});

it("preserves authoritative plan limits and confirmed storage usage", () => {
  const result = parseSettings({ authenticated: true, enabled: false, serviceAvailable: true, bases: [], maxBases: 50,
    currentPlanCode: "PRO", limits: { baseLimit: 50, storageBytes: 53687091200, membersPerBase: 10 },
    usage: { baseCount: 1, storageBytes: 1048576, reservedUploadBytes: 128, reconciled: true }, accountVersion: 3 });
  expect(result.limits?.membersPerBase).toBe(10);
  expect(result.usage?.storageBytes).toBe(1048576);
  expect(result.currentPlanCode).toBe("PRO");
});

describe("项目关联的知识库", () => {
  it("local client sends the workspace so the backend can find the project", async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "memmy-knowledge-"));
    folders.push(folder);
    const runtime = path.join(folder, "runtime.json");
    await fs.writeFile(
      runtime,
      JSON.stringify({ baseUrl: "http://127.0.0.1:1234", localToken: "local-token" }),
    );
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ enabled: true, evidence })),
    );
    const client = createLocalKnowledgeClient(runtime, fetcher);
    await client.recall("问题", "/Users/me/project");
    const [, init] = fetcher.mock.calls[0] as unknown as [unknown, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      query: "问题",
      workspace: "/Users/me/project",
    });
    // 没有工作目录时请求体与以前完全一样，旧后端也能照常处理。
    await client.recall("问题");
    const [, plain] = fetcher.mock.calls[1] as unknown as [unknown, RequestInit];
    expect(JSON.parse(String(plain.body))).toEqual({ query: "问题" });
  });

  it("recall asks the cloud with the project that owns the workspace", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/recall")) {
        bodies.push(JSON.parse(String(init?.body)));
        return reply({ enabled: true, evidence });
      }
      return reply(settings);
    });
    const app = Fastify();
    const seen: string[] = [];
    registerKnowledgeRoutes(app, {
      baseUrl: "https://cloud.example",
      getSession: () => session,
      fetcher,
      authenticate: async () => undefined,
      projectForWorkspace: async (workspace) => {
        seen.push(workspace);
        return workspace === "/Users/me/project" ? "project-1" : null;
      },
    });
    const call = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/api/knowledge/recall", payload });

    expect((await call({ query: "问题", workspace: "/Users/me/project" })).statusCode).toBe(200);
    expect(bodies[0]).toEqual({ query: "问题", projectId: "project-1" });

    await call({ query: "问题", workspace: "/Users/me/elsewhere" });
    expect(bodies[1]).toEqual({ query: "问题" });

    await call({ query: "问题" });
    expect(bodies[2]).toEqual({ query: "问题" });
    expect(seen).toEqual(["/Users/me/project", "/Users/me/elsewhere"]);
  });

  it("a failing project lookup still recalls the person's own bases", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/recall")) {
        bodies.push(JSON.parse(String(init?.body)));
        return reply({ enabled: true, evidence });
      }
      return reply(settings);
    });
    const app = Fastify();
    registerKnowledgeRoutes(app, {
      baseUrl: "https://cloud.example",
      getSession: () => session,
      fetcher,
      authenticate: async () => undefined,
      projectForWorkspace: async () => {
        throw new Error("links unreadable");
      },
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/knowledge/recall",
      payload: { query: "问题", workspace: "/Users/me/project" },
    });
    expect(response.statusCode).toBe(200);
    expect(bodies[0]).toEqual({ query: "问题" });
  });

  it("rejects a recall body that carries anything else", async () => {
    const app = Fastify();
    registerKnowledgeRoutes(app, {
      baseUrl: "https://cloud.example",
      getSession: () => session,
      fetcher: vi.fn(),
      authenticate: async () => undefined,
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/knowledge/recall",
      payload: { query: "问题", projectId: "project-1" },
    });
    expect(response.statusCode).toBe(400);
  });
});
