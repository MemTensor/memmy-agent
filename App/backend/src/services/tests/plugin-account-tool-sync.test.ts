import { PluginManifestSchema } from "@memmy/local-api-contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultAgentAdapterRegistry } from "../../adapters/outbound/agent-adapter/index.js";
import type { MemmyAgentAdminClient } from "../../adapters/outbound/memmy-agent-admin-client/index.js";
import { createInMemoryPluginRegistry } from "../../adapters/outbound/plugin-registry/index.js";
import { createAppStateStore, type AppStateStore } from "../../infrastructure/app-state-store/index.js";
import { createMemmyConfigWriter } from "../../infrastructure/memmy-config/index.js";
import { createPermissionManager } from "../../permission/index.js";
import { createMockCloudClient } from "../../tests/support/mock-cloud-client.js";
import { createMockMemoryClient } from "../../tests/support/mock-memory-client.js";
import { createBackendServices, type BackendServices } from "../index.js";

let root: string;
let store: AppStateStore | undefined;
let services: BackendServices | undefined;
afterEach(async () => {
  await services?.plugins.shutdown();
  store?.close();
  services = undefined;
  store = undefined;
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

function setup() {
  root = mkdtempSync(join(tmpdir(), "memmy-plugin-account-tools-"));
  vi.stubEnv("MEMMY_AGENT_WORKSPACE", join(root, "workspace"));
  vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
  store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  const reloadMcpConfig = vi.fn(async () => ({ ok: true, message: "reloaded", requires_restart: false }));
  const install = vi.fn(async () => ({ artifactHash: null, rootPath: null }));
  const waitForPublication = (count: number) => vi.waitFor(() => {
    expect(reloadMcpConfig.mock.settledResults).toHaveLength(count);
    expect(reloadMcpConfig.mock.settledResults[count - 1]?.type).not.toBe("incomplete");
  });
  const manifest = PluginManifestSchema.parse({
    apiVersion: "memmy/v1", id: "literature-review", name: "Review", version: "0.5.26",
    runtime: { adapter: "http", config: { baseUrl: "https://plugin.example" } },
    rules: { distribution: "public", installation: "automatic", requiresLogin: true },
    capabilities: [{ id: "review_create_task", name: "Create task", description: "Create a review",
      inputSchema: { type: "object" }, outputSchema: { type: "object" }, execution: "request" }],
    permissions: []
  });
  services = createBackendServices({
    appStateStore: store,
    agentAdapterRegistry: createDefaultAgentAdapterRegistry(),
    permissionManager: createPermissionManager({ appStateStore: store }),
    cloudClient: createMockCloudClient(), memoryClient: createMockMemoryClient(), accountChannel: "phone",
    memmyConfigWriter: createMemmyConfigWriter({ configPath: join(root, "config.yaml"), accountChannel: "phone" }),
    memmyConfigPath: join(root, "config.yaml"),
    memmyAgentAdminClient: { reloadMcpConfig } as unknown as MemmyAgentAdminClient,
    pluginRegistry: createInMemoryPluginRegistry([{ manifest }]),
    pluginArtifactManager: {
      install,
      readTextFile: async () => "", remove: async () => undefined
    },
    pluginRuntimeHost: {
      supports: () => true, activate: async () => undefined, deactivate: async () => undefined,
      async *invoke() { yield { type: "result", output: {} }; },
      cancel: async () => undefined, respond: async () => undefined
    }
  });
  const login = () => services!.account.verifyCode({
    channel: "phone", phoneNumber: "13800138000", verificationCode: "123456", loginSource: "Memmy"
  });
  return { install, reloadMcpConfig, login, waitForPublication };
}

describe("account plugin tool synchronization", () => {
  it("returns the authenticated phone session during auto-install and publishes tools when installation finishes", async () => {
    const { install, reloadMcpConfig, login, waitForPublication } = setup();
    const finishInstall = Promise.withResolvers<{ artifactHash: null; rootPath: null }>();
    install.mockReturnValueOnce(finishInstall.promise);
    const loginCompleted = vi.fn();
    const pendingLogin = login();
    void pendingLogin.then(loginCompleted, () => undefined);
    try {
      await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(loginCompleted).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({ authenticated: true }),
      })));
      expect(reloadMcpConfig).not.toHaveBeenCalled();
    } finally {
      finishInstall.resolve({ artifactHash: null, rootPath: null });
      await pendingLogin;
      await waitForPublication(1);
    }
    expect(services!.plugins.get("literature-review").state).toBe("active");
    expect(reloadMcpConfig).toHaveBeenCalledTimes(1);
    await services!.account.getSession();
    expect(reloadMcpConfig).toHaveBeenCalledTimes(1);
    await services!.account.logout();
    expect(services!.plugins.get("literature-review").state).toBe("disabled");
    expect(reloadMcpConfig).toHaveBeenCalledTimes(2);
    await login();
    await waitForPublication(3);
    expect(services!.plugins.get("literature-review").state).toBe("active");
    expect(reloadMcpConfig).toHaveBeenCalledTimes(3);
  });

  it("retries a failed tool publication on the next account refresh", async () => {
    const { reloadMcpConfig, login, waitForPublication } = setup();
    reloadMcpConfig.mockResolvedValueOnce({ ok: false, message: "agent busy", requires_restart: false });
    await login();
    await waitForPublication(1);
    expect(services!.plugins.get("literature-review").state).toBe("active");
    await services!.account.getSession();
    expect(reloadMcpConfig).toHaveBeenCalledTimes(2);
    await services!.account.getSession();
    expect(reloadMcpConfig).toHaveBeenCalledTimes(2);
  });

  it("preserves login and retries when the agent reload transport throws", async () => {
    const { reloadMcpConfig, login, waitForPublication } = setup();
    reloadMcpConfig.mockRejectedValueOnce(new Error("agent unavailable"));
    await login();
    await waitForPublication(1);
    expect(services!.plugins.get("literature-review").state).toBe("active");
    await services!.account.getSession();
    expect(reloadMcpConfig).toHaveBeenCalledTimes(2);
    await services!.account.getSession();
    expect(reloadMcpConfig).toHaveBeenCalledTimes(2);
  });

});
