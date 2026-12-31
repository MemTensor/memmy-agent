import { agentTaskActivity } from "../../../src/core/agent-runtime/task-activity.js";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import { ChannelManager } from "../../../src/integrations/channels/manager.js";
import { WebSocketChannel, normalizeConfigPath, stripTrailingSlash } from "../../../src/integrations/channels/providers/websocket/channel.js";
import { Session, SessionManager } from "../../../src/core/session/manager.js";
import { appendTranscriptObject, webuiTranscriptPath } from "../../../src/entrypoints/frontend-bridge/transcript.js";
import { ProjectStore } from "../../../src/entrypoints/frontend-bridge/projects.js";
import { loadConfig } from "../../../src/config/loader.js";
import { INBOUND_META_RUNTIME_CONTROL, RUNTIME_CONTROL_ACK, RUNTIME_CONTROL_MCP_RELOAD } from "../../../src/core/runtime-messages/events.js";
import * as historyPlatform from "../../../src/tools/computer-history/platform.js";

const routeMocks = vi.hoisted(() => ({
  mcpPresetsSettingsAction: vi.fn(),
}));
const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn((_command?: string, _args?: string[], _options?: unknown, callback?: (...args: any[]) => void) => callback?.(null, "", "")),
  spawn: vi.fn(() => ({ unref: vi.fn() })),
  spawnSync: vi.fn(() => ({ status: 0, stderr: "" })),
}));

vi.mock("node:child_process", async (importOriginal: () => Promise<typeof import("node:child_process")>) => ({
  ...await importOriginal(),
  execFile: childProcessMocks.execFile,
  spawn: childProcessMocks.spawn,
  spawnSync: childProcessMocks.spawnSync,
}));

vi.mock("../../../src/entrypoints/frontend-bridge/mcp-presets-api.js", async (importOriginal: () => Promise<typeof import("../../../src/entrypoints/frontend-bridge/mcp-presets-api.js")>) => {
  const actual = await importOriginal();
  return {
    ...actual,
    mcpPresetsSettingsAction: routeMocks.mcpPresetsSettingsAction,
  };
});

const running: WebSocketChannel[] = [];
const tmpDirs: string[] = [];
const originalMemmyAgentConfig = process.env.MEMMY_CONFIG;
const originalMemmyAgentDataDir = process.env.MEMMY_AGENT_DATA_DIR;
const originalMemmyHome = process.env.MEMMY_HOME;
const originalAppDatabase = process.env.MEMMY_APP_DATABASE;

afterEach(async () => {
  await Promise.all(running.splice(0).map((channel) => channel.stop()));
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  childProcessMocks.execFile.mockClear();
  childProcessMocks.spawn.mockClear();
  childProcessMocks.spawnSync.mockClear();
  routeMocks.mcpPresetsSettingsAction.mockReset();
  if (originalMemmyAgentConfig === undefined) delete process.env.MEMMY_CONFIG;
  else process.env.MEMMY_CONFIG = originalMemmyAgentConfig;
  if (originalMemmyAgentDataDir === undefined) delete process.env.MEMMY_AGENT_DATA_DIR;
  else process.env.MEMMY_AGENT_DATA_DIR = originalMemmyAgentDataDir;
  if (originalMemmyHome === undefined) delete process.env.MEMMY_HOME;
  else process.env.MEMMY_HOME = originalMemmyHome;
  if (originalAppDatabase === undefined) delete process.env.MEMMY_APP_DATABASE;
  else process.env.MEMMY_APP_DATABASE = originalAppDatabase;
});

