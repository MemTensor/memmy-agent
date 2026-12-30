import { officeProviders } from "../../../src/integrations/office/providers/index.js";
import { parseOfficeAuthorization, parseOfficeJson } from "../../../src/integrations/office/cli-output.js";
import type { OfficeChannelConfig } from "../../../src/integrations/office/provider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OfficeIntegrations } from "../../../src/integrations/office/service.js";
import { compatibleOfficeVersion, ensureOfficeRuntime, officeProcessEnvironment, runOfficeProcess, type OfficeRun, type OfficeRunOptions } from "../../../src/integrations/office/cli-runtime.js";
import type { OfficeProvider } from "@memmy/local-api-contracts";

const temporary: string[] = [], services: OfficeIntegrations[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.dispose())); await Promise.all(temporary.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); vi.unstubAllEnvs(); });
const json = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });
const ok = { code: 0, stdout: "", stderr: "" };
async function directory() { const value = await mkdtemp(path.join(tmpdir(), "memmy-office-")); temporary.push(value); return value; }
async function fixture(provider: OfficeProvider, override?: OfficeRun) {
  const root = await directory();
  let channel: OfficeChannelConfig | null = provider === "feishu" ? { appId: "app-a", appSecret: "never-render-app-secret" } : provider === "dingtalk" ? { clientId: "ding-app", clientSecret: "never-render-ding-secret" } : { botId: "bot-a", botSecret: "never-render-bot-secret" };
  const calls: Array<{ args: string[]; options: OfficeRunOptions }> = [];
  const run: OfficeRun = async (executable, args, options) => {
    calls.push({ args, options });
    if (override) return override(executable, args, options);
    if (args[0] === "--version") return { ...ok, stdout: officeProviders[provider].cli.name + " " + officeProviders[provider].cli.version };
    if (args[0] === "config") { await writeFile(path.join(options.cwd, "config.json"), JSON.stringify({ fixture: true })); return ok; }
    if (provider === "feishu") {
      if (args[0] === "profile" && args[1] === "rename") return ok;
      if (args.includes("--no-wait")) return json({ device_code: "private-device-code", verification_url: "https://accounts.feishu.cn/oauth/device?user_code=public-code", expires_in: 600 });
      if (args.includes("--device-code")) return json({ event: "authorization_complete", user_open_id: "user-a" });
      if (args.includes("status")) return json({ appId: "app-a", identity: "user", identities: { user: { available: true, verified: true, openId: "user-a", userName: "示例用户", scope: "im:message.send_as_user im:message calendar:calendar.event:create docx:document:create" } } });
    } else if (provider === "dingtalk") {
      if (args.includes("login")) { options.onOutput?.("stderr", "https://login.dingtalk.com/oauth/device?user_code=public-code\n"); return json({ success: true, corp_id: "corp-a", user_id: "user-a" }); }
      if (args.includes("status")) return json({ authenticated: true, token_valid: true, corp_id: "corp-a", user_id: "user-a", corp_name: "示例组织", user_name: "示例用户" });
    } else {
      if (args.includes("init")) return ok;
      if (args.includes("show")) return { ...ok, stdout: "Status: authorized\nBot ID: bot-a\n" };
      if (args[0] === "identity") return json({ bot_name: "Memmy", corp_name: "示例企业" });
    }
    throw new Error("Unexpected fixture command: " + args.join(" "));
  };
  const runtime = { executable: path.join(root, "official-cli"), version: officeProviders[provider].cli.version, skillsDirectory: path.join(root, "official-skills") };
  const ensureRuntime = vi.fn(async () => { await mkdir(runtime.skillsDirectory, { recursive: true }); return runtime; });
  const make = () => { const service = new OfficeIntegrations({ getStateDirectory: () => root, getChannelConfig: value => value === provider ? channel : null, ensureRuntime, run }); services.push(service); return service; };
  return { root, make, run, calls, ensureRuntime, setChannel(value: OfficeChannelConfig | null) { channel = value; } };
}

