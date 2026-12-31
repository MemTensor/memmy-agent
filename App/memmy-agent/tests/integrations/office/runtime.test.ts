import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  officeRuntime,
  officeInstructions,
  refreshOfficeInstructions,
  disposeOfficeRuntime,
} from "../../../src/integrations/office/runtime.js";
import { ContextBuilder } from "../../../src/core/agent-runtime/context.js";
import { createChannelAdmin } from "../../../src/entrypoints/frontend-bridge/channels-api.js";
import type { ChannelManager } from "../../../src/integrations/channels/manager.js";
import { ChannelsConfig } from "../../../src/config/schema.js";

const mock = vi.hoisted(() => ({
  accountId: "first-account",
  channels: {} as Record<string, unknown>,
  instances: [] as any[],
  binding: vi.fn(async () => ({ instructions: "" })),
}));
vi.mock("../../../src/config/loader.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/config/loader.js")>();
  return {
    ...original,
    loadConfig: () => ({ app: { userId: mock.accountId }, channels: new ChannelsConfig(mock.channels) }),
  };
});
vi.mock("../../../src/integrations/office/service.js", () => ({
  OfficeIntegrations: class {
    dispose = vi.fn(async () => undefined);
    getEngineBinding = mock.binding;
    getState = vi.fn(async () => ({ provider: "wecom", status: "ready", cliName: "wecom-cli" }));
    start = vi.fn(async () => ({ provider: "wecom", status: "installing", cliName: "wecom-cli" }));
    cancel = vi.fn(async () => ({ provider: "wecom", status: "needsAuthorization", cliName: "wecom-cli" }));
    disable = vi.fn(async () => ({ provider: "wecom", status: "disabled", cliName: "wecom-cli" }));
    constructor(readonly options: any) {
      mock.instances.push(this);
    }
  },
}));
const roots: string[] = [];
afterEach(async () => {
  await disposeOfficeRuntime();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  mock.instances = [];
  mock.accountId = "first-account";
  mock.channels = {};
  mock.binding.mockReset();
  mock.binding.mockResolvedValue({ instructions: "" });
  vi.unstubAllEnvs();
});
async function root() {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), "ding-office-binding-"));
  roots.push(value);
  vi.stubEnv("MEMMY_AGENT_DATA_DIR", value);
  return value;
}
it("routes WeCom admin actions to office setup and refreshes agent instructions", async () => {
  await root();
  const service = officeRuntime();
  const admin = createChannelAdmin({} as ChannelManager);
  await expect(admin.wecomOffice("start", { executable: "/untrusted" })).rejects.toThrow();
  expect(service.start).not.toHaveBeenCalled();
  await expect(admin.wecomOffice("start")).resolves.toMatchObject({ status: "installing" });
  expect(service.start).toHaveBeenCalledExactlyOnceWith("wecom", {});
  await expect(admin.wecomOffice("state")).resolves.toMatchObject({ status: "ready" });
  expect(service.getState).toHaveBeenCalledExactlyOnceWith("wecom");
  await expect(admin.wecomOffice("cancel")).resolves.toMatchObject({ status: "needsAuthorization" });
  expect(service.cancel).toHaveBeenCalledExactlyOnceWith("wecom");
  await expect(admin.wecomOffice("disable")).resolves.toMatchObject({ status: "disabled" });
  expect(service.disable).toHaveBeenCalledExactlyOnceWith("wecom");
  expect(mock.binding).toHaveBeenCalledTimes(4);
});

it("reads the current WeCom bot credentials only within the owning employee runtime", async () => {
  await root();
  mock.channels.wecom = { enabled: true, botId: "bot-a", secret: "private-secret" };
  officeRuntime();
  const { getChannelConfig } = mock.instances[0].options;
  expect(getChannelConfig("wecom")).toEqual(mock.channels.wecom);
  mock.channels.wecom = { enabled: true, botId: "bot-b", secret: "rotated-secret" };
  expect(getChannelConfig("wecom")).toEqual(mock.channels.wecom);
  mock.channels.feishu = { enabled: true, appId: "app", appSecret: "secret" };
  expect(getChannelConfig("feishu")).toEqual(mock.channels.feishu);
  mock.accountId = "second-account";
  expect(getChannelConfig("wecom")).toBeNull();
  expect(getChannelConfig("feishu")).toBeNull();
});

it("passes current bot credentials to Office when the saved modelExtra is stale", async () => {
  await root();
  mock.channels = {
    modelExtra: {},
    wecom: { enabled: true, botId: "connected-bot", secret: "connected-secret" },
  };
  officeRuntime();
  expect(mock.instances[0].options.getChannelConfig("wecom")).toEqual(mock.channels.wecom);
});

it("exposes verified office CLI instructions to the agent, and removes them after disabling", async () => {
  const workspace = await root();
  officeRuntime();
  mock.binding.mockResolvedValue({
    instructions: "Use '/private/account/dws' --profile corp:user. Skills: /private/account/skills",
  });
  await refreshOfficeInstructions();
  const context = new ContextBuilder({ workspace });
  expect(
    context.buildSystemPromptSections().find((section) => section.id === "office-integrations")
      ?.content,
  ).toContain("--profile corp:user");
  mock.binding.mockResolvedValue({ instructions: "" });
  await refreshOfficeInstructions();
  expect(
    context.buildSystemPromptSections().some((section) => section.id === "office-integrations"),
  ).toBe(false);
});
it("does not expose the previous data directory's office account after an account switch", async () => {
  await root();
  const previous = officeRuntime();
  mock.binding.mockResolvedValue({ instructions: "previous-account" });
  await refreshOfficeInstructions();
  await root();
  expect(officeInstructions()).toBe("");
  mock.binding.mockResolvedValue({ instructions: "new-account" });
  await refreshOfficeInstructions();
  expect(previous.dispose).toHaveBeenCalledOnce();
  expect(officeInstructions()).toBe("new-account");
});
it("does not let a late binding refresh restore disabled capabilities", async () => {
  await root();
  officeRuntime();
  let finish!: (binding: { instructions: string }) => void;
  mock.binding.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const old = refreshOfficeInstructions();
  mock.binding.mockResolvedValue({ instructions: "" });
  await refreshOfficeInstructions();
  finish({ instructions: "stale-account" });
  await old;
  expect(officeInstructions()).toBe("");
});

it("isolates office credentials when users switch within the same runtime directory", async () => {
  await root();
  const previous = officeRuntime();
  const firstDirectory = mock.instances[0].options.getStateDirectory();
  mock.binding.mockResolvedValue({ instructions: "first-account-authorization" });
  await refreshOfficeInstructions();
  mock.accountId = "second-account";
  expect(officeInstructions()).toBe("");
  officeRuntime();
  const secondDirectory = mock.instances[1].options.getStateDirectory();
  expect(firstDirectory).not.toBe(secondDirectory);
  expect(firstDirectory).not.toContain("first-account");
  expect(previous.dispose).toHaveBeenCalledOnce();
  expect(officeInstructions()).toBe("");
});