describe("WebSocket HTTP route helpers", () => {
  it("protects task activity and reports an entire turn rather than only tool calls", async () => {
    const channel = new WebSocketChannel(
      { enabled: true, allowFrom: ["*"], host: "127.0.0.1", port: 0, path: "/", websocketRequiresToken: false },
      new MessageBus(), { sessionManager: new SessionManager(tmpRoot()) }
    );
    running.push(channel);
    await channel.start();
    const base = `http://127.0.0.1:${(channel as any).server.address().port}`;
    expect((await fetch(`${base}/api/runtime/task-activity`)).status).toBe(401);
    const bootstrap = await (await fetch(`${base}/webui/bootstrap`)).json() as { token: string };
    const headers = { Authorization: `Bearer ${bootstrap.token}` };
    const activity = async () => (await fetch(`${base}/api/runtime/task-activity`, { headers })).json();
    expect(await activity()).toEqual({ busy: false });
    let finish!: () => void;
    const turn = agentTaskActivity.run(() => new Promise<void>(resolve => { finish = resolve; }));
    try { expect(await activity()).toEqual({ busy: true }); }
    finally { finish(); await turn; }
    expect(await activity()).toEqual({ busy: false });
    await channel.terminalRunControl!.create("cli:external", "external-turn");
    expect(await activity()).toEqual({ busy: true });
    await channel.terminalRunControl!.remove("cli:external", "external-turn");
    expect(await activity()).toEqual({ busy: false });
    const token = "12345678-1234-1234-1234-123456789abc";
    const leaseUrl = `${base}/api/runtime/plugin-update-lease`;
    expect((await fetch(leaseUrl, { method: "POST" })).status).toBe(401);
    expect((await fetch(leaseUrl, { headers })).status).toBe(405);
    expect((await fetch(leaseUrl, { headers, method: "POST", body: "{}" })).status).toBe(400);
    const lease = async (action: string) => (await fetch(leaseUrl, {
      headers, method: "POST", body: JSON.stringify({ token, action, ownerPid: process.pid })
    })).json();
    expect(await lease("acquire")).toEqual({ acquired: true });
    const run = vi.fn(async () => {}), waiting = agentTaskActivity.run(run);
    try {
      expect(await lease("acquire")).toEqual({ acquired: true });
      expect(run).not.toHaveBeenCalled();
    } finally { expect(await lease("release")).toEqual({ released: true }); await waiting; }
    expect(run).toHaveBeenCalledOnce();
  });

  function tmpRoot(prefix = "memmy-ws-http-"): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(root);
    return root;
  }

  function expectedRevealInvocation(filePath: string): [string, string[]] {
    if (process.platform === "darwin") return ["open", ["-R", filePath]];
    if (process.platform === "win32") return ["explorer.exe", ["/select,", filePath]];
    return ["xdg-open", [path.dirname(filePath)]];
  }

  function bindWebuiSession(session: Session, workspace: string): void {
    session.metadata.webui = true;
    session.metadata.webuiProjectId = null;
    session.metadata.webuiWorkspaceCwd = fs.realpathSync(workspace);
  }

  function seedSession(
    root: string,
    key = "websocket:test",
    workspace = root,
  ): SessionManager {
    const manager = new SessionManager(root);
    const session = new Session({ key });
    if (key.startsWith("websocket:")) {
      session.metadata.webui = true;
      session.metadata.webuiProjectId = null;
      session.metadata.webuiWorkspaceCwd = fs.realpathSync(workspace);
    }
    session.addMessage("user", `hi from ${key}`);
    session.addMessage("assistant", "hello back");
    manager.save(session);
    return manager;
  }

  function seedMany(root: string, keys: string[]): SessionManager {
    const manager = new SessionManager(root);
    for (const key of keys) {
      const session = new Session({ key });
      if (key.startsWith("websocket:")) {
        session.metadata.webui = true;
        session.metadata.webuiProjectId = null;
        session.metadata.webuiWorkspaceCwd = fs.realpathSync(root);
      }
      session.addMessage("user", `hi from ${key}`);
      manager.save(session);
    }
    return manager;
  }

  function makeChannel({
    sessionManager = null,
    projectStore = null,
    staticDistPath = null,
    runtimeModelName = null,
    runtimeToolNames = null,
    workspacePath = null,
    fileMemoryEnabled = false,
    cancelActiveTasks = undefined,
    closeBrowserChat = undefined,
    config = {},
  }: {
    sessionManager?: SessionManager | null;
    projectStore?: ProjectStore | null;
    staticDistPath?: string | null;
    runtimeModelName?: (() => string | null | undefined) | null;
    runtimeToolNames?: (() => string[] | null | undefined) | null;
    workspacePath?: string | null;
    fileMemoryEnabled?: boolean;
    cancelActiveTasks?: (sessionKey: string) => Promise<number>;
    closeBrowserChat?: (channel: string, chatId: string) => Promise<void>;
    config?: Record<string, any>;
  } = {}): WebSocketChannel {
    return new WebSocketChannel(
      {
        enabled: true,
        allowFrom: ["*"],
        host: "127.0.0.1",
        port: 0,
        path: "/",
        websocketRequiresToken: false,
        ...config,
      },
      new MessageBus(),
      {
        sessionManager,
        projectStore,
        staticDistPath,
        runtimeModelName,
        runtimeToolNames,
        workspacePath,
        fileMemoryEnabled,
        cancelActiveTasks,
        closeBrowserChat,
      },
    );
  }

  async function startChannel(channel: WebSocketChannel): Promise<number> {
    running.push(channel);
    await channel.start();
    const address = (channel as any).server.address();
    if (!address || typeof address === "string") throw new Error("test server did not expose a TCP port");
    return address.port;
  }

  async function authHeaders(port: number): Promise<Record<string, string>> {
    const boot = await fetch(`http://127.0.0.1:${port}/webui/bootstrap`);
    expect(boot.status).toBe(200);
    const body = (await boot.json()) as Record<string, any>;
    expect(body.token).toMatch(/^nbwt_/);
    return { Authorization: `Bearer ${body.token}` };
  }

  function responseJson(response: { body: Buffer | string }): Record<string, any> {
    return JSON.parse(Buffer.isBuffer(response.body) ? response.body.toString("utf8") : String(response.body));
  }

  function withApiToken(channel: WebSocketChannel, token = "admin-token"): Record<string, string> {
    channel.apiTokens.set(token, Date.now() / 1000 + 60);
    return { Authorization: `Bearer ${token}` };
  }

  function configModel(root: string, model: string): void {
    const configPath = path.join(root, "config.yaml");
    fs.writeFileSync(configPath, `model: ${model}\n`, "utf8");
    process.env.MEMMY_CONFIG = configPath;
  }

  function mockDirtyGitWorkspace(root: string): void {
    let currentBranch = "zy_git_v1.0.7";
    childProcessMocks.execFile.mockImplementation((_command?: string, args: string[] = [], _options?: unknown, callback?: (...args: any[]) => void) => {
      if (args[0] === "rev-parse") return callback?.(null, `${root}\n`, "");
      if (args[0] === "status") {
        return callback?.(null, `# branch.oid 84d10f8f00\u0000# branch.head ${currentBranch}\u00001 .M N... 100644 100644 100644 abc abc tracked.ts\u0000`, "");
      }
      if (args[0] === "for-each-ref") return callback?.(null, "zy_git_v1.0.7\nmain\n", "");
      if (args[0] === "check-ref-format") return callback?.(null, args.at(-1) ?? "", "");
      if (args[0] === "switch") {
        currentBranch = args.at(-1) ?? currentBranch;
        return callback?.(null, "", "");
      }
      if (args[0] === "diff" && args.includes("--numstat")) {
        return callback?.(null, "2\t1\ttracked.ts\0", "");
      }
      if (args[0] === "diff") return callback?.(null, "+changed\n", "");
      return callback?.(new Error("unexpected git command"), "", "unexpected git command");
    });
  }

  function configImageModel(root: string): void {
    const configPath = path.join(root, "config.yaml");
    fs.writeFileSync(configPath, [
      "app:",
      "  userMode: byok",
      "providers:",
      "  openai:",
      "    apiKey: sk-route-secret",
      "    endpoints:",
      "      image:",
      "        apiBase: https://api.openai.com/v1",
      "        protocol: openai-images",
      "modelPresets:",
      "  image:",
      "    provider: openai",
      "    endpoint: image",
      "    model: gpt-image-2",
      "    source: byok",
      "    capabilities: [image_generation]",
      "modelAssignments:",
      "  byok:",
      "    agent: { candidates: [], default: null }",
      "    memorySummary: null",
      "    memoryEvolution: null",
      "    embedding: null",
      "    asr: null",
      "    imageGeneration: image",
      "  account:",
      "    agent: { candidates: [], default: null }",
      "",
    ].join("\n"), "utf8");
    process.env.MEMMY_CONFIG = configPath;
  }

  const localConnection = { remoteAddress: "127.0.0.1" };
  const remoteConnection = { remoteAddress: "192.168.1.5" };
  const noHeaders = { headers: {} };

  it("normalizes configured HTTP route paths", () => {
    expect(stripTrailingSlash("/media///")).toBe("/media");
    expect(normalizeConfigPath("/api///")).toBe("/api");
    expect(normalizeConfigPath("///")).toBe("/");
  });

  it("injects WebUI runtime dependencies into WebSocket channels through ChannelManager", () => {
    const root = tmpRoot();
    const sessionManager = new SessionManager(root);
    const manager = new ChannelManager(
      {
        channels: {
          websocket: {
            enabled: true,
            allowFrom: ["*"],
            host: "127.0.0.1",
            port: 0,
            websocketRequiresToken: false,
          },
        },
      },
      new MessageBus(),
      {
        sessionManager,
        workspacePath: root,
        webuiRuntimeModelName: () => "openai/gpt-4.1",
        webuiRuntimeToolNames: () => ["exec", "read_file"],
      },
    );

    const channel = manager.getChannel("websocket");

    expect(channel).toBeInstanceOf(WebSocketChannel);
    expect((channel as WebSocketChannel).sessionManager).toBe(sessionManager);
    expect((channel as WebSocketChannel).workspacePath).toBe(path.resolve(root));
    expect((channel as WebSocketChannel).runtimeModelName?.()).toBe("openai/gpt-4.1");
    expect((channel as WebSocketChannel).runtimeToolNames?.()).toEqual(["exec", "read_file"]);
  });

  it("protects DingTalk registration and office endpoints with token and POST checks", async () => {
    const channel = makeChannel();
    const headers = withApiToken(channel);
    const admin = { dingtalkLogin: vi.fn(async () => ({ status: "pendingQr", pollToken: "ding" })),
      dingtalkOffice: vi.fn(async () => ({ provider: "dingtalk", status: "authorizing", cliName: "dws" })) };
    channel.setChannelAdmin(admin as any);
    const path = "/api/channels/dingtalk/office/start";
    expect((await channel.dispatchHttp(localConnection, { path, method: "POST", headers: {}, body: "{}" }))?.status).toBe(401);
    expect((await channel.dispatchHttp(localConnection, { path, method: "GET", headers }))?.status).toBe(405);
    const result = await channel.dispatchHttp(localConnection, { path, method: "POST", headers, body: JSON.stringify({ reauthorize: true }) });
    expect(responseJson(result!)).toMatchObject({ status: "authorizing" });
    expect(admin.dingtalkOffice).toHaveBeenCalledWith("start", { reauthorize: true });
    const login = await channel.dispatchHttp(localConnection, { path: "/api/channels/dingtalk/login/poll", method: "POST", headers, body: JSON.stringify({ pollToken: "ding" }) });
    expect(responseJson(login!)).toEqual({ status: "pendingQr", pollToken: "ding" });
    expect(admin.dingtalkLogin).toHaveBeenCalledWith("poll", "ding");
  });

  it("protects and routes all Feishu office actions separately from messaging", async () => {
    const channel = makeChannel();
    const headers = withApiToken(channel);
    const admin = { feishuOffice: vi.fn(async () => ({ provider: "feishu", status: "ready", cliName: "lark-cli" })) };
    channel.setChannelAdmin(admin as any);
    const path = "/api/channels/feishu/office/start";
    expect((await channel.dispatchHttp(localConnection, { path, method: "POST", headers: {}, body: "{}" }))?.status).toBe(401);
    expect((await channel.dispatchHttp(localConnection, { path, method: "GET", headers }))?.status).toBe(405);
    expect((await channel.dispatchHttp(localConnection, { path, method: "POST", headers, body: "[]" }))?.status).toBe(400);
    for (const action of ["state", "start", "cancel", "disable"]) {
      const result = await channel.dispatchHttp(localConnection, { path: `/api/channels/feishu/office/${action}`, method: "POST", headers, body: "{}" });
      expect(responseJson(result!)).toMatchObject({ provider: "feishu", status: "ready" });
      expect(admin.feishuOffice).toHaveBeenLastCalledWith(action, {});
    }
    expect(admin.feishuOffice).toHaveBeenCalledTimes(4);
  });

  it("protects and routes all WeCom office actions separately from messaging", async () => {
    const channel = makeChannel();
    const headers = withApiToken(channel);
    const admin = { wecomOffice: vi.fn(async () => ({ provider: "wecom", status: "ready", cliName: "wecom-cli" })) };
    channel.setChannelAdmin(admin as any);
    const path = "/api/channels/wecom/office/start";
    expect((await channel.dispatchHttp(localConnection, { path, method: "POST", headers: {}, body: "{}" }))?.status).toBe(401);
    expect((await channel.dispatchHttp(localConnection, { path, method: "GET", headers }))?.status).toBe(405);
    expect((await channel.dispatchHttp(localConnection, { path, method: "POST", headers, body: "[]" }))?.status).toBe(400);
    for (const action of ["state", "start", "cancel", "disable"]) {
      const result = await channel.dispatchHttp(localConnection, { path: `/api/channels/wecom/office/${action}`, method: "POST", headers, body: "{}" });
      expect(responseJson(result!)).toMatchObject({ provider: "wecom", status: "ready" });
      expect(admin.wecomOffice).toHaveBeenLastCalledWith(action, {});
    }
    expect(admin.wecomOffice).toHaveBeenCalledTimes(4);
  });

  it("protects and routes WeCom QR start, poll and cancellation", async () => {
    const channel = makeChannel();
    const headers = withApiToken(channel);
    const admin = { wecomLogin: vi.fn(async () => ({ status: "pendingQr", pollToken: "wecom" })) };
    channel.setChannelAdmin(admin as any);
    const path = "/api/channels/wecom/login/start";
    expect((await channel.dispatchHttp(localConnection, { path, method: "POST", headers: {}, body: "{}" }))?.status).toBe(401);
    expect((await channel.dispatchHttp(localConnection, { path, method: "GET", headers }))?.status).toBe(405);
    expect((await channel.dispatchHttp(localConnection, { path: "/api/channels/wecom/login/poll", method: "POST", headers, body: "{}" }))?.status).toBe(400);
    for (const action of ["start", "poll", "cancel", "disconnect"]) {
      const result = await channel.dispatchHttp(localConnection, { path: `/api/channels/wecom/login/${action}`, method: "POST", headers, body: JSON.stringify({ pollToken: "wecom" }) });
      expect(responseJson(result!)).toMatchObject({ status: "pendingQr" });
      expect(admin.wecomLogin).toHaveBeenCalledWith(action, "wecom", {});
    }
  });

  it("routes channel admin HTTP requests to the injected admin API", async () => {
    const channel = makeChannel();
    const headers = withApiToken(channel);
    const admin = {
      definitions: vi.fn(() => ({ channels: [{ id: "wechat", runtimeChannel: "weixin" }] })),
      status: vi.fn(() => ({ connections: [{ provider: "wechat", status: "connected" }] })),
      configure: vi.fn(async (name: string) => ({ status: "connected", running: true, name })),
      stop: vi.fn(async (name: string) => ({ status: "disabled", running: false, name })),
      startWeixinLogin: vi.fn(async () => ({ status: "pendingQr", pollToken: "poll-1" })),
      pollWeixinLogin: vi.fn(async (token: string) => ({ status: "connected", token })),
    };

    channel.setChannelAdmin(admin as any);
    const dispatchJson = async (path: string) => {
      const response = await channel.dispatchHttp(localConnection, { path, headers });
      expect(response).not.toBeNull();
      return responseJson(response!);
    };

    expect(await dispatchJson("/api/channels/definitions")).toEqual({
      channels: [{ id: "wechat", runtimeChannel: "weixin" }],
    });
    expect(await dispatchJson("/api/channels/status")).toEqual({
      connections: [{ provider: "wechat", status: "connected" }],
    });
    expect(await dispatchJson("/api/channels/feishu/configure")).toMatchObject({
      status: "connected",
      name: "feishu",
    });
    expect(await dispatchJson("/api/channels/weixin/login/start")).toMatchObject({
      status: "pendingQr",
      pollToken: "poll-1",
    });
    expect(await dispatchJson("/api/channels/weixin/login/poll-1")).toMatchObject({
      status: "connected",
      token: "poll-1",
    });
    expect(await dispatchJson("/api/channels/feishu/stop")).toMatchObject({
      status: "disabled",
      name: "feishu",
    });
    expect(admin.configure).toHaveBeenCalledWith("feishu");
    expect(admin.stop).toHaveBeenCalledWith("feishu");
  });

  it("serves a read-only workspace environment and selected diff", async () => {
    const root = tmpRoot();
    fs.writeFileSync(path.join(root, "tracked.ts"), "changed\n", "utf8");
    const manager = seedSession(path.join(root, "sessions"), "websocket:environment", root);
    const channel = makeChannel({ sessionManager: manager, workspacePath: root });
    const headers = withApiToken(channel);
    mockDirtyGitWorkspace(root);

    const encoded = encodeURIComponent("websocket:environment");
    const snapshotResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/environment`,
      headers,
    });
    expect(snapshotResponse?.status).toBe(200);
    const environment = responseJson(snapshotResponse!);
    expect(environment).toMatchObject({
      snapshot: {
        scope_kind: "session",
        scope_key: "websocket:environment",
        status: "ready",
        repository: { branch: "zy_git_v1.0.7", head_sha: "84d10f8f00" },
        changes: { file_count: 1, additions: 2, deletions: 1 },
      },
      files: [{ path: "tracked.ts", status: ".M" }],
      branches: ["zy_git_v1.0.7", "main"],
    });

    const diffResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/environment/diff?path=tracked.ts`,
      headers,
    });
    expect(responseJson(diffResponse!)).toMatchObject({ path: "tracked.ts", diff: "+changed\n" });

    const branchResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/environment/branch`,
      method: "POST",
      headers,
      body: JSON.stringify({ branch: "main", expected_revision: environment.snapshot.revision }),
    });
    expect(responseJson(branchResponse!)).toMatchObject({
      snapshot: { scope_kind: "session", repository: { branch: "main" } },
    });

    const createBranchResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/environment/branch`,
      method: "POST",
      headers,
      body: JSON.stringify({
        branch: "feature/new-branch",
        expected_revision: responseJson(branchResponse!).snapshot.revision,
        create: true,
      }),
    });
    expect(responseJson(createBranchResponse!)).toMatchObject({
      snapshot: { scope_kind: "session", repository: { branch: "feature/new-branch" } },
    });
  });

  it("lists standalone task files one directory at a time", async () => {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export {};\n", "utf8");
    const manager = seedSession(tmpRoot(), "websocket:workspace-files", root);
    const channel = makeChannel({ sessionManager: manager, workspacePath: root });
    const headers = withApiToken(channel);
    const encoded = encodeURIComponent("websocket:workspace-files");

    const rootResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/workspace/files`,
      headers,
    });
    expect(rootResponse?.status).toBe(200);
    const rootListing = responseJson(rootResponse!);
    expect(rootListing).toMatchObject({
      root: { kind: "task", label: path.basename(root) },
      path: "",
      truncated: false,
    });
    expect(rootListing.entries).toContainEqual(expect.objectContaining({
      name: "src",
      path: "src",
      kind: "directory",
    }));
    expect(rootListing.entries).toContainEqual(expect.objectContaining({
      name: "node_modules",
      path: "node_modules",
      kind: "directory",
    }));

    const deniedResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/workspace/files`,
    });
    expect(deniedResponse?.status).toBe(401);
    const methodResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/workspace/files`,
      method: "POST",
      headers,
    });
    expect(methodResponse?.status).toBe(405);

    const nestedResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/workspace/files?path=src`,
      headers,
    });
    expect(responseJson(nestedResponse!)).toMatchObject({
      path: "src",
      entries: [{
        name: "index.ts",
        path: "src/index.ts",
        kind: "file",
        size: 11,
      }],
    });

    const fileResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/workspace/file?path=src%2Findex.ts`,
      headers,
    });
    expect(fileResponse?.status).toBe(200);
    expect(fileResponse?.headers).toMatchObject({
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    expect(Buffer.from(fileResponse?.body as Buffer).toString("utf8")).toBe("export {};\n");

    const revealResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/workspace/file/reveal?path=src%2Findex.ts`,
      method: "POST",
      headers,
    });
    expect(revealResponse?.status).toBe(200);
    const [revealCommand, revealArgs] = expectedRevealInvocation(fs.realpathSync(path.join(root, "src", "index.ts")));
    expect(childProcessMocks.spawn).toHaveBeenLastCalledWith(revealCommand, revealArgs, {
      detached: true,
      stdio: "ignore",
    });

    const traversalResponse = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encoded}/workspace/files?path=..%2Foutside`,
      headers,
    });
    expect(traversalResponse?.status).toBe(400);
    expect(responseJson(traversalResponse!)).toMatchObject({ code: "workspace_files_path_invalid" });
  });

  it("uses the bound project's active root and label for workspace files", async () => {
    const root = tmpRoot();
    const workspace = path.join(root, "project-root");
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, "project.md"), "project", "utf8");
    const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
    const project = projectStore.add(workspace, "existing", "Research project");
    const manager = seedSession(path.join(root, "sessions"), "websocket:project-files", workspace);
    const session = manager.get("websocket:project-files")!;
    session.metadata.webuiProjectId = project.id;
    manager.save(session);
    const channel = makeChannel({ sessionManager: manager, projectStore, workspacePath: root });
    const headers = withApiToken(channel);

    const response = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encodeURIComponent("websocket:project-files")}/workspace/files`,
      headers,
    });

    expect(response?.status).toBe(200);
    expect(responseJson(response!)).toMatchObject({
      root: { kind: "project", label: "Research project" },
      entries: [{
        name: "project.md",
        path: "project.md",
        kind: "file",
        size: 7,
      }],
    });

    const projectListing = await channel.dispatchHttp(localConnection, {
      path: `/api/projects/${encodeURIComponent(project.id)}/workspace/files`,
      headers,
    });
    expect(projectListing?.status).toBe(200);
    expect(responseJson(projectListing!)).toMatchObject({
      root: { kind: "project", label: "Research project" },
      entries: [expect.objectContaining({ path: "project.md" })],
    });

    const projectFile = await channel.dispatchHttp(localConnection, {
      path: `/api/projects/${encodeURIComponent(project.id)}/workspace/file?path=project.md`,
      headers,
    });
    expect(Buffer.from(projectFile?.body as Buffer).toString("utf8")).toBe("project");
  });

  it("does not fall back to the task cwd when a bound project is missing", async () => {
    const root = tmpRoot();
    fs.writeFileSync(path.join(root, "task-only.txt"), "hidden", "utf8");
    const manager = seedSession(tmpRoot(), "websocket:missing-project-files", root);
    const session = manager.get("websocket:missing-project-files")!;
    session.metadata.webuiProjectId = "00000000-0000-4000-8000-000000000000";
    manager.save(session);
    const projectStore = new ProjectStore({ filePath: path.join(tmpRoot(), "projects.json") });
    const channel = makeChannel({ sessionManager: manager, projectStore, workspacePath: root });
    const headers = withApiToken(channel);

    const response = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encodeURIComponent("websocket:missing-project-files")}/workspace/files`,
      headers,
    });

    expect(response?.status).toBe(404);
    expect(responseJson(response!)).toMatchObject({ code: "project_not_found" });
  });

  it("does not fall back to the task cwd when the project registry is corrupt", async () => {
    const root = tmpRoot();
    const manager = seedSession(tmpRoot(), "websocket:corrupt-project-files", root);
    const session = manager.get("websocket:corrupt-project-files")!;
    session.metadata.webuiProjectId = "00000000-0000-4000-8000-000000000000";
    manager.save(session);
    const projectRegistryPath = path.join(tmpRoot(), "projects.json");
    fs.writeFileSync(projectRegistryPath, "not json", "utf8");
    const projectStore = new ProjectStore({ filePath: projectRegistryPath });
    const channel = makeChannel({ sessionManager: manager, projectStore, workspacePath: root });
    const headers = withApiToken(channel);

    const response = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encodeURIComponent("websocket:corrupt-project-files")}/workspace/files`,
      headers,
    });

    expect(response?.status).toBe(503);
    expect(responseJson(response!)).toMatchObject({ code: "project_registry_corrupt" });
  });

  it("reports an unavailable workspace when the session binding is missing", async () => {
    const manager = new SessionManager(tmpRoot());
    const session = new Session({ key: "websocket:missing-workspace-binding" });
    session.metadata.webui = true;
    manager.save(session);
    const channel = makeChannel({ sessionManager: manager });
    const headers = withApiToken(channel);

    const response = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encodeURIComponent("websocket:missing-workspace-binding")}/workspace/files`,
      headers,
    });

    expect(response?.status).toBe(422);
    expect(responseJson(response!)).toMatchObject({ code: "workspace_missing" });
  });

  it("serves the selected project environment before a Session exists", async () => {
    const root = tmpRoot();
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, "tracked.ts"), "changed\n", "utf8");
    const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
    const project = projectStore.add(workspace, "existing");
    const channel = makeChannel({ projectStore, workspacePath: workspace });
    const headers = withApiToken(channel);
    mockDirtyGitWorkspace(workspace);

    const response = await channel.dispatchHttp(localConnection, {
      path: `/api/projects/${encodeURIComponent(project.id)}/environment`,
      headers,
    });

    expect(response?.status).toBe(200);
    expect(responseJson(response!)).toMatchObject({
      snapshot: {
        scope_kind: "project",
        scope_key: project.id,
        cwd: fs.realpathSync(workspace),
        status: "ready",
        repository: { branch: "zy_git_v1.0.7" },
        goal: null,
      },
    });
  });

  it("moves a deleted shared project's sessions to the local project on the same folder", async ({ task }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `memmy-ws-reassign-${task.id}-`));
    tmpDirs.push(root);
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
    // One folder, two projects: a local project and the shared project's carrier.
    const local = projectStore.add(workspace, "existing", "本地项目");
    const carrier = projectStore.add(workspace, "existing", "协作项目", { allowShared: true });

    const manager = new SessionManager(root);
    for (const [key, projectId] of [["websocket:shared-1", carrier.id], ["websocket:local-1", local.id]] as const) {
      const session = new Session({ key });
      session.metadata.webui = true;
      session.metadata.webuiProjectId = projectId;
      session.metadata.webuiWorkspaceCwd = fs.realpathSync(workspace);
      session.addMessage("user", "hi");
      manager.save(session);
    }

    const channel = makeChannel({ projectStore, sessionManager: manager, workspacePath: workspace });
    const moved = await channel.dispatchHttp(localConnection, {
      method: "POST",
      path: "/api/sessions/reassign-project",
      headers: withApiToken(channel),
      body: JSON.stringify({ fromProjectId: carrier.id, toProjectId: local.id })
    });

    expect(moved?.status).toBe(200);
    expect(responseJson(moved!)).toMatchObject({ moved: 1 });
    // The shared project's session now belongs to the local project, and the local one is untouched.
    expect((manager.get("websocket:shared-1") as Session).metadata.webuiProjectId).toBe(local.id);
    expect((manager.get("websocket:local-1") as Session).metadata.webuiProjectId).toBe(local.id);
  });

  it("refuses to move sessions to a project on a different folder", async ({ task }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `memmy-ws-reassign-deny-${task.id}-`));
    tmpDirs.push(root);
    const one = path.join(root, "one");
    const two = path.join(root, "two");
    fs.mkdirSync(one, { recursive: true });
    fs.mkdirSync(two, { recursive: true });
    const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
    const from = projectStore.add(one, "existing", "one");
    const to = projectStore.add(two, "existing", "two");

    const channel = makeChannel({ projectStore, sessionManager: new SessionManager(root), workspacePath: one });
    const response = await channel.dispatchHttp(localConnection, {
      method: "POST",
      path: "/api/sessions/reassign-project",
      headers: withApiToken(channel),
      body: JSON.stringify({ fromProjectId: from.id, toProjectId: to.id })
    });

    // A session records the folder it ran in, so it cannot move to a project elsewhere.
    expect(response?.status).toBe(400);
  });

  it("serves bootstrap, session listing, and session messages behind API tokens", async ({ task }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `memmy-ws-http-${task.id}-`));
    tmpDirs.push(root);
    const manager = new SessionManager(root);
    const session = new Session({ key: "websocket:abc" });
    session.metadata.webui = true;
    session.metadata.webuiProjectId = null;
    session.metadata.webuiWorkspaceCwd = fs.realpathSync(root);
    session.addMessage("user", "hi");
    session.addMessage("assistant", "hello back");
    manager.save(session);
    const other = new Session({ key: "telegram:abc" });
    other.addMessage("user", "outside");
    manager.save(other);

    const channel = new WebSocketChannel(
      { enabled: true, allowFrom: ["*"], host: "127.0.0.1", port: 0, path: "/", websocketRequiresToken: false },
      new MessageBus(),
      {
        sessionManager: manager,
        runtimeModelName: () => "openai/gpt-4.1",
        runtimeToolNames: () => ["exec", "read_file"],
      },
    );
    running.push(channel);
    await channel.start();
    const port = (channel as any).server.address().port;

    const denied = await fetch(`http://127.0.0.1:${port}/api/sessions`);
    expect(denied.status).toBe(401);

    const boot = await fetch(`http://127.0.0.1:${port}/webui/bootstrap`);
    expect(boot.status).toBe(200);
    const body = await boot.json() as Record<string, any>;
    expect(body.token).toMatch(/^nbwt_/);
    expect(body.ws_path).toBe("/");
    expect(body.model_name).toBe("openai/gpt-4.1");
    expect(body.tool_names).toEqual(["exec", "read_file"]);

    const headers = { Authorization: `Bearer ${body.token}` };
    const listing = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers });
    expect(listing.status).toBe(200);
    const sessions = (await listing.json() as any).sessions;
    expect(sessions.map((row: any) => row.key)).toEqual(["websocket:abc"]);
    expect(sessions[0]).not.toHaveProperty("path");

    const messages = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent("websocket:abc")}/messages`, { headers });
    expect(messages.status).toBe(200);
    const payload = await messages.json() as Record<string, any>;
    expect(payload.key).toBe("websocket:abc");
    expect(payload.messages.map((msg: any) => msg.role)).toEqual(["user", "assistant"]);
  });

  it("seeds a finished webui chat without running the agent", async ({ task }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `memmy-ws-seed-${task.id}-`));
    tmpDirs.push(root);
    const manager = new SessionManager(root);
    const channel = new WebSocketChannel(
      { enabled: true, allowFrom: ["*"], host: "127.0.0.1", port: 0, path: "/", websocketRequiresToken: false },
      new MessageBus(),
      { sessionManager: manager, workspacePath: root },
    );
    running.push(channel);
    await channel.start();
    const port = (channel as any).server.address().port;

    const boot = await fetch(`http://127.0.0.1:${port}/webui/bootstrap`);
    expect(boot.status).toBe(200);
    const body = await boot.json() as Record<string, any>;
    const headers = {
      Authorization: `Bearer ${body.token}`,
      "Content-Type": "application/json",
    };

    const seeded = await fetch(`http://127.0.0.1:${port}/api/webui/seed-chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        user_text: "Organize my latest project",
        assistant_text: "Hi Xiaoyan,\n\nFirst report body.",
        title: "First report",
      }),
    });
    expect(seeded.status).toBe(200);
    const seededBody = await seeded.json() as Record<string, any>;
    expect(seededBody.chat_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(seededBody.session_key).toBe(`websocket:${seededBody.chat_id}`);

    const thread = await fetch(
      `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(seededBody.session_key)}/webui-thread`,
      { headers },
    );
    expect(thread.status).toBe(200);
    const threadBody = await thread.json() as Record<string, any>;
    expect(threadBody.last_turn_closed).toBe(true);
    expect(threadBody.messages.map((msg: any) => msg.role)).toEqual(["user", "assistant"]);
    expect(threadBody.messages[0].content).toBe("Organize my latest project");
    expect(threadBody.messages[1].content).toContain("First report body");

    const listing = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers });
    expect(listing.status).toBe(200);
    const sessions = (await listing.json() as any).sessions;
    expect(sessions.some((row: any) => row.key === seededBody.session_key && row.title === "First report")).toBe(true);
  });

  it("seeds a chat bound to a project and only writes the user message", async () => {
    // The second step of the guide needs a task that already has a first sentence but no reply yet, and it has to
    // land in the demo project.
    const root = tmpRoot("memmy-ws-seed-project-");
    const workspace = path.join(root, "project-root");
    fs.mkdirSync(workspace);
    const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
    const project = projectStore.add(workspace, "existing", "演示项目");
    const manager = new SessionManager(path.join(root, "sessions"));
    const channel = makeChannel({ sessionManager: manager, projectStore, workspacePath: root });
    const headers = withApiToken(channel);

    const seeded = await channel.dispatchHttp(localConnection, {
      path: "/api/webui/seed-chat",
      method: "POST",
      headers,
      body: JSON.stringify({
        user_text: "请小饭团查一下上次分享会一共来了多少人",
        project_id: project.id,
        title: "请小饭团查一下上次分享会一共来了多少人",
      }),
    });
    expect(seeded?.status).toBe(200);
    const seededBody = responseJson(seeded!);
    expect(seededBody.chat_id).toMatch(/^[0-9a-f-]{36}$/i);

    const session = manager.get(seededBody.session_key);
    expect(session).toBeTruthy();
    expect(session!.metadata.webuiProjectId).toBe(project.id);
    expect(session!.metadata.webuiWorkspaceCwd).toBe(fs.realpathSync(workspace));

    const thread = await channel.dispatchHttp(localConnection, {
      path: `/api/sessions/${encodeURIComponent(seededBody.session_key)}/webui-thread`,
      headers,
    });
    const threadBody = responseJson(thread!);
    // Only the user sentence, with no pretended reply; this turn still counts as finished, so the UI does not show it
    // as running.
    expect(threadBody.messages.map((msg: any) => msg.role)).toEqual(["user"]);
    expect(threadBody.messages[0].content).toBe("请小饭团查一下上次分享会一共来了多少人");
    expect(threadBody.last_turn_closed).toBe(true);
  });

  it("refuses to seed into a project that does not exist", async () => {
    // The project was removed or never existed: it answers with the status codes and reasons of project binding
    // rather than creating a task of unclear ownership.
    const root = tmpRoot("memmy-ws-seed-missing-");
    const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
    const channel = makeChannel({
      sessionManager: new SessionManager(path.join(root, "sessions")),
      projectStore,
      workspacePath: root,
    });
    const headers = withApiToken(channel);

    const seeded = await channel.dispatchHttp(localConnection, {
      path: "/api/webui/seed-chat",
      method: "POST",
      headers,
      body: JSON.stringify({
        user_text: "查一下签到表",
        project_id: "11111111-1111-4111-8111-111111111111",
      }),
    });
    expect(seeded?.status).toBe(404);
    expect(responseJson(seeded!)).toMatchObject({ error: "project_not_found" });
  });

  it("still needs the user message when seeding", async () => {
    const root = tmpRoot("memmy-ws-seed-empty-");
    const channel = makeChannel({ sessionManager: new SessionManager(root), workspacePath: root });
    const headers = withApiToken(channel);

    const seeded = await channel.dispatchHttp(localConnection, {
      path: "/api/webui/seed-chat",
      method: "POST",
      headers,
      body: JSON.stringify({ assistant_text: "只有回复没有提问" }),
    });
    expect(seeded?.status).toBe(400);
  });

  it("allows local renderer CORS preflight for WebUI bootstrap", async () => {
    const channel = makeChannel({ config: { tokenIssueSecret: "secret" } });
    const port = await startChannel(channel);
    const origin = "http://127.0.0.1:19000";

    const preflight = await fetch(`http://127.0.0.1:${port}/webui/bootstrap`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "x-memmy-agent-auth"
      }
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-memmy-agent-auth");
    expect(preflight.headers.get("access-control-allow-methods")).toBe(
      "GET, POST, PATCH, DELETE, OPTIONS",
    );

    const boot = await fetch(`http://127.0.0.1:${port}/webui/bootstrap`, {
      headers: {
        Origin: origin,
        "X-Memmy-Agent-Auth": "secret"
      }
    });
    expect(boot.status).toBe(200);
    expect(boot.headers.get("access-control-allow-origin")).toBe(origin);
    expect(await boot.json()).toEqual(expect.objectContaining({ ws_path: "/" }));
  });

  it("serves static SPA assets and rejects traversal", async ({ task }) => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), `memmy-ws-static-${task.id}-`));
    tmpDirs.push(dist);
    fs.writeFileSync(path.join(dist, "index.html"), "<main>memmy</main>");
    fs.writeFileSync(path.join(dist, "app.js"), "console.log('ok');");

    const channel = new WebSocketChannel(
      { enabled: true, allowFrom: ["*"], host: "127.0.0.1", port: 0, path: "/", websocketRequiresToken: false },
      new MessageBus(),
      { staticDistPath: dist },
    );
    running.push(channel);
    await channel.start();
    const port = (channel as any).server.address().port;

    const app = await fetch(`http://127.0.0.1:${port}/app.js`);
    expect(app.status).toBe(200);
    expect(await app.text()).toBe("console.log('ok');");
    expect(app.headers.get("cache-control")).toContain("immutable");

    const fallback = await fetch(`http://127.0.0.1:${port}/chat/abc`);
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toBe("<main>memmy</main>");

    expect((channel as any).serveStatic("/../secret.txt").status).toBe(403);
  });

  it("does not serve removed extension settings routes", async () => {
    const channel = makeChannel({ sessionManager: seedSession(tmpRoot()) });
    const port = await startChannel(channel);
    const headers = await authHeaders(port);
    const removedRoute = `/api/settings/${["cli", "apps"].join("-")}`;

    const catalog = await fetch(`http://127.0.0.1:${port}${removedRoute}`, { headers });
    expect(catalog.status).toBe(404);

    const installed = await fetch(`http://127.0.0.1:${port}${removedRoute}/install?name=gimp`, { headers });
    expect(installed.status).toBe(404);
  });

  it("passes the requested bundle id through to the application icon reader", async () => {
    vi.spyOn(historyPlatform, "isComputerHistorySupported").mockReturnValue(true);
    const channel = makeChannel({ sessionManager: seedSession(tmpRoot()) });
    const port = await startChannel(channel);
    const headers = await authHeaders(port);
    // The router hands the path, query and all, on `request.path`. Reading the
    // query off anything else loses the bundle id without failing the route,
    // which showed up only as every application falling back to a placeholder.
    const applicationIcon = vi.spyOn(channel.computerHistory, "applicationIcon")
      .mockResolvedValue("data:image/png;base64,AAA");

    const response = await fetch(
      `http://127.0.0.1:${port}/api/computer-history/app-icon?bundle_id=${encodeURIComponent("5ZSL2CJU2T.com.dingtalk.mac")}`,
      { headers },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ icon: "data:image/png;base64,AAA" });
    expect(applicationIcon).toHaveBeenCalledWith("5ZSL2CJU2T.com.dingtalk.mac");

    const missing = await fetch(`http://127.0.0.1:${port}/api/computer-history/app-icon`, { headers });
    expect(missing.status).toBe(400);
    applicationIcon.mockRestore();
  });

  it("serves MCP preset settings routes and validates JSON header payloads", async () => {
    const seen: Array<[string | null, Record<string, string[]>]> = [];
    routeMocks.mcpPresetsSettingsAction.mockImplementation(
      async (action: string | null, query: Record<string, string[]>) => {
        seen.push([action, query]);
        if (action == null) {
          return {
            presets: [
              {
                name: "browserbase",
                display_name: "Browserbase",
                category: "browser",
                description: "Cloud browser automation",
                status: "not_installed",
              },
            ],
            installed_count: 0,
          };
        }
        const subject = action === "import" ? "config" : query.name?.[0] ?? "config";
        return {
          presets: [],
          installed_count: 1,
          requires_restart: false,
          hot_reload: { ok: true, message: "MCP config reloaded.", requires_restart: false },
          last_action: { ok: true, message: `${action}:${subject} MCP config reloaded.` },
        };
      },
    );

    const channel = makeChannel({ sessionManager: seedSession(tmpRoot()) });
    const port = await startChannel(channel);

    const denied = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets`);
    expect(denied.status).toBe(401);

    const headers = await authHeaders(port);
    const catalog = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets`, { headers });
    expect(catalog.status).toBe(200);
    expect(((await catalog.json()) as any).presets[0].name).toBe("browserbase");

    const values = JSON.stringify({ browserbase_api_key: "bb_live_secret" });
    const enabled = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/enable?name=browserbase`, {
      headers: { ...headers, "X-Memmy-Agent-MCP-Values": values },
    });
    expect(enabled.status).toBe(200);
    expect(seen.at(-1)?.[1].browserbase_api_key).toEqual(["bb_live_secret"]);
    const bodyText = await enabled.text();
    expect(bodyText).not.toContain("bb_live_secret");
    const body = JSON.parse(bodyText);
    expect(body.last_action.message).toBe("enable:browserbase MCP config reloaded.");
    expect(body.hot_reload.ok).toBe(true);
    expect(body.restart_required_sections).toEqual([]);

    const badHeader = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/enable?name=browserbase`, {
      headers: { ...headers, "X-Memmy-Agent-MCP-Values": "[]" },
    });
    expect(badHeader.status).toBe(400);

    const custom = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/custom`, {
      headers: { ...headers, "X-Memmy-Agent-MCP-Values": JSON.stringify({ name: "docs", command: "npx" }) },
    });
    expect(custom.status).toBe(200);
    expect(seen.at(-1)?.[1].command).toEqual(["npx"]);
    expect(((await custom.json()) as any).last_action.message).toBe("custom:docs MCP config reloaded.");

    const imported = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/import`, {
      headers: { ...headers, "X-Memmy-Agent-MCP-Values": JSON.stringify({ config: "{}" }) },
    });
    expect(imported.status).toBe(200);
    expect(((await imported.json()) as any).last_action.message).toBe("import:config MCP config reloaded.");

    const tools = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/tools`, {
      headers: { ...headers, "X-Memmy-Agent-MCP-Values": JSON.stringify({ name: "docs", enabled_tools: [] }) },
    });
    expect(tools.status).toBe(200);
    expect(((await tools.json()) as any).last_action.message).toBe("tools:docs MCP config reloaded.");
  });

  it("reloads MCP runtime settings through an authenticated admin route", async () => {
    const channel = makeChannel({ sessionManager: seedSession(tmpRoot()) });
    const port = await startChannel(channel);

    const denied = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/reload`, { method: "POST" });
    expect(denied.status).toBe(401);

    const headers = await authHeaders(port);
    const token = headers.Authorization.slice("Bearer ".length);
    const rejectedQueryToken = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/reload?token=${encodeURIComponent(token)}`, {
      method: "POST",
    });
    expect(rejectedQueryToken.status).toBe(401);
    const rejectedGet = await fetch(`http://127.0.0.1:${port}/api/settings/mcp-presets/reload`, { headers });
    expect(rejectedGet.status).toBe(405);
    expect(channel.bus.inbound.getNowait()).toBeUndefined();

    const responsePromise = channel.handleSettingsMcpPresets({
      method: "POST",
      headers,
      path: "/api/settings/mcp-presets/reload",
    }, "reload");
    const control = await channel.bus.consumeInbound();
    expect(control.metadata[INBOUND_META_RUNTIME_CONTROL]).toBe(RUNTIME_CONTROL_MCP_RELOAD);
    control.metadata[RUNTIME_CONTROL_ACK].resolve({
      ok: true,
      message: "MCP config reloaded without restarting memmy.",
      requires_restart: false,
    });

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual(expect.objectContaining({ ok: true, requires_restart: false }));
    expect(channel.bus.inbound.getNowait()).toBeUndefined();
  });

  it("serves image generation tool settings without accepting retired catalog fields", async () => {
    const root = tmpRoot();
    configImageModel(root);
    const channel = makeChannel({ sessionManager: seedSession(root) });
    const port = await startChannel(channel);
    const headers = await authHeaders(port);

    const params = new URLSearchParams({
      enabled: "true",
      max_images_per_turn: "24",
    });
    const updated = await fetch(`http://127.0.0.1:${port}/api/settings/image-generation/update?${params}`, { headers });

    const updatedText = await updated.text();
    expect(updated.status, updatedText).toBe(200);
    const body = JSON.parse(updatedText) as Record<string, any>;
    expect(body.image_generation.max_images_per_turn).toBe(24);
    expect(loadConfig(process.env.MEMMY_CONFIG).tools.imageGeneration).toMatchObject({
      enabled: true,
      maxImagesPerTurn: 24,
    });

    const retired = await fetch(
      `http://127.0.0.1:${port}/api/settings/image-generation/update?provider=openai&model=gpt-image-2`,
      { headers },
    );
    expect(retired.status).toBe(400);

    const unlimited = await fetch(
      `http://127.0.0.1:${port}/api/settings/image-generation/update?max_images_per_turn=null`,
      { headers },
    );
    expect(unlimited.status).toBe(200);
    expect(((await unlimited.json()) as any).image_generation.max_images_per_turn).toBeNull();
    expect(loadConfig(process.env.MEMMY_CONFIG).tools.imageGeneration.maxImagesPerTurn).toBeNull();

    const settings = await fetch(`http://127.0.0.1:${port}/api/settings`, { headers });
    expect(settings.status).toBe(200);
    const settingsBody = (await settings.json()) as Record<string, any>;
    expect(settingsBody.image_generation.max_images_per_turn).toBeNull();
    expect(settingsBody.image_generation).not.toHaveProperty("providers");

    const rejected = await fetch(
      `http://127.0.0.1:${port}/api/settings/image-generation/update?apiKey=sk-after&unexpected=value`,
      { headers },
    );
    expect(rejected.status).toBe(400);
    expect(loadConfig(process.env.MEMMY_CONFIG).tools.imageGeneration.toObject()).not.toHaveProperty("apiKey");
  });

  it("lists only websocket sessions on the WebUI sessions route", async () => {
    const manager = seedMany(tmpRoot(), ["cli:direct", "slack:C123", "lark:oc_abc", "websocket:alpha", "websocket:beta"]);
    const channel = makeChannel({ sessionManager: manager });
    const port = await startChannel(channel);
    const listing = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: await authHeaders(port) });
    expect(listing.status).toBe(200);
    const keys = new Set(((await listing.json()) as any).sessions.map((session: any) => session.key));
    expect(keys).toEqual(new Set(["websocket:alpha", "websocket:beta"]));
  });

  it("returns an empty session list without synthesizing a phantom WebUI chat", async () => {
    const manager = seedMany(tmpRoot(), ["cli:direct", "slack:C123", "lark:oc_abc"]);
    const channel = makeChannel({ sessionManager: manager });
    const port = await startChannel(channel);
    const listing = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: await authHeaders(port) });
    expect(listing.status).toBe(200);
    const body = await listing.json() as { sessions: unknown[] };
    expect(body.sessions).toEqual([]);
  });

  it("uses session message timestamps for WebUI thread messages when transcripts omit time", () => {
    const root = tmpRoot();
    process.env.MEMMY_AGENT_DATA_DIR = root;
    const manager = new SessionManager(root);
    const session = new Session({ key: "websocket:timed" });
    bindWebuiSession(session, root);
    session.addMessage("user", "你好", { timestamp: "2026-06-19T08:07:00.000Z" });
    session.addMessage("assistant", "你好！", { timestamp: "2026-06-19T08:07:03.000Z" });
    manager.save(session);
    appendTranscriptObject("websocket:timed", { event: "user", chat_id: "timed", text: "你好" });
    appendTranscriptObject("websocket:timed", { event: "message", chat_id: "timed", text: "你好！" });
    const channel = makeChannel({ sessionManager: manager });

    const response = channel.handleWebuiThreadGet(
      { headers: withApiToken(channel) },
      encodeURIComponent("websocket:timed"),
    );
    expect(response.status).toBe(200);
    const body = responseJson(response);
    expect(body.messages[0]).toMatchObject({ role: "user", content: "你好", createdAt: Date.parse("2026-06-19T08:07:00.000Z") });
    expect(body.messages[1]).toMatchObject({ role: "assistant", content: "你好！", createdAt: Date.parse("2026-06-19T08:07:03.000Z") });
  });

  it("replays context compaction transcript rows as one WebUI divider message", () => {
    const root = tmpRoot();
    process.env.MEMMY_AGENT_DATA_DIR = root;
    const manager = new SessionManager(root);
    const session = new Session({ key: "websocket:compact" });
    bindWebuiSession(session, root);
    session.addMessage("user", "继续");
    manager.save(session);
    appendTranscriptObject("websocket:compact", { event: "user", chat_id: "compact", text: "继续" });
    appendTranscriptObject("websocket:compact", {
      event: "context_compaction",
      chat_id: "compact",
      compaction_id: "context-compaction:turn-1",
      status: "running",
      text: "会话压缩中",
    });
    appendTranscriptObject("websocket:compact", {
      event: "context_compaction",
      chat_id: "compact",
      compaction_id: "context-compaction:turn-1",
      status: "done",
      text: "压缩已完成",
    });
    const channel = makeChannel({ sessionManager: manager });

    const response = channel.handleWebuiThreadGet(
      { headers: withApiToken(channel) },
      encodeURIComponent("websocket:compact"),
    );

    expect(response.status).toBe(200);
    const body = responseJson(response);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1]).toMatchObject({
      id: "context-compaction:context-compaction:turn-1",
      role: "tool",
      kind: "context_compaction",
      content: "压缩已完成",
      compactionId: "context-compaction:turn-1",
      compactionStatus: "done",
      isStreaming: false,
    });
    expect(body.messages[1]).not.toHaveProperty("traces");
  });

  it("serves the latest compaction summary for WebUI sessions only", async () => {
    const root = tmpRoot();
    const manager = new SessionManager(root);
    const legacy = new Session({ key: "websocket:legacy-summary" });
    bindWebuiSession(legacy, root);
    legacy.metadata.lastSummary = "legacy text summary";
    manager.save(legacy);
    const dag = new Session({ key: "websocket:dag-summary" });
    bindWebuiSession(dag, root);
    dag.metadata.lastSummary = {
      text: "DAG snapshot summary",
      mode: "dag",
      dagSnapshotId: "snapshot-1",
      lastActive: "2026-07-08T08:00:00.000Z",
    };
    manager.save(dag);
    const empty = new Session({ key: "websocket:no-summary" });
    bindWebuiSession(empty, root);
    empty.metadata.lastSummary = { text: "" };
    manager.save(empty);
    const cli = new Session({ key: "cli:direct" });
    cli.metadata.lastSummary = "outside WebUI";
    manager.save(cli);
    const channel = makeChannel({ sessionManager: manager });
    const headers = withApiToken(channel);
    const route = (key: string) => `/api/sessions/${encodeURIComponent(key)}/last-compaction`;

    const denied = await channel.dispatchHttp(localConnection, { path: route("websocket:legacy-summary"), headers: {} });
    expect(denied?.status).toBe(401);

    const legacyResponse = await channel.dispatchHttp(localConnection, { path: route("websocket:legacy-summary"), headers });
    expect(legacyResponse?.status).toBe(200);
    expect(responseJson(legacyResponse!)).toEqual({
      available: true,
      sessionKey: "websocket:legacy-summary",
      mode: "text",
      text: "legacy text summary",
      lastActive: null,
    });

    const dagResponse = await channel.dispatchHttp(localConnection, { path: route("websocket:dag-summary"), headers });
    expect(dagResponse?.status).toBe(200);
    expect(responseJson(dagResponse!)).toEqual({
      available: true,
      sessionKey: "websocket:dag-summary",
      mode: "dag",
      text: "DAG snapshot summary",
      lastActive: "2026-07-08T08:00:00.000Z",
      dagSnapshotId: "snapshot-1",
    });

    const emptyResponse = await channel.dispatchHttp(localConnection, { path: route("websocket:no-summary"), headers });
    expect(emptyResponse?.status).toBe(200);
    expect(responseJson(emptyResponse!)).toEqual({
      available: false,
      sessionKey: "websocket:no-summary",
      mode: null,
      text: "",
      lastActive: null,
    });

    const cliResponse = await channel.dispatchHttp(localConnection, { path: route("cli:direct"), headers });
    expect(cliResponse?.status).toBe(404);
  });

  it("scopes WebUI sidebar state routes to the configured data directory", async () => {
    const root = tmpRoot();
    process.env.MEMMY_AGENT_DATA_DIR = root;
    const channel = makeChannel({ sessionManager: seedSession(root, "websocket:sidebar") });
    const port = await startChannel(channel);
    const headers = await authHeaders(port);

    const initial = await fetch(`http://127.0.0.1:${port}/api/webui/sidebar-state`, { headers });
    expect(initial.status).toBe(200);
    expect(((await initial.json()) as any).pinned_keys).toEqual([]);

    const payload = {
      pinned_keys: ["websocket:sidebar"],
      archived_keys: ["websocket:old"],
      title_overrides: { "websocket:sidebar": "Pinned work" },
      view: { density: "compact", show_archived: true, show_project_archived: true },
    };
    const updated = await fetch(`http://127.0.0.1:${port}/api/webui/sidebar-state/update`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ base_updated_at: null, state: payload }),
    });
    expect(updated.status).toBe(200);
    const body = (await updated.json()) as Record<string, any>;
    expect(body.pinned_keys).toEqual(["websocket:sidebar"]);
    expect(body.title_overrides).toEqual({ "websocket:sidebar": "Pinned work" });
    expect(body.view.density).toBe("compact");
    expect(body.view.show_archived).toBe(true);
    expect(body.view.show_project_archived).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, "webui", "sidebar-state.json"), "utf8")).pinned_keys).toEqual(["websocket:sidebar"]);
  });

  it("removes session and WebUI transcript files from the delete route", async () => {
    const root = tmpRoot();
    process.env.MEMMY_AGENT_DATA_DIR = root;
    const manager = seedSession(root, "websocket:doomed");
    appendTranscriptObject("websocket:doomed", { event: "user", chat_id: "doomed", text: "x" });
    const cancelActiveTasks = vi.fn(async () => 1);
    const closeBrowserChat = vi.fn(async () => undefined);
    const channel = makeChannel({
      sessionManager: manager,
      cancelActiveTasks,
      closeBrowserChat,
    });
    const port = await startChannel(channel);
    const headers = await authHeaders(port);

    expect(fs.existsSync(manager.pathFor("websocket:doomed"))).toBe(true);
    expect(fs.existsSync(webuiTranscriptPath("websocket:doomed"))).toBe(true);
    const deleted = await fetch(`http://127.0.0.1:${port}/api/sessions/websocket:doomed/delete`, { headers });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as any).deleted).toBe(true);
    expect(fs.existsSync(manager.pathFor("websocket:doomed"))).toBe(false);
    expect(fs.existsSync(webuiTranscriptPath("websocket:doomed"))).toBe(false);
    expect(cancelActiveTasks).toHaveBeenCalledWith("websocket:doomed");
    expect(closeBrowserChat).toHaveBeenCalledWith("websocket", "doomed");
    expect(cancelActiveTasks.mock.invocationCallOrder[0]).toBeLessThan(
      closeBrowserChat.mock.invocationCallOrder[0],
    );
  });

  it("renames websocket session titles through the WebUI title route", async () => {
    const root = tmpRoot();
    const manager = seedSession(root, "websocket:rename");
    const channel = makeChannel({ sessionManager: manager });
    const port = await startChannel(channel);
    const headers = { ...(await authHeaders(port)), "content-type": "application/json" };

    const renamed = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent("websocket:rename")}/title`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "  我的会话  " }),
    });

    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as any).session).toMatchObject({
      key: "websocket:rename",
      title: "我的会话",
      preview: "hi from websocket:rename",
    });
    expect(manager.loadSession("websocket:rename")?.metadata).toMatchObject({
      title: "我的会话",
      titleUserEdited: true,
    });

    const listing = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers });
    expect(((await listing.json()) as any).sessions[0]).toMatchObject({ key: "websocket:rename", title: "我的会话" });
  });

  it("resolves, opens, and reveals WebUI artifacts through authenticated POST routes", async () => {
    const root = tmpRoot();
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const note = path.join(workspace, "result.md");
    const image = path.join(workspace, "diagram.png");
    const outside = path.join(root, "outside.md");
    const outsidePdf = path.join(root, "小短文.pdf");
    const outsideDir = path.join(root, "outside-dir");
    const missing = path.join(root, "missing.md");
    fs.writeFileSync(note, "# result", "utf8");
    fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(outside, "outside", "utf8");
    fs.writeFileSync(outsidePdf, "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");
    fs.mkdirSync(outsideDir);
    const resolvedNotePath = fs.realpathSync(note);
    const resolvedOutsideDir = fs.realpathSync(outsideDir);
    const spawn = childProcessMocks.spawn;
    const spawnSync = childProcessMocks.spawnSync;
    const sessionKey = "websocket:test";
    const channel = makeChannel({
      sessionManager: seedSession(root, sessionKey, workspace),
      workspacePath: workspace,
    });
    const port = await startChannel(channel);
    const headers = { ...(await authHeaders(port)), "content-type": "application/json" };

    const denied = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, {
      method: "POST",
      body: JSON.stringify({ path: note, sessionKey }),
    });
    expect(denied.status).toBe(401);

    const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, { headers });
    expect(wrongMethod.status).toBe(405);

    const resolvedFile = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: note, sessionKey }),
    });
    expect(resolvedFile.status).toBe(200);
    expect(await resolvedFile.json()).toMatchObject({
      ok: true,
      path: resolvedNotePath,
      name: "result.md",
      kind: "file",
      relative_path: "result.md"
    });

    const resolvedImage = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "diagram.png", sessionKey }),
    });
    expect(resolvedImage.status).toBe(200);
    expect(await resolvedImage.json()).toMatchObject({
      ok: true,
      name: "diagram.png",
      kind: "image",
      relative_path: "diagram.png",
      media_url: expect.stringMatching(/^\/api\/media\//)
    });

    const stagedOutside = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: outside, sessionKey }),
    });
    expect(stagedOutside.status).toBe(200);
    const stagedOutsideBody = await stagedOutside.json() as Record<string, unknown>;
    expect(stagedOutsideBody).toMatchObject({ ok: true, name: "outside.md", kind: "file", media_url: expect.stringMatching(/^\/api\/media\//) });
    expect(stagedOutsideBody).not.toHaveProperty("relative_path");

    const resolvedDirectory = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: outsideDir, sessionKey }),
    });
    expect(resolvedDirectory.status).toBe(200);
    expect(await resolvedDirectory.json()).toEqual({ ok: true, path: resolvedOutsideDir, name: "outside-dir", kind: "directory" });

    const rejected = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: missing, sessionKey }),
    });
    expect(rejected.status).toBe(404);

    if (process.platform !== "win32") {
      const rejectedSpecialFile = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/resolve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: "/dev/null", sessionKey }),
      });
      expect(rejectedSpecialFile.status).toBe(404);
    }

    const deniedOpen = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/open`, {
      method: "POST",
      body: JSON.stringify({ path: note, sessionKey }),
    });
    expect(deniedOpen.status).toBe(401);

    const wrongOpenMethod = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/open`, { headers });
    expect(wrongOpenMethod.status).toBe(405);

    const rejectedOpen = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: missing, sessionKey }),
    });
    expect(rejectedOpen.status).toBe(404);

    const opened = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: note, sessionKey }),
    });
    expect(opened.status).toBe(200);
    expect(await opened.json()).toEqual({ ok: true, path: resolvedNotePath });
    expect(spawnSync).toHaveBeenCalled();
    const openArgs = (spawnSync.mock.calls.at(-1) as unknown as [unknown, string[]])[1];
    expect(openArgs).not.toContain("-R");

    const openedUnicodePdf = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: outsidePdf, sessionKey }),
    });
    expect(openedUnicodePdf.status).toBe(200);
    const openedUnicodePdfBody = await openedUnicodePdf.json() as Record<string, any>;
    expect(path.basename(openedUnicodePdfBody.path)).toMatch(/^[a-f0-9]{12}-小短文\.pdf$/u);
    const openUnicodePdfArgs = (spawnSync.mock.calls.at(-1) as unknown as [unknown, string[]])[1];
    expect(openUnicodePdfArgs).toContain(openedUnicodePdfBody.path);

    const openedDirectory = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: outsideDir, sessionKey }),
    });
    expect(openedDirectory.status).toBe(200);
    expect(await openedDirectory.json()).toEqual({ ok: true, path: resolvedOutsideDir });
    const openDirectoryArgs = (spawnSync.mock.calls.at(-1) as unknown as [unknown, string[]])[1];
    expect(openDirectoryArgs).toContain(resolvedOutsideDir);

    const revealed = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/reveal`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: note, sessionKey }),
    });
    expect(revealed.status).toBe(200);
    expect(await revealed.json()).toEqual({ ok: true, path: resolvedNotePath });
    const [revealCommand, revealArgs] = expectedRevealInvocation(resolvedNotePath);
    expect(spawn).toHaveBeenLastCalledWith(revealCommand, revealArgs, {
      detached: true,
      stdio: "ignore",
    });

    const revealedDirectory = await fetch(`http://127.0.0.1:${port}/api/webui/artifacts/reveal`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: outsideDir, sessionKey }),
    });
    expect(revealedDirectory.status).toBe(200);
    expect(await revealedDirectory.json()).toEqual({ ok: true, path: resolvedOutsideDir });
    const [revealDirectoryCommand, revealDirectoryArgs] = expectedRevealInvocation(resolvedOutsideDir);
    expect(spawn).toHaveBeenLastCalledWith(revealDirectoryCommand, revealDirectoryArgs, {
      detached: true,
      stdio: "ignore",
    });
  });

  it("resolves artifacts for a draft task through its project instead of a session", async () => {
    const root = tmpRoot();
    const workspace = path.join(root, "draft-project");
    fs.mkdirSync(workspace, { recursive: true });
    const note = path.join(workspace, "notes.md");
    const image = path.join(workspace, "photo.png");
    const outside = path.join(root, "outside-draft.md");
    const missing = path.join(root, "missing-draft.md");
    fs.writeFileSync(note, "# draft", "utf8");
    fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(outside, "outside", "utf8");
    const resolvedNotePath = fs.realpathSync(note);
    const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
    const project = projectStore.add(workspace, "existing", "Draft project");
    const sessionKey = "websocket:draft-session";
    const channel = makeChannel({
      projectStore,
      sessionManager: seedSession(path.join(root, "sessions"), sessionKey, workspace),
      workspacePath: root,
    });
    const port = await startChannel(channel);
    const headers = { ...(await authHeaders(port)), "content-type": "application/json" };
    const post = (route: string, body: Record<string, unknown>): Promise<Response> => fetch(
      `http://127.0.0.1:${port}/api/webui/artifacts/${route}`,
      { method: "POST", headers, body: JSON.stringify(body) },
    );

    const resolvedNote = await post("resolve", { path: note, projectId: project.id });
    expect(resolvedNote.status).toBe(200);
    const resolvedNoteBody = await resolvedNote.json() as Record<string, any>;
    expect(resolvedNoteBody).toMatchObject({
      ok: true,
      path: resolvedNotePath,
      name: "notes.md",
      kind: "file",
      relative_path: "notes.md",
    });

    const resolvedRelativeNote = await post("resolve", { path: "notes.md", projectId: project.id });
    expect(resolvedRelativeNote.status).toBe(200);
    expect(await resolvedRelativeNote.json()).toMatchObject({
      ok: true,
      path: resolvedNotePath,
      kind: "file",
      relative_path: "notes.md",
    });

    const resolvedImage = await post("resolve", { path: "photo.png", projectId: project.id });
    expect(resolvedImage.status).toBe(200);
    expect(await resolvedImage.json()).toMatchObject({
      ok: true,
      kind: "image",
      relative_path: "photo.png",
      media_url: expect.stringMatching(/^\/api\/media\//),
    });

    // A path outside the project root behaves exactly like the session scope: it is served from the
    // staging cache and carries no `relative_path`. The project scope only changes where the root comes from.
    const outsideViaProject = await post("resolve", { path: outside, projectId: project.id });
    const outsideViaSession = await post("resolve", { path: outside, sessionKey });
    expect(outsideViaProject.status).toBe(200);
    expect(outsideViaSession.status).toBe(200);
    const outsideViaProjectBody = await outsideViaProject.json() as Record<string, any>;
    const outsideViaSessionBody = await outsideViaSession.json() as Record<string, any>;
    expect(outsideViaProjectBody).toMatchObject({ ok: true, name: "outside-draft.md", kind: "file" });
    expect(outsideViaProjectBody).not.toHaveProperty("relative_path");
    expect(outsideViaProjectBody).toEqual(outsideViaSessionBody);

    const rejected = await post("resolve", { path: missing, projectId: project.id });
    expect(rejected.status).toBe(404);

    const unknownProject = await post("resolve", { path: note, projectId: "00000000-0000-4000-8000-000000000000" });
    expect(unknownProject.status).toBe(404);
    expect(await unknownProject.json()).toMatchObject({ code: "project_not_found" });

    // The root is never taken from the body: a bare path plus a client-supplied root authorizes nothing.
    const bodyRoot = await post("resolve", { path: outside, cwd: workspace });
    expect(bodyRoot.status).toBe(400);

    const bothScopes = await post("resolve", { path: note, sessionKey, projectId: project.id });
    expect(bothScopes.status).toBe(400);

    const noScope = await post("resolve", { path: note });
    expect(noScope.status).toBe(400);

    const noPath = await post("resolve", { projectId: project.id });
    expect(noPath.status).toBe(400);

    const revealed = await post("reveal", { path: note, projectId: project.id });
    expect(revealed.status).toBe(200);
    expect(await revealed.json()).toEqual({ ok: true, path: resolvedNotePath });
    const [revealCommand, revealArgs] = expectedRevealInvocation(resolvedNotePath);
    expect(childProcessMocks.spawn).toHaveBeenLastCalledWith(revealCommand, revealArgs, {
      detached: true,
      stdio: "ignore",
    });

    const opened = await post("open", { path: note, projectId: project.id });
    expect(opened.status).toBe(200);
    expect(await opened.json()).toEqual({ ok: true, path: resolvedNotePath });

    const rejectedOpen = await post("open", { path: missing, projectId: project.id });
    expect(rejectedOpen.status).toBe(404);

    const rejectedReveal = await post("reveal", { path: outside, projectId: "00000000-0000-4000-8000-000000000000" });
    expect(rejectedReveal.status).toBe(404);
    expect(await rejectedReveal.json()).toMatchObject({ code: "project_not_found" });
  });

  it("accepts percent-encoded websocket session keys for messages and delete", async () => {
    const manager = seedSession(tmpRoot(), "websocket:encoded-key");
    const channel = makeChannel({ sessionManager: manager });
    const port = await startChannel(channel);
    const headers = await authHeaders(port);

    const encodedKey = encodeURIComponent("websocket:encoded-key");
    const messages = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodedKey}/messages`, { headers });
    expect(messages.status).toBe(200);
    expect(((await messages.json()) as any).key).toBe("websocket:encoded-key");

    expect(fs.existsSync(manager.pathFor("websocket:encoded-key"))).toBe(true);
    const deleted = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodedKey}/delete`, { headers });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as any).deleted).toBe(true);
    expect(fs.existsSync(manager.pathFor("websocket:encoded-key"))).toBe(false);
  });

  it("rejects non-websocket session keys for direct session routes", async () => {
    const manager = seedMany(tmpRoot(), ["websocket:kept", "cli:direct", "slack:C123"]);
    const channel = makeChannel({ sessionManager: manager });
    const port = await startChannel(channel);
    const headers = await authHeaders(port);

    const messages = await fetch(`http://127.0.0.1:${port}/api/sessions/cli:direct/messages`, { headers });
    expect(messages.status).toBe(404);
    expect(fs.existsSync(manager.pathFor("slack:C123"))).toBe(true);
    const deleted = await fetch(`http://127.0.0.1:${port}/api/sessions/slack:C123/delete`, { headers });
    expect(deleted.status).toBe(404);
    expect(fs.existsSync(manager.pathFor("slack:C123"))).toBe(true);
  });

  it("rejects invalid session keys on session routes", async () => {
    const channel = makeChannel({ sessionManager: seedSession(tmpRoot()) });
    const port = await startChannel(channel);
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions/bad%20key/messages`, { headers: await authHeaders(port) });
    expect(response.status).toBe(400);
  });

  it("serves the SPA index from a static distribution directory", async () => {
    const dist = tmpRoot("memmy-ws-static-");
    fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>nbweb</title>", "utf8");
    fs.writeFileSync(path.join(dist, "favicon.svg"), "<svg/>", "utf8");
    const channel = makeChannel({ sessionManager: seedSession(tmpRoot()), staticDistPath: dist });
    const port = await startChannel(channel);

    const root = await fetch(`http://127.0.0.1:${port}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("nbweb");
    const asset = await fetch(`http://127.0.0.1:${port}/favicon.svg`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("<svg");
    const spa = await fetch(`http://127.0.0.1:${port}/sessions/abc`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("nbweb");
  });

  it("returns 404 for unknown HTTP API routes", async () => {
    const channel = makeChannel();
    const port = await startChannel(channel);
    const response = await fetch(`http://127.0.0.1:${port}/api/unknown`);
    expect(response.status).toBe(404);
  });

  it("projects the runtime file memory snapshot into the command palette", () => {
    const root = tmpRoot();
    const configPath = path.join(root, "config.yaml");
    process.env.MEMMY_CONFIG = configPath;
    fs.writeFileSync(
      configPath,
      "fileMemory:\n  enabled: true\nsessionDag:\n  enabled: true\n",
      "utf8",
    );
    const disabled = makeChannel({ fileMemoryEnabled: false });
    const enabled = makeChannel({ fileMemoryEnabled: true });
    vi.spyOn(disabled as any, "checkApiToken").mockReturnValue(true);
    vi.spyOn(enabled as any, "checkApiToken").mockReturnValue(true);

    const disabledCommands = responseJson(
      (disabled as any).handleCommands({}),
    ).commands.map((entry: any) => entry.command);
    const enabledCommands = responseJson(
      (enabled as any).handleCommands({}),
    ).commands.map((entry: any) => entry.command);

    expect(disabledCommands).not.toContain("/dream");
    expect(enabledCommands).toEqual(
      expect.arrayContaining(["/dream", "/dream-log", "/dream-restore"]),
    );

    fs.writeFileSync(
      configPath,
      "fileMemory:\n  enabled: false\nsessionDag:\n  enabled: true\n",
      "utf8",
    );
    const afterDiskChange = responseJson(
      (enabled as any).handleCommands({}),
    ).commands.map((entry: any) => entry.command);
    expect(afterDiskChange).toContain("/dream");
  });

  it("lists the workspace skills a person can start from the command palette", () => {
    const root = tmpRoot();
    const workspacePath = path.join(root, "workspace");
    const skillDir = path.join(workspacePath, "skills", "weekly-report");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: weekly-report\ndescription: 把本周工作整理成周报。\n---\n\n# 整理周报\n",
      "utf8",
    );
    const channel = makeChannel({ workspacePath });
    vi.spyOn(channel as any, "checkApiToken").mockReturnValue(true);

    const body = responseJson((channel as any).handleCommands({}));

    expect(body.commands.map((entry: any) => entry.command)).toContain("/new");
    expect(body.skills).toContainEqual({
      name: "weekly-report",
      title: "整理周报",
      description: "把本周工作整理成周报。",
      source: "workspace",
    });
    expect(body.skills.map((skill: any) => skill.name)).not.toContain("agent-memory-onboarding");
  });

  it("purges expired API tokens while keeping live tokens", () => {
    const channel = makeChannel({ sessionManager: seedSession(tmpRoot()) });
    const now = Date.now() / 1000;
    (channel as any).apiTokens.set("expired", now - 1);
    (channel as any).apiTokens.set("live", now + 60);
    expect((channel as any).checkApiToken({ path: "/api/sessions", headers: { Authorization: "Bearer expired" } })).toBe(false);
    expect((channel as any).apiTokens.has("expired")).toBe(false);
    expect((channel as any).checkApiToken({ path: "/api/sessions", headers: { Authorization: "Bearer live" } })).toBe(true);
  });

  it("rejects wildcard host configuration without bootstrap auth", () => {
    expect(() => makeChannel({ config: { host: "0.0.0.0" } })).toThrow(/token/);
  });

  it("allows wildcard host configuration with a static token", () => {
    const channel = makeChannel({ config: { host: "0.0.0.0", token: "my-token" } });
    expect(channel.config.host).toBe("0.0.0.0");
  });

  it("allows wildcard host configuration with an issue secret", () => {
    const channel = makeChannel({ config: { host: "0.0.0.0", tokenIssueSecret: "s3cret" } });
    expect(channel.config.host).toBe("0.0.0.0");
  });

  it("rejects wildcard IPv6 configuration without bootstrap auth", () => {
    expect(() => makeChannel({ config: { host: "::" } })).toThrow(/token/);
  });

  it("allows wildcard IPv6 bootstrap when a secret is provided", () => {
    const channel = makeChannel({ config: { host: "::", tokenIssueSecret: "s3cret" } });
    const response = (channel as any).handleBootstrap(remoteConnection, { headers: { "X-Memmy-Agent-Auth": "s3cret" } });
    expect(response.status).toBe(200);
  });

  it("accepts the static websocket token as a bootstrap secret", () => {
    const channel = makeChannel({ config: { host: "0.0.0.0", token: "static-tok" } });
    const response = (channel as any).handleBootstrap(remoteConnection, { headers: { Authorization: "Bearer static-tok" } });
    expect(response.status).toBe(200);
    expect(responseJson(response).token).toMatch(/^nbwt_/);
  });

  it("allows localhost bootstrap without auth when no secret is configured", () => {
    const channel = makeChannel();
    const response = (channel as any).handleBootstrap(localConnection, noHeaders);
    expect(response.status).toBe(200);
  });

  it("prefers the runtime model name in bootstrap payloads", () => {
    const channel = makeChannel({ runtimeModelName: () => "  live/model  " });
    const response = (channel as any).handleBootstrap(localConnection, noHeaders);
    expect(response.status).toBe(200);
    expect(responseJson(response).model_name).toBe("live/model");
  });

  it("does not infer a global model name when runtime returns empty", () => {
    const root = tmpRoot();
    configModel(root, "from-disk");
    const channel = makeChannel({ runtimeModelName: () => "   " });
    const response = (channel as any).handleBootstrap(localConnection, noHeaders);
    expect(response.status).toBe(200);
    expect(responseJson(response).model_name).toBeNull();
  });

  it("does not infer a global model name when runtime resolver throws", () => {
    const root = tmpRoot();
    configModel(root, "from-disk");
    const channel = makeChannel({
      runtimeModelName: () => {
        throw new Error("resolver failed");
      },
    });
    const response = (channel as any).handleBootstrap(localConnection, noHeaders);
    expect(response.status).toBe(200);
    expect(responseJson(response).model_name).toBeNull();
  });

  it("rejects bootstrap with the wrong issue secret", () => {
    const channel = makeChannel({ config: { host: "0.0.0.0", tokenIssueSecret: "correct" } });
    const response = (channel as any).handleBootstrap(remoteConnection, { headers: { Authorization: "Bearer wrong" } });
    expect(response.status).toBe(401);
  });

  it("accepts remote bootstrap with a valid bearer secret", () => {
    const channel = makeChannel({ config: { host: "0.0.0.0", tokenIssueSecret: "s3cret" } });
    const response = (channel as any).handleBootstrap(remoteConnection, { headers: { Authorization: "Bearer s3cret" } });
    expect(response.status).toBe(200);
    expect(responseJson(response).token).toMatch(/^nbwt_/);
  });

  it("accepts remote bootstrap with the X-Memmy-Agent-Auth header", () => {
    const channel = makeChannel({ config: { host: "0.0.0.0", tokenIssueSecret: "s3cret" } });
    const response = (channel as any).handleBootstrap(remoteConnection, { headers: { "X-Memmy-Agent-Auth": "s3cret" } });
    expect(response.status).toBe(200);
  });

  it("refuses to remove a local project another account still shares", async () => {
    // Local project files are not per account, but shared bindings are stored per account. When signing in with
    // another account, a project a previous account shared looks like an ordinary local project, and removing it
    // would leave the cloud record pointing at a project that does not exist. The current account is ignored here and
    // every record is scanned to catch it.
    const root = tmpRoot();
    process.env.MEMMY_AGENT_DATA_DIR = root;
    // The binding records are stored under MEMMY_HOME, resolved the same way as collab-service's projectsDir.
    process.env.MEMMY_HOME = root;
    const projectFolder = path.join(root, "shared-project");
    fs.mkdirSync(projectFolder, { recursive: true });
    const projectStore = new ProjectStore({ filePath: path.join(root, "webui", "projects.json") });
    const project = projectStore.add(projectFolder, "blank", "共享给别的账号");
    const channel = makeChannel({ projectStore });
    // A real removal also has to clear this project's tasks: that step belongs to the session deletion service, and a
    // no-op is enough here.
    channel.setSessionDeletionServices({
      cronService: { removeWebuiJobsForSessionKeys: async () => undefined },
    } as never);
    const headers = withApiToken(channel);
    const deleteRoute = `/api/projects/${encodeURIComponent(project.id)}`;
    const linksDir = path.join(root, "projects", "online-project-1");
    fs.mkdirSync(linksDir, { recursive: true });
    // The profile this machine cached at that account's last login, which is how the refusal names it.
    const appDatabase = path.join(root, "app.sqlite");
    process.env.MEMMY_APP_DATABASE = appDatabase;
    {
      const db = new Database(appDatabase);
      db.exec(`
        CREATE TABLE app_settings (id TEXT PRIMARY KEY, active_uuid TEXT);
        CREATE TABLE cloud_accounts (user_id TEXT, nickname TEXT, phone TEXT, email TEXT);
      `);
      db.prepare("INSERT INTO app_settings (id, active_uuid) VALUES ('default', ?)").run("current-account");
      db.prepare("INSERT INTO cloud_accounts (user_id, nickname, phone, email) VALUES (?, ?, ?, ?)")
        .run("another-account", "孙落", "19921483685", null);
      db.close();
    }

    fs.writeFileSync(path.join(linksDir, "links.json"), JSON.stringify({
      projectId: "online-project-1",
      accountId: "another-account",
      localProjectId: project.id,
    }), "utf8");

    const blocked = await channel.dispatchHttp(localConnection, { path: deleteRoute, method: "DELETE", headers });
    expect(blocked?.status).toBe(409);
    expect(responseJson(blocked!)).toMatchObject({
      code: "project_shared_elsewhere",
      // The person is told which account to sign in, in the same shape as the account row in settings.
      data: {
        accounts: [{ accountId: "another-account", nickname: "孙落", identifier: "199****3685" }]
      }
    });
    // Being blocked means nothing was removed: the project is still in the local list.
    expect(projectStore.listActive().map((item) => item.id)).toContain(project.id);

    // Once that account stops sharing, the binding in the record is cleared and removal proceeds as usual.
    fs.writeFileSync(path.join(linksDir, "links.json"), JSON.stringify({
      projectId: "online-project-1",
      accountId: "another-account",
      localProjectId: null,
    }), "utf8");

    const removed = await channel.dispatchHttp(localConnection, { path: deleteRoute, method: "DELETE", headers });
    expect(removed?.status).toBe(200);
    expect(projectStore.listActive().map((item) => item.id)).not.toContain(project.id);
  });

  it("reports a leftover binding of the current account so the desktop can clear it and retry", async () => {
    // The sidebar hides "remove" for projects the current account still shares, and being removed by the owner
    // leaves this computer pointing at a cloud project that no longer exists. Reaching the guard with only this
    // account's binding therefore means a leftover: it is reported separately so the desktop re-reads the list
    // (which releases it) instead of pointing at a "stop sharing" entry the interface does not show.
    const root = tmpRoot();
    process.env.MEMMY_AGENT_DATA_DIR = root;
    process.env.MEMMY_HOME = root;
    const projectFolder = path.join(root, "left-project");
    fs.mkdirSync(projectFolder, { recursive: true });
    const projectStore = new ProjectStore({ filePath: path.join(root, "webui", "projects.json") });
    const project = projectStore.add(projectFolder, "blank", "被移出后的项目");
    const channel = makeChannel({ projectStore });
    channel.setSessionDeletionServices({
      cronService: { removeWebuiJobsForSessionKeys: async () => undefined },
    } as never);
    const headers = withApiToken(channel);
    const deleteRoute = `/api/projects/${encodeURIComponent(project.id)}`;

    const appDatabase = path.join(root, "app.sqlite");
    process.env.MEMMY_APP_DATABASE = appDatabase;
    {
      const db = new Database(appDatabase);
      db.exec(`
        CREATE TABLE app_settings (id TEXT PRIMARY KEY, active_uuid TEXT);
        CREATE TABLE cloud_accounts (user_id TEXT, nickname TEXT, phone TEXT, email TEXT);
      `);
      db.prepare("INSERT INTO app_settings (id, active_uuid) VALUES ('default', ?)").run("current-account");
      db.prepare("INSERT INTO cloud_accounts (user_id, nickname, phone, email) VALUES (?, ?, ?, ?)")
        .run("current-account", "孙起", "15996303138", null);
      db.close();
    }

    const linksDir = path.join(root, "projects", "online-project-2");
    fs.mkdirSync(linksDir, { recursive: true });
    fs.writeFileSync(path.join(linksDir, "links.json"), JSON.stringify({
      projectId: "online-project-2",
      accountId: "current-account",
      localProjectId: project.id,
    }), "utf8");

    const blocked = await channel.dispatchHttp(localConnection, { path: deleteRoute, method: "DELETE", headers });
    expect(blocked?.status).toBe(409);
    expect(responseJson(blocked!)).toMatchObject({
      code: "project_shared_stale",
      data: {
        accounts: [{ accountId: "current-account", nickname: "孙起", identifier: "159****3138" }]
      }
    });
    // Still refused: the record is only cleared once the cloud list is read again.
    expect(projectStore.listActive().map((item) => item.id)).toContain(project.id);
  });

  it("enforces bootstrap secrets even for localhost connections", () => {
    const channel = makeChannel({ config: { host: "0.0.0.0", tokenIssueSecret: "s3cret" } });
    const response = (channel as any).handleBootstrap(localConnection, noHeaders);
    expect(response.status).toBe(401);
  });
});