describe("employee-scoped Office CLI lifecycle", () => {
  it.each([
    { provider: "wecom", fingerprint: "a6d67f93722ea8217ea61858", cliName: "wecom-cli", version: "1.3.4", accountId: "bot-a", profile: undefined },
    { provider: "dingtalk", fingerprint: "4854b45b602674df599410f2", cliName: "dws", version: "1.0.67", accountId: "corp-a:user-a", profile: "corp-a:user-a" },
    { provider: "feishu", fingerprint: "8d6c6e7c2464bd398259f563", cliName: "lark-cli", version: "1.0.99", accountId: "user-a", profile: "previous-profile" },
  ] as const)("reuses a saved $provider installation and identity after upgrading", async ({ provider, fingerprint, cliName, version, accountId, profile }) => {
    const f = await fixture(provider);
    // These are the persisted account keys for this fixture before provider extraction.
    const account = path.join(f.root, "office-integrations", "accounts", provider, fingerprint);
    await mkdir(account, { recursive: true });
    await writeFile(path.join(account, "integration.json"), JSON.stringify({
      state: { provider, status: "disabled", cliName, version },
      runtime: { executable: path.join(f.root, cliName), version, skillsDirectory: path.join(f.root, "official-skills") },
      authorized: true, accountId, profile,
    }));
    const executable = path.join(account, "bin", cliName + (process.platform === "win32" ? ".cmd" : ""));
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, "stale wrapper");
    const service = f.make();
    expect((await service.getState(provider)).status).toBe("disabled");
    expect((await service.getEngineBinding()).commands).toEqual([]);
    await service.start(provider);
    await expect.poll(async () => (await service.getState(provider)).status).toBe("ready");
    const binding = await service.getEngineBinding();
    expect(binding.commands.map(command => command.provider)).toEqual([provider]);
    const wrapper = await readFile(executable, "utf8");
    expect(wrapper).not.toContain("stale wrapper");
    if (provider === "feishu") {
      expect(f.calls.filter(call => call.args[0] === "profile").map(call => call.args))
        .toEqual([["profile", "rename", "app-a", "memmy"]]);
      expect(binding.environment.LARKSUITE_CLI_PROFILE).toBe("memmy");
      await expect.poll(async () => JSON.parse(await readFile(path.join(account, "integration.json"), "utf8")).profile)
        .toBe("memmy");
    }
    if (provider === "dingtalk") {
      expect(binding.environment.DWS_AGENT_PRODUCT).toBe("Memmy");
      expect(wrapper).toMatch(/DWS_AGENT_PRODUCT=['"]?Memmy\b/);
    }
    expect(f.ensureRuntime).not.toHaveBeenCalled();
    expect(f.calls.some(({ args }) => args.includes("init") || args.includes("login"))).toBe(false);
  });

  it("withholds a saved Feishu binding when its profile cannot be renamed", async () => {
    const f = await fixture("feishu", async (_executable, args) => {
      if (args[0] === "--version") return { ...ok, stdout: "lark-cli 1.0.99" };
      if (args[0] === "profile") return { ...ok, code: 1, stderr: "profile name already exists" };
      throw new Error("Unexpected command: " + args.join(" "));
    });
    const account = path.join(f.root, "office-integrations", "accounts", "feishu", "8d6c6e7c2464bd398259f563");
    await mkdir(account, { recursive: true });
    await writeFile(path.join(account, "integration.json"), JSON.stringify({
      state: { provider: "feishu", status: "ready", cliName: "lark-cli" },
      runtime: { executable: path.join(f.root, "lark-cli"), version: "1.0.99", skillsDirectory: f.root },
      authorized: true, accountId: "user-a", profile: "previous-profile",
    }));
    const service = f.make();
    await expect.poll(async () => (await service.getState("feishu")).status).toBe("error");
    expect((await service.getState("feishu")).lastError).toContain("profile name already exists");
    expect((await service.getEngineBinding()).commands).toEqual([]);
    expect(JSON.parse(await readFile(path.join(account, "integration.json"), "utf8")).profile).toBe("previous-profile");
  });

  it("keeps a previously connected DingTalk identity when a recommended permission adjustment is cancelled", async () => {
    const f = await fixture("dingtalk"); let logins = 0;
    const service = new OfficeIntegrations({ getStateDirectory: () => f.root, getChannelConfig: () => ({ clientId: "ding-app", clientSecret: "secret" }), ensureRuntime: f.ensureRuntime,
      run: async (executable, args, options) => {
        if (args.includes("login") && ++logins > 1) {
          options.onOutput?.("stderr", "https://mcp.dingtalk.com/fe/old#/personalAuthorization?flowId=public-flow&userCode=EFGH5678\n");
          return new Promise((_resolve, reject) => options.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
        }
        return f.run(executable, args, options);
      } }); services.push(service);
    await service.start("dingtalk"); await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("ready");
    const before = await service.getState("dingtalk");
    await service.start("dingtalk", { reauthorize: true });
    await expect.poll(async () => (await service.getState("dingtalk")).authorizationStage).toBe("permissions");
    expect(await service.cancel("dingtalk")).toMatchObject({ status: "ready", accountLabel: before.accountLabel, recommendedAuthorizationCompletedAt: before.recommendedAuthorizationCompletedAt });
    expect((await service.getState("dingtalk")).authorizationUrl).toBeUndefined();
    expect((await service.getEngineBinding()).commands).toHaveLength(1);
  });
  it("shows separate native DingTalk permission consent and pins the completed login", async () => {
    const f = await fixture("dingtalk");
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    const calls: string[][] = [];
    const service = new OfficeIntegrations({ getStateDirectory: () => f.root, getChannelConfig: () => ({ clientId: "ding-app", clientSecret: "secret" }), ensureRuntime: f.ensureRuntime,
      run: async (executable, args, options) => {
        calls.push(args);
        if (args.includes("login")) {
          expect(args).toContain("--recommend"); expect(args).toContain("table"); expect(args).not.toContain("--yes");
          options.onOutput?.("stderr", 'https://login.dingtalk.com/oauth/device?user_code=ABCD1234\n授权码将在 900 秒后过期。\n');
          options.onOutput?.("stderr", 'https://mcp.dingtalk.com/fe/old?hash=public#/personalAuthorization?flowId=public-flow&userCode=EFGH5678\n');
          await waiting;
          return { ...ok, stdout: "登录成功！\n企业 ID: corp-a\n用户: 示例用户\n" };
        }
        return f.run(executable, args, options);
      } }); services.push(service);
    await service.start("dingtalk");
    await expect.poll(async () => (await service.getState("dingtalk")).authorizationStage).toBe("permissions");
    const pending = await service.getState("dingtalk");
    expect(pending.authorizationUrl).toContain("personalAuthorization"); expect(pending.authorizationUserCode).toBe("EFGH5678");
    expect(pending.expiresAt).toBeUndefined();
    finish();
    await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("ready");
    const state = await service.getState("dingtalk");
    expect(state.recommendedAuthorizationCompletedAt).toBeTruthy();
    expect(state.capabilities?.every(c => c.status === "unknown")).toBe(true);
    const login = calls.findIndex(args => args.includes("login"));
    expect(calls.slice(0, login).some(args => args[0] === "auth" && args[1] === "status" && !args.includes("--profile"))).toBe(false);
    expect(calls.at(-1)).toEqual(["auth", "status", "--profile", "corp-a:user-a", "--format", "json"]);
    expect(await readFile((await service.getEngineBinding()).commands[0]!.executable, "utf8")).toContain("corp-a:user-a");
  });
  it("performs Feishu split authorization and online identity/scope verification before readiness", async () => {
    const f = await fixture("feishu"), service = f.make();
    expect((await service.start("feishu")).status).toBe("installing");
    await expect.poll(async () => (await service.getState("feishu")).status).toBe("ready");
    const state = await service.getState("feishu");
    expect(state).toMatchObject({ identity: "user", accountLabel: "示例用户", capabilities: [{ id: "messages", status: "available" }, { id: "calendar", status: "available" }, { id: "documents", status: "available" }] });
    expect(f.calls.find(call => call.args[0] === "config")?.options.stdin).toBe("never-render-app-secret\n");
    expect(f.calls.find(call => call.args.includes("--no-wait"))?.args).toContain("im,calendar,docs,drive,contact");
    expect(f.calls.find(call => call.args.includes("--no-wait"))?.args).toContain("im:message.send_as_user im:message");
    expect(f.calls.some(call => call.args.includes("--recommend"))).toBe(false);
    expect(JSON.stringify(state)).not.toMatch(/never-render|private-device-code/);
    const binding = await service.getEngineBinding();
    expect(binding.instructions).toContain("--as user"); expect(binding.instructions).toContain(f.root);
    const wrapper = await readFile(binding.commands[0]!.executable, "utf8");
    expect(wrapper).toContain("LARKSUITE_CLI_CONFIG_DIR"); expect(wrapper).toContain("LARKSUITE_CLI_USER_ACCESS_TOKEN");
    expect(wrapper).not.toContain("never-render-app-secret");
    expect(binding.skillsDirectories).toEqual([path.join(f.root, "official-skills")]);
  });
  it("retains Office state and binding when IM disconnects, changes app, and restarts", async () => {
    const f = await fixture("feishu"), first = f.make(); await first.start("feishu");
    await expect.poll(async () => (await first.getState("feishu")).status).toBe("ready");
    f.setChannel(null);
    expect((await first.getState("feishu")).status).toBe("ready");
    expect((await first.getEngineBinding()).commands).toHaveLength(1);
    await first.dispose(); const restored = f.make();
    await restored.getState("feishu");
    await expect.poll(async () => (await restored.getState("feishu")).status).toBe("ready");
    expect((await restored.getEngineBinding()).commands).toHaveLength(1);
    f.setChannel({ appId: "different-message-app", appSecret: "different-secret" });
    expect((await restored.getState("feishu")).status).toBe("ready");
    expect((await restored.getEngineBinding()).commands).toHaveLength(1);
    const pointer = await readFile(path.join(f.root, "office-integrations", "bindings", "feishu.json"), "utf8");
    expect(pointer).toContain("app-a"); expect(pointer).not.toMatch(/never-render|different-secret/);
  });
  it("binds DingTalk to its exact authorized profile without reusing a default login, and preserves unknown business grants", async () => {
    const f = await fixture("dingtalk"), service = f.make(); await service.start("dingtalk");
    await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("ready");
    const login = f.calls.findIndex(call => call.args.includes("login")), check = f.calls.findIndex(call => call.args.includes("status"));
    expect(login).toBeLessThan(check); expect(f.calls[check]!.args).toEqual(["auth", "status", "--profile", "corp-a:user-a", "--format", "json"]);
    expect(f.calls[check]!.options.env.DWS_KEYCHAIN_DIR).toContain(f.root);
    expect(f.calls[login]!.options.env.DWS_AGENT_PRODUCT).toBe("Memmy");
    expect(f.calls[check]!.options.env.DWS_AGENT_PRODUCT).toBe("Memmy");
    expect(f.calls[check]!.options.env.DWS_KEYCHAIN_TEST_NAMESPACE).toBeUndefined();
    expect((await service.getState("dingtalk")).capabilities?.every(capability => capability.status === "unknown")).toBe(true);
    const binding = await service.getEngineBinding();
    expect(await readFile(binding.commands[0]!.executable, "utf8")).toContain("corp-a:user-a");
    expect(binding.instructions).not.toContain("never-render");
  });
  it("reuses the same WeCom bot through the official adapter and checks the plaintext CLI identity", async () => {
    const f = await fixture("wecom"), service = f.make(); await service.start("wecom");
    await expect.poll(async () => (await service.getState("wecom")).status).toBe("ready");
    expect(f.calls.find(call => call.args.includes("init"))?.args).toEqual(["auth", "init", "--bot-id", "bot-a", "--secret", "never-render-bot-secret"]);
    expect((await service.getState("wecom")).identity).toBe("bot");
    expect((await service.getState("wecom")).capabilities?.every(capability => capability.status === "unknown")).toBe(true);
    expect(f.calls.some(call => call.args[0] === "identity")).toBe(true);
    expect(JSON.stringify(await service.getState("wecom"))).not.toContain("never-render");
    const binding = await service.getEngineBinding();
    expect(binding.commands).toHaveLength(1);
    expect(binding.commands[0]!.provider).toBe("wecom");
    const wrapper = await readFile(binding.commands[0]!.executable, "utf8");
    expect(wrapper).toContain("WECOM_CLI_CONFIG_DIR");
    expect(binding.instructions).toContain(binding.skillsDirectories[0]);
    expect(binding.instructions).toContain("消息以机器人身份发送");
    expect(binding.instructions + wrapper).not.toContain("never-render");
    await service.disable("wecom");
    expect((await service.getEngineBinding()).commands).toHaveLength(0);
    await service.start("wecom");
    await expect.poll(async () => (await service.getState("wecom")).status).toBe("ready");
    expect(f.calls.filter(call => call.args.includes("init"))).toHaveLength(1);
    await service.dispose();
    const restored = f.make();
    await expect.poll(async () => (await restored.getState("wecom")).status).toBe("ready");
    expect((await restored.getEngineBinding()).commands).toHaveLength(1);
    expect(f.calls.filter(call => call.args.includes("init"))).toHaveLength(1);
    f.setChannel({ botId: "different-bot", secret: "different-secret" });
    await restored.start("wecom");
    await expect.poll(async () => (await restored.getState("wecom")).status).toBe("error");
    expect((await restored.getEngineBinding()).commands).toHaveLength(0);
  });
  it("waits for a cancelled CLI process, ignores its late completion, and retains recoverable authorization state", async () => {
    let entered!: () => void; const waiting = new Promise<void>(resolve => entered = resolve);
    let stopped = false;
    const f = await fixture("dingtalk", async (_executable, args, options) => {
      if (args[0] === "--version") return { ...ok, stdout: "dws 1.0.67" };
      if (args.includes("login")) {
        options.onOutput?.("stderr", "https://login.dingtalk.com/oauth/device?user_code=public-code\n"); entered();
        return new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => setTimeout(() => { stopped = true; reject(new Error("cancelled")); }, 20), { once: true }));
      }
      throw new Error("Cancelled task must not verify identity");
    });
    const service = f.make(); await service.start("dingtalk"); await waiting;
    await expect.poll(async () => Boolean((await service.getState("dingtalk")).qrCodeDataUrl)).toBe(true);
    expect((await service.cancel("dingtalk")).status).toBe("needsAuthorization"); expect(stopped).toBe(true);
    expect((await service.getState("dingtalk")).authorizationUrl).toBeUndefined();
    expect((await service.getEngineBinding()).commands).toHaveLength(0);
    expect((await service.disable("dingtalk")).status).toBe("disabled");
  });
  it("stops an old employee's task before returning from dispose", async () => {
    let entered!: () => void; const waiting = new Promise<void>(resolve => entered = resolve);
    let stopped = false;
    const f = await fixture("dingtalk", async (_executable, args, options) => {
      if (args.includes("login")) { entered(); return new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => { stopped = true; reject(new Error("cancelled")); }, { once: true })); }
      return { ...ok, stdout: "dws 1.0.67" };
    });
    const service = f.make(); await service.start("dingtalk"); await waiting; await service.dispose();
    expect(stopped).toBe(true); expect((await service.getEngineBinding()).instructions).toBe("");
  });
  it("disables only the Office binding and restores the existing authorization without another login", async () => {
    const f = await fixture("dingtalk"), service = f.make(); await service.start("dingtalk");
    await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("ready");
    expect((await service.disable("dingtalk")).status).toBe("disabled");
    expect((await service.getEngineBinding()).commands).toHaveLength(0);
    await service.start("dingtalk");
    await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("ready");
    expect(f.calls.filter(call => call.args.includes("login"))).toHaveLength(1);
    expect((await service.getEngineBinding()).commands).toHaveLength(1);
  });
  it.each(["disable", "change account"] as const)("drops a stale Agent binding after %s during lookup", async action => {
    const f = await fixture("dingtalk");
    let clientId = "ding-app";
    let reachedLastProvider!: () => void;
    let resumeLookup!: () => void;
    const reached = new Promise<void>(resolve => { reachedLastProvider = resolve; });
    const paused = new Promise<void>(resolve => { resumeLookup = resolve; });
    const service = new OfficeIntegrations({
      getStateDirectory: () => f.root,
      getChannelConfig: async provider => {
        if (provider === "wecom") {
          reachedLastProvider();
          await paused;
        }
        return provider === "dingtalk" ? { clientId, clientSecret: "test-secret" } : null;
      },
      run: f.run,
      ensureRuntime: f.ensureRuntime,
    });
    services.push(service);
    await service.start("dingtalk");
    await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("ready");

    const binding = service.getEngineBinding();
    await reached;
    try {
      if (action === "disable") {
        await service.disable("dingtalk");
      } else {
        clientId = "different-ding-app";
        await service.start("dingtalk");
      }
    } finally {
      resumeLookup();
    }
    expect((await binding).commands).toEqual([]);
  });
  it("keeps missing Feishu write scopes partial and requests incremental authorization on explicit retry", async () => {
    const f = await fixture("feishu");
    const service = new OfficeIntegrations({ getStateDirectory: () => f.root, getChannelConfig: () => ({ appId: "app-a", appSecret: "never-render-app-secret" }), ensureRuntime: f.ensureRuntime, run: async (executable, args, options) => {
      if (args.includes("status")) return json({ appId: "app-a", identities: { user: { available: true, verified: true, openId: "user-a", scope: "im:message.send_as_user im:message calendar:calendar:read" } } });
      return f.run(executable, args, options);
    } }); services.push(service);
    await service.start("feishu");
    await expect.poll(async () => (await service.getState("feishu")).status).toBe("partial");
    expect((await service.getState("feishu")).capabilities).toMatchObject([{ status: "available" }, { status: "needsAuthorization" }, { status: "needsAuthorization" }]);
    await service.start("feishu", { reauthorize: true });
    await expect.poll(() => f.calls.filter(call => call.args.includes("--no-wait")).length).toBe(2);
    await expect.poll(async () => (await service.getState("feishu")).status).toBe("partial");
  });
  it.each([
    { stderr: "Connection timed out", stdout: "", expected: "Connection timed out" },
    { stderr: "", stdout: "Request failed: connection reset", expected: "Request failed: connection reset" },
    { stderr: "Server unavailable", stdout: "Starting request", expected: "Server unavailable" },
    { stderr: "Administrator must enable the CLI", stdout: "", expected: "Administrator must enable the CLI" },
    { stderr: "", stdout: "", expected: "CLI command failed (1)" },
    { stderr: "", stdout: JSON.stringify({ access_token: "private-token" }), expected: "CLI command failed (1)" },
    { stderr: "Unstructured diagnostic", stdout: JSON.stringify({ error: { message: "Structured failure" } }), expected: "Structured failure" },
  ])("preserves CLI error details without changing enterprise status: $expected", async ({ stderr, stdout, expected }) => {
    const f = await fixture("wecom", async () => ({ code: 1, stdout, stderr }));
    const service = f.make(); await service.start("wecom");
    await expect.poll(async () => (await service.getState("wecom")).status).toBe("error");
    expect((await service.getState("wecom")).lastError).toBe(expected);
  });
  it("sanitizes and bounds plain CLI diagnostics before returning or persisting them", async () => {
    const f = await fixture("wecom", async () => ({ code: 1, stdout: "", stderr: "\u001b[31mRequest failed never-render-bot-secret access_token=private-token\u001b[0m " + "x".repeat(800) }));
    const service = f.make(); await service.start("wecom");
    await expect.poll(async () => (await service.getState("wecom")).status).toBe("error");
    const state = await service.getState("wecom");
    expect(state.lastError).toContain("Request failed *** access_token=***");
    expect(state.lastError).toHaveLength(600);
    expect(state.lastError).not.toMatch(/never-render|private-token|\u001b/);
    await service.dispose();
    const accounts = path.join(f.root, "office-integrations", "accounts", "wecom");
    const [account] = await readdir(accounts);
    const saved = JSON.parse(await readFile(path.join(accounts, account!, "integration.json"), "utf8"));
    expect(saved.state.lastError).toBe(state.lastError);
  });
  it("maps administrator denial without leaking a channel secret or claiming readiness", async () => {
    const f = await fixture("wecom", async () => ({ code: 1, stdout: JSON.stringify({ error: { message: "企业管理员未开通 never-render-bot-secret" } }), stderr: "" }));
    const service = f.make(); await service.start("wecom");
    await expect.poll(async () => (await service.getState("wecom")).status).toBe("adminRequired");
    expect((await service.getState("wecom")).lastError).not.toContain("never-render-bot-secret");
    expect((await service.getEngineBinding()).commands).toHaveLength(0);
  });
  it("refreshes exact Feishu grants after same-profile CLI authorization, without another QR or duplicate checks", async () => {
    const f = await fixture("feishu"); let grants = "im:message calendar:calendar.event:create docx:document:create", checks = 0;
    const service = new OfficeIntegrations({ getStateDirectory: () => f.root, getChannelConfig: () => ({ appId: "app-a", appSecret: "never-render-app-secret" }), ensureRuntime: f.ensureRuntime, run: async (executable, args, options) => {
      if (args.includes("status")) { checks++; return json({ appId: "app-a", identities: { user: { available: true, verified: true, openId: "user-a", userName: "示例用户", scope: grants } } }); }
      return f.run(executable, args, options);
    } }); services.push(service);
    await service.start("feishu"); await expect.poll(async () => (await service.getState("feishu")).status).toBe("partial");
    expect((await service.getState("feishu")).capabilities?.[0]?.status).toBe("needsAuthorization");
    const cwd = f.calls.find(call => call.args[0] === "config")!.options.cwd;
    grants += " im:message.send_as_user"; await writeFile(path.join(cwd, "config.json"), JSON.stringify({ fixture: true, externalAuthorization: true }));
    await Promise.all(Array.from({ length: 6 }, () => service.getState("feishu")));
    await expect.poll(async () => (await service.getState("feishu")).status).toBe("ready");
    expect(checks).toBe(2); expect(f.calls.filter(call => call.args.includes("--no-wait"))).toHaveLength(1);
  });
  it("preserves working Feishu capabilities when an explicit authorization adjustment needs administrator approval", async () => {
    const f = await fixture("feishu"); let requests = 0;
    const service = new OfficeIntegrations({ getStateDirectory: () => f.root, getChannelConfig: () => ({ appId: "app-a", appSecret: "never-render-app-secret" }), ensureRuntime: f.ensureRuntime, run: async (executable, args, options) => {
      if (args.includes("status")) return json({ appId: "app-a", identities: { user: { available: true, verified: true, openId: "user-a", scope: "im:message calendar:calendar.event:create docx:document:create" } } });
      if (args.includes("--no-wait") && ++requests > 1) return { code: 4, stdout: "", stderr: JSON.stringify({ error: { message: "Administrator approval is required" } }) };
      return f.run(executable, args, options);
    } }); services.push(service);
    await service.start("feishu"); await expect.poll(async () => (await service.getState("feishu")).status).toBe("partial");
    await service.start("feishu", { reauthorize: true });
    await expect.poll(async () => (await service.getState("feishu")).lastError).toContain("Administrator");
    expect((await service.getState("feishu")).capabilities).toMatchObject([{ status: "adminRequired" }, { status: "available" }, { status: "available" }]);
    expect(f.calls.filter(call => call.args[0] === "config")).toHaveLength(1);
    expect((await service.getEngineBinding()).commands).toHaveLength(1);
  });
  it.each([false, true])("rechecks cancellation after the CLI wrote its profile before returning (account changed: %s)", async changedAccount => {
    const f = await fixture("feishu"); let loginCount = 0, actualAccount = "user-a";
    let written!: () => void; const profileWritten = new Promise<void>(resolve => written = resolve);
    const service = new OfficeIntegrations({ getStateDirectory: () => f.root, getChannelConfig: () => ({ appId: "app-a", appSecret: "never-render-app-secret" }), ensureRuntime: f.ensureRuntime, run: async (executable, args, options) => {
      if (args.includes("status")) return json({ appId: "app-a", identities: { user: { available: true, verified: true, openId: actualAccount, userName: actualAccount === "user-a" ? "原账号" : "另一账号", scope: "im:message.send_as_user im:message calendar:calendar.event:create docx:document:create" } } });
      if (args.includes("--device-code") && ++loginCount > 1) {
        actualAccount = changedAccount ? "user-b" : "user-a";
        await writeFile(path.join(options.cwd, "config.json"), JSON.stringify({ externalUser: actualAccount })); written();
        return new Promise((_resolve, reject) => options.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
      }
      return f.run(executable, args, options);
    } }); services.push(service);
    await service.start("feishu"); await expect.poll(async () => (await service.getState("feishu")).status).toBe("ready");
    await service.start("feishu"); await expect.poll(async () => (await service.getState("feishu")).status).toBe("ready"); expect(loginCount).toBe(1);
    await service.start("feishu", { reauthorize: true }); await profileWritten; await service.cancel("feishu");
    await expect.poll(async () => (await service.getState("feishu")).status).toBe(changedAccount ? "error" : "ready");
    if (changedAccount) { expect((await service.getState("feishu")).lastError).toContain("The authorized Feishu account has changed. Authorize again to confirm"); expect((await service.getEngineBinding()).commands).toHaveLength(0); }
    else { expect((await service.getState("feishu")).accountLabel).toBe("原账号"); expect((await service.getEngineBinding()).commands).toHaveLength(1); }
  });
  it("exposes the public DingTalk device code and expires the operation at the platform's returned deadline", async () => {
    let aborted = false;
    const f = await fixture("dingtalk", async (_executable, args, options) => {
      if (args.includes("login")) {
        options.onOutput?.("stderr", JSON.stringify({ verification_uri: "https://login.dingtalk.com/oauth/device", user_code: "ABCD1234", expires_in: 0.15, device_code: "never-expose-private-device" }));
        return new Promise((_resolve, reject) => options.signal!.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); }, { once: true }));
      }
      return { ...ok, stdout: "dws 1.0.67" };
    });
    const service = f.make(); await service.start("dingtalk");
    await expect.poll(async () => (await service.getState("dingtalk")).authorizationUserCode).toBe("ABCD1234");
    const pending = await service.getState("dingtalk"); expect(pending.expiresAt).toBeTruthy(); expect(JSON.stringify(pending)).not.toContain("never-expose-private-device");
    await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("needsAuthorization");
    expect(aborted).toBe(true); expect((await service.getState("dingtalk")).authorizationUserCode).toBeUndefined();
  });
  it("immediately returns checking when retrying an error with an installed runtime, then exposes the new device code", async () => {
    let loginCount = 0, releaseVersion!: () => void;
    const versionGate = new Promise<void>(resolve => releaseVersion = resolve);
    const f = await fixture("dingtalk", async (_executable, args, options) => {
      if (args[0] === "--version") { await versionGate; return { ...ok, stdout: "dws 1.0.67" }; }
      if (args.includes("login")) {
        if (++loginCount === 1) return { code: 1, stdout: "", stderr: JSON.stringify({ error: { message: "Previous authorization timed out" } }) };
        options.onOutput?.("stderr", JSON.stringify({ verification_uri: "https://login.dingtalk.com/oauth/device", user_code: "ABCD1234", expires_in: 600 }));
        return new Promise((_resolve, reject) => options.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
      }
      throw new Error("Unexpected retry command");
    });
    const service = f.make(); await service.start("dingtalk");
    await expect.poll(async () => (await service.getState("dingtalk")).status).toBe("error");
    const retry = await service.start("dingtalk");
    expect(retry.status).toBe("checking"); expect(retry.lastError).toBeUndefined();
    releaseVersion();
    await expect.poll(async () => (await service.getState("dingtalk")).authorizationUserCode).toBe("ABCD1234");
    await service.cancel("dingtalk");
  });
});

describe("CLI installation and process isolation", () => {
  it("uses a compatible already installed binary without downloading or mutating global Skills", async () => {
    const root = await directory(), adapter = officeProviders.feishu.cli;
    const managed = path.join(root, "runtimes", "feishu", adapter.version, `${process.platform}-${process.arch}`, "lark-cli");
    await mkdir(path.dirname(managed), { recursive: true }); await writeFile(managed, "fixture");
    const skillsDirectory = path.join(root, "skills", "feishu", adapter.version); await mkdir(skillsDirectory, { recursive: true }); await writeFile(path.join(skillsDirectory, ".installed"), "fixture");
    const fetchImpl = vi.fn(), run = vi.fn(async () => ({ ...ok, stdout: "lark-cli version 1.0.99" }));
    const result = await ensureOfficeRuntime({ root, provider: "feishu", fetchImpl: fetchImpl as any, run, signal: new AbortController().signal });
    expect(result).toEqual({ executable: managed, version: "1.0.99", skillsDirectory }); expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("rejects an official archive checksum mismatch before extracting or executing it", async () => {
    const root = await directory();
    const fetchImpl = vi.fn(async (url: any) => String(url).endsWith("checksums.txt") ? new Response("0".repeat(64) + "  dws-darwin-amd64.tar.gz\n") : new Response("corrupted"));
    const run = vi.fn<OfficeRun>(async () => ({ code: 1, stdout: "", stderr: "missing" }));
    await expect(ensureOfficeRuntime({ root, provider: "dingtalk", fetchImpl: fetchImpl as any, run, signal: new AbortController().signal, platform: "darwin", arch: "x64" })).rejects.toThrow("checksum mismatch");
    expect(run.mock.calls.some(call => call[0] === "tar")).toBe(false);
    expect((await readdir(root)).some(name => name.startsWith(".install-"))).toBe(false);
  });
  it("removes inherited Agent credentials and endpoints while preserving unrelated process environment", () => {
    vi.stubEnv("LARKSUITE_CLI_USER_ACCESS_TOKEN", "unrelated-user-token"); vi.stubEnv("WECOM_CLI_ACCESS_TOKEN", "other-bot-token"); vi.stubEnv("DWS_CONFIG_DIR", "/other-agent"); vi.stubEnv("DWS_KEYCHAIN_TEST_NAMESPACE", "test");
    const env = officeProcessEnvironment("feishu", "/employee/office");
    expect(env.LARKSUITE_CLI_USER_ACCESS_TOKEN).toBeUndefined(); expect(env.WECOM_CLI_ACCESS_TOKEN).toBeUndefined(); expect(env.DWS_CONFIG_DIR).toBeUndefined();
    expect(env.DWS_KEYCHAIN_TEST_NAMESPACE).toBeUndefined(); expect(env.LARKSUITE_CLI_CONFIG_DIR).toBe("/employee/office"); expect(env.PATH).toBe(process.env.PATH);
  });
  it("streams real child output and aborts a pending child without shell interpolation", async () => {
    const root = await directory(), controller = new AbortController(); let seen = "";
    const pending = runOfficeProcess(process.execPath, ["-e", "console.log('waiting'); setInterval(()=>{}, 1000)"], { cwd: root, env: process.env, signal: controller.signal, onOutput(_stream, chunk) { seen += chunk; controller.abort(); } });
    await expect(pending).rejects.toThrow("cancelled"); expect(seen).toContain("waiting");
  });
  it("cancels a real npm-style launcher and its native child rather than leaving inherited pipes open", async () => {
    const root = await directory(), controller = new AbortController(); let nativePid = 0;
    const launcher = "const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e',`setInterval(()=>{},1000)`],{stdio:['ignore','inherit','inherit']}); console.log(c.pid); setInterval(()=>{},1000);";
    const pending = runOfficeProcess(process.execPath, ["-e", launcher], { cwd: root, env: process.env, signal: controller.signal, onOutput(_stream, chunk) { nativePid = Number(chunk.trim()); if (nativePid) controller.abort(); } });
    await expect(pending).rejects.toThrow("cancelled"); expect(nativePid).toBeGreaterThan(0);
    if (process.platform !== "win32") await expect.poll(() => { try { process.kill(nativePid, 0); return false; } catch { return true; } }).toBe(true);
  });
  it.skipIf(process.platform === "win32")("keeps group escalation after the launcher closes while its native child ignores SIGTERM", async () => {
    const root = await directory(), controller = new AbortController(); let nativePid = 0;
    const native = "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)";
    const launcher = `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e',${JSON.stringify(native)}],{stdio:['ignore','pipe','ignore']}); c.stdout.once('data',()=>console.log(c.pid)); setInterval(()=>{},1000);`;
    try {
      await expect(runOfficeProcess(process.execPath, ["-e", launcher], { cwd: root, env: process.env, signal: controller.signal, onOutput(_stream, chunk) { nativePid = Number(chunk.trim()); if (nativePid) controller.abort(); } })).rejects.toThrow("cancelled");
      expect(nativePid).toBeGreaterThan(0);
      await expect.poll(() => { try { process.kill(nativePid, 0); return false; } catch { return true; } }).toBe(true);
    } finally { if (nativePid) try { process.kill(nativePid, "SIGKILL"); } catch { /* The cancellation should already have stopped this child. */ } }
  }, 8_000);
  it("parses both supported DingTalk presentation formats and prefers the complete URL", () => {
    const manual = "https://login.dingtalk.com/oauth/device", complete = manual + "?user_code=ABCD1234";
    const boxed = `╭────╮\n│ 链接: ${manual} │\n│ 授权码: \u001b[33mABCD1234\u001b[0m │\n│ ${complete} │\n│ 授权码将在 900 秒后过期。 │\n╰────╯`;
    expect(parseOfficeAuthorization(officeProviders.dingtalk.authorizationLinks, boxed)).toEqual({ url: complete, userCode: "ABCD1234", expiresIn: 900 });
    expect(parseOfficeAuthorization(officeProviders.dingtalk.authorizationLinks, `Authorization code: ABCD-1234\n${complete}\n${manual}\nCode expires in 300 seconds`)).toEqual({ url: complete, userCode: "ABCD-1234", expiresIn: 300 });
    expect(parseOfficeAuthorization(officeProviders.dingtalk.authorizationLinks, JSON.stringify({ verification_uri: manual, device_code: "private-device-token" })).userCode).toBeUndefined();
    expect(parseOfficeAuthorization(officeProviders.dingtalk.authorizationLinks, manual + "?device_code=private-device-token").url).toBeUndefined();
    expect(parseOfficeAuthorization(officeProviders.dingtalk.authorizationLinks, "https://fixture-user@login.dingtalk.com/oauth/device").url).toBeUndefined();
    expect(parseOfficeAuthorization(officeProviders.dingtalk.authorizationLinks, manual + "?access_token=private-access").url).toBeUndefined();
    const permissionUrl = "https://mcp.dingtalk.com/fe/old?hash=public#/personalAuthorization?flowId=public-flow&userCode=EFGH5678";
    expect(parseOfficeAuthorization(officeProviders.dingtalk.authorizationLinks, `${complete}\n授权码: ABCD1234\n授权码将在 900 秒后过期。\n授权链接: ${permissionUrl}\n等待用户授权`)).toEqual({ url: permissionUrl, userCode: "EFGH5678", stage: "permissions" });
  });
  it("keeps version compatibility bounded and parses JSON without assuming a shared CLI envelope", () => {
    expect(compatibleOfficeVersion("feishu", "1.0.96")).toBe(true); expect(compatibleOfficeVersion("feishu", "1.1.0")).toBe(false);
    expect(parseOfficeJson('progress\n{\n"authenticated":true\n}\n')).toEqual({ authenticated: true });
    expect(parseOfficeJson('{"ok":true}\n{"event":"authorization_complete"}')).toEqual({ event: "authorization_complete" });
  });
});
