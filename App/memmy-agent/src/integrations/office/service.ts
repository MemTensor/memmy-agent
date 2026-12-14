import { buildOfficeBinding, type OfficeEngineBinding, type VerifiedOfficeCommand } from "./agent-binding.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import QRCode from "qrcode";
import { OfficeIntegrationStateSchema, type OfficeProvider, type OfficeIntegrationState, type OfficeCapability, type OfficeIntegrationStartOptions } from "@memmy/local-api-contracts";
import { OFFICE_CLI_ADAPTERS, cliVersion, compatibleOfficeVersion, ensureOfficeRuntime, isolatedOfficeEnvironment, officeProcessEnvironment, parseOfficeAuthorization, parseOfficeJson, runOfficeProcess, structuredString, writeOfficeWrapper, type InstalledOfficeRuntime, type OfficeRun, type OfficeRunResult } from "./cli-runtime.js";

export type OfficeChannelConfig = { appId?: string; appSecret?: string; domain?: string; clientId?: string; clientSecret?: string; botId?: string; botSecret?: string; secret?: string; organizationId?: string };
export type OfficeIntegrationsOptions = {
  getStateDirectory(): string | Promise<string>;
  getChannelConfig(provider: OfficeProvider): OfficeChannelConfig | null | undefined | Promise<OfficeChannelConfig | null | undefined>;
  fetchImpl?: typeof fetch; run?: OfficeRun;
  /** Overrides are for deterministic installer tests and controlled packaging probes. */
  ensureRuntime?: typeof ensureOfficeRuntime;
};
type Entry = {
  key: string; root: string; provider: OfficeProvider; config: OfficeChannelConfig; fingerprint: string; directory: string;
  state: OfficeIntegrationState; runtime?: InstalledOfficeRuntime; profile?: string; accountId?: string;
  authorized?: boolean; lastCheckedAt?: number; wrapper?: string; persist: Promise<void>;
  verifiedState?: OfficeIntegrationState; authorizationStamp?: string; verifiedAuthorizationStamp?: string;
};
type Operation = { controller: AbortController; before: OfficeIntegrationState; done: Promise<void>; authorizationUrl?: string;
  expiresAt?: string; expirationTimer?: NodeJS.Timeout; expired?: boolean; credentialsChanged?: boolean; identityChanged?: boolean; authorizationStamp?: string; authorizationStage?: "account" | "permissions" };
const providers: OfficeProvider[] = ["feishu", "dingtalk", "wecom"];
const capabilityIds = [{ id: "messages", label: "Messages" }, { id: "calendar", label: "Calendar" }, { id: "documents", label: "Documents" }];
const active = (state: OfficeIntegrationState) => state.status === "ready" || state.status === "partial";
const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
const cleanError = (value: string, config: OfficeChannelConfig) => {
  let clean = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
  for (const secret of [config.appSecret, config.clientSecret, config.botSecret, config.secret]) if (secret) clean = clean.split(secret).join("***");
  return clean.replace(/((?:access[_-]?token|refresh[_-]?token|app[_-]?secret|client[_-]?secret|device[_-]?code|authorization)\s*[=:]\s*["']?)[^\s,"'}]+/gi, "$1***").slice(0, 600);
};
class OfficeCliError extends Error {
  constructor(message: string, readonly statusMessage: string) { super(message); }
}
function errorOf(result: OfficeRunResult, config: OfficeChannelConfig): OfficeCliError {
  const data = parseOfficeJson(result.stderr) ?? parseOfficeJson(result.stdout);
  const message = structuredString(data?.error ?? data, ["message", "errmsg", "error_description", "hint"]);
  // Do not expose an unrecognized JSON payload as an error message.
  const plain = [result.stderr, result.stdout].find(output => output.trim() && parseOfficeJson(output) == null)?.trim();
  const fallback = `CLI command failed (${result.code})`;
  return new OfficeCliError(cleanError(message ?? plain ?? fallback, config), cleanError(message ?? fallback, config));
}
function capabilitiesWith(status: OfficeCapability["status"]): OfficeCapability[] { return capabilityIds.map(capability => ({ ...capability, status })); }
const clearAuthorization = { authorizationUrl: undefined, authorizationUserCode: undefined, authorizationStage: undefined, qrCodeDataUrl: undefined };

/** One instance belongs to one signed-in employee. dispose it before rebinding the employee store. */
export class OfficeIntegrations {
  private readonly entries = new Map<string, Promise<Entry>>();
  private readonly selections = new Map<string, Promise<{ fingerprint: string; config: OfficeChannelConfig }>>();
  private readonly operations = new Map<string, Operation>();
  private readonly starts = new Map<OfficeProvider, Promise<void>>();
  private disposed = false;
  private readonly run: OfficeRun;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly options: OfficeIntegrationsOptions) { this.run = options.run ?? runOfficeProcess; this.fetchImpl = options.fetchImpl ?? fetch; }

  private async entry(provider: OfficeProvider, selectCurrent = false): Promise<Entry> {
    if (this.disposed) throw new Error("Office integration service has stopped");
    const root = path.resolve(await this.options.getStateDirectory(), "office-integrations");
    const supplied = await this.options.getChannelConfig(provider) ?? {};
    const identity = provider === "feishu" ? [supplied.appId, supplied.appSecret, supplied.domain] : provider === "wecom" ? [supplied.botId, supplied.botSecret ?? supplied.secret] : [supplied.clientId, supplied.clientSecret];
    const suppliedFingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
    const selectionKey = `${root}:${provider}`;
    let selection = this.selections.get(selectionKey);
    if (!selection) {
      selection = (async () => {
        try {
          const saved = JSON.parse(await readFile(path.join(root, "bindings", `${provider}.json`), "utf8"));
          if (!/^[a-f0-9]{24}$/.test(saved.fingerprint)) throw new Error("Invalid office binding");
          return { fingerprint: saved.fingerprint as string, config: saved.config as OfficeChannelConfig };
        } catch { return { fingerprint: suppliedFingerprint, config: supplied }; }
      })();
      this.selections.set(selectionKey, selection);
    }
    const hasCurrentCredentials = provider === "feishu" ? supplied.appId && supplied.appSecret : provider === "wecom" ? supplied.botId && (supplied.botSecret || supplied.secret) : supplied.clientId && supplied.clientSecret;
    if (selectCurrent && hasCurrentCredentials) { selection = Promise.resolve({ fingerprint: suppliedFingerprint, config: supplied }); this.selections.set(selectionKey, selection); }
    const { fingerprint, config } = await selection;
    const key = `${root}:${provider}:${fingerprint}`;
    let pending = this.entries.get(key);
    if (!pending) { pending = this.load(root, provider, config, fingerprint, key); this.entries.set(key, pending); }
    const entry = await pending;
    if (selectCurrent && hasCurrentCredentials && suppliedFingerprint === fingerprint) entry.config = supplied;
    return entry;
  }
  private async persistSelection(entry: Entry) {
    const directory = path.join(entry.root, "bindings"); await mkdir(directory, { recursive: true, mode: 0o700 });
    const config: OfficeChannelConfig = { appId: entry.config.appId, domain: entry.config.domain, clientId: entry.config.clientId, botId: entry.config.botId, organizationId: entry.config.organizationId };
    const temporary = path.join(directory, `${entry.provider}-${randomUUID()}.json`);
    await writeFile(temporary, JSON.stringify({ fingerprint: entry.fingerprint, config }), { mode: 0o600 });
    await rename(temporary, path.join(directory, `${entry.provider}.json`));
  }
  private async load(root: string, provider: OfficeProvider, config: OfficeChannelConfig, fingerprint: string, key: string): Promise<Entry> {
    const directory = path.join(root, "accounts", provider, fingerprint);
    const initial: OfficeIntegrationState = { provider, cliName: OFFICE_CLI_ADAPTERS[provider].name, status: "notInstalled", updatedAt: new Date().toISOString() };
    const entry: Entry = { key, root, provider, config, fingerprint, directory, state: initial, persist: Promise.resolve() };
    try {
      const saved = JSON.parse(await readFile(path.join(directory, "integration.json"), "utf8"));
      entry.state = OfficeIntegrationStateSchema.parse(saved.state);
      if (entry.state.provider !== provider) throw new Error("Invalid saved provider");
      if (saved.runtime && typeof saved.runtime.executable === "string" && typeof saved.runtime.version === "string" && typeof saved.runtime.skillsDirectory === "string") entry.runtime = saved.runtime;
      entry.profile = text(saved.profile); entry.accountId = text(saved.accountId); entry.authorized = saved.authorized === true;
      entry.state = { ...entry.state, ...clearAuthorization };
      if (["installing", "authorizing", "checking"].includes(entry.state.status)) entry.state.status = entry.runtime ? "needsAuthorization" : "notInstalled";
      if (active(entry.state) && entry.authorized && entry.runtime) {
        entry.verifiedState = structuredClone(entry.state);
        entry.state.status = "checking";
        queueMicrotask(() => this.begin(entry, false));
      }
    } catch { entry.state = initial; }
    return entry;
  }
  private update(entry: Entry, patch: Partial<OfficeIntegrationState>, operation?: Operation) {
    if (this.disposed || (operation && (operation.controller.signal.aborted || this.operations.get(entry.key) !== operation))) return;
    entry.state = { ...entry.state, ...patch, provider: entry.provider, updatedAt: new Date().toISOString() };
    const snapshot = JSON.stringify({ state: entry.state, runtime: entry.runtime, profile: entry.profile, accountId: entry.accountId, authorized: entry.authorized });
    entry.persist = entry.persist.catch(() => {}).then(async () => {
      await mkdir(entry.directory, { recursive: true, mode: 0o700 });
      const temporary = path.join(entry.directory, `.integration-${randomUUID()}.json`);
      await writeFile(temporary, snapshot, { mode: 0o600 }); await rename(temporary, path.join(entry.directory, "integration.json"));
    });
    void entry.persist.catch(() => {});
  }
  private assert(operation: Operation) { if (this.disposed) throw new Error("Office integration service has stopped"); operation.controller.signal.throwIfAborted(); }
  private async command(entry: Entry, operation: Operation, args: string[], options: { stdin?: string; timeoutMs?: number; watchAuthorization?: boolean } = {}): Promise<OfficeRunResult> {
    this.assert(operation); if (!entry.runtime) throw new Error("Office CLI has not been installed");
    await mkdir(entry.directory, { recursive: true, mode: 0o700 });
    let output = "";
    const result = await this.run(entry.runtime.executable, args, {
      cwd: entry.directory, env: officeProcessEnvironment(entry.provider, entry.directory), signal: operation.controller.signal, stdin: options.stdin, timeoutMs: options.timeoutMs,
      onOutput: options.watchAuthorization ? (_stream, chunk) => { output = (output + chunk).slice(-100_000); const details = parseOfficeAuthorization(entry.provider, output); if (details.url) void this.setAuthorization(entry, operation, details.url, details).catch(() => {}); } : undefined
    });
    this.assert(operation); return result;
  }
  private async setAuthorization(entry: Entry, operation: Operation, authorizationUrl: string, details: { userCode?: string; expiresIn?: number; stage?: "permissions" } = {}) {
    if (operation.controller.signal.aborted || this.disposed || this.operations.get(entry.key) !== operation || entry.state.status !== "authorizing") return;
    const stage = details.stage ?? "account";
    const stageChanged = operation.authorizationStage !== stage;
    if (stageChanged) {
      if (operation.expirationTimer) clearTimeout(operation.expirationTimer);
      operation.expirationTimer = undefined; operation.expiresAt = undefined; operation.authorizationStage = stage;
    }
    if (!operation.expiresAt && details.expiresIn && Number.isFinite(details.expiresIn)) {
      operation.expiresAt = new Date(Date.now() + details.expiresIn * 1000).toISOString();
      operation.expirationTimer = setTimeout(() => { operation.expired = true; operation.controller.abort(); }, details.expiresIn * 1000);
      operation.expirationTimer.unref();
    }
    const changed = operation.authorizationUrl !== authorizationUrl;
    if (!changed && entry.state.authorizationUserCode === details.userCode && entry.state.expiresAt === operation.expiresAt) return;
    operation.authorizationUrl = authorizationUrl;
    this.update(entry, { authorizationUrl, authorizationUserCode: details.userCode ?? (stageChanged ? undefined : entry.state.authorizationUserCode), authorizationStage: entry.provider === "dingtalk" ? stage : undefined, expiresAt: operation.expiresAt, ...(changed ? { qrCodeDataUrl: undefined } : {}) }, operation);
    if (!changed) return;
    const qrCodeDataUrl = await QRCode.toDataURL(authorizationUrl, { margin: 2, width: 320 });
    if (entry.state.status !== "authorizing" || operation.authorizationUrl !== authorizationUrl) return;
    this.update(entry, { qrCodeDataUrl }, operation);
  }
  private begin(entry: Entry, authorize: boolean, reauthorize = false) {
    if (this.disposed || this.operations.has(entry.key)) return;
    const operation: Operation = { controller: new AbortController(), before: structuredClone(entry.verifiedState ?? entry.state), done: Promise.resolve(), authorizationStamp: entry.verifiedAuthorizationStamp ?? entry.authorizationStamp };
    this.operations.set(entry.key, operation);
    // Returning an active state immediately lets the UI poll while the existing binary's version check awaits I/O.
    this.update(entry, { status: entry.runtime ? "checking" : "installing", lastError: undefined, ...clearAuthorization }, operation);
    operation.done = this.perform(entry, operation, authorize, reauthorize).catch(cause => {
      if (this.disposed) return;
      if (operation.controller.signal.aborted) {
        if (operation.expired && this.operations.get(entry.key) === operation) this.update(entry, { ...(active(operation.before) ? operation.before : { status: "needsAuthorization" }), ...clearAuthorization, lastError: "The authorization QR code expired. Request a new one" });
        return;
      }
      const lastError = cleanError(cause instanceof Error ? cause.message : String(cause), entry.config);
      // Plain diagnostics improve display only; retain the existing enterprise-status classification.
      const statusMessage = cause instanceof OfficeCliError ? cause.statusMessage : lastError;
      const status = /admin|administrator|企业.*开通|管理员|未开通|未开启|cli_not_enabled/i.test(statusMessage) ? "adminRequired" : "error";
      const preserve = entry.authorized && active(operation.before) && !operation.identityChanged && !operation.credentialsChanged;
      if (preserve) {
        const capabilities = operation.before.capabilities?.map(capability => capability.status === "available" || capability.status === "unknown" ? capability : { ...capability, status: status === "adminRequired" ? "adminRequired" as const : capability.status });
        this.update(entry, { ...operation.before, ...clearAuthorization, lastError, capabilities }, operation);
      } else this.update(entry, { status, lastError, ...clearAuthorization, capabilities: capabilitiesWith(status === "adminRequired" ? "adminRequired" : "unknown") }, operation);
    }).finally(() => { if (operation.expirationTimer) clearTimeout(operation.expirationTimer); if (this.operations.get(entry.key) === operation) this.operations.delete(entry.key); });
  }
  private async perform(entry: Entry, operation: Operation, authorize: boolean, reauthorize: boolean) {
    if (entry.runtime) {
      try {
        const result = await this.command(entry, operation, ["--version"], { timeoutMs: 10_000 });
        const version = cliVersion(result.stdout + result.stderr);
        if (result.code !== 0 || !version || !compatibleOfficeVersion(entry.provider, version)) entry.runtime = undefined;
      } catch { this.assert(operation); entry.runtime = undefined; }
    }
    if (!entry.runtime) {
      this.update(entry, { status: "installing", lastError: undefined }, operation);
      entry.runtime = await (this.options.ensureRuntime ?? ensureOfficeRuntime)({ root: entry.root, provider: entry.provider, fetchImpl: this.fetchImpl, run: this.run, signal: operation.controller.signal });
      entry.wrapper = undefined;
      this.assert(operation); this.update(entry, { version: entry.runtime.version, status: "needsAuthorization" }, operation);
    }
    this.assert(operation);
    // Never probe a global/default token slot before this product's own successful authorization.
    if (entry.authorized || (!authorize && entry.provider === "feishu" && entry.profile === "memmate")) {
      const verified = await this.verify(entry, operation);
      if (verified && (!authorize || !reauthorize)) return;
      if (verified) { operation.before = structuredClone(entry.state); operation.authorizationStamp = entry.authorizationStamp; }
      if (!verified) { entry.authorized = false; operation.before = { ...operation.before, status: "needsAuthorization" }; }
    }
    if (!authorize) { this.update(entry, { status: "needsAuthorization", ...clearAuthorization }, operation); return; }
    this.update(entry, { status: "authorizing", lastError: undefined, ...clearAuthorization, expiresAt: undefined }, operation);
    if (entry.provider === "feishu") await this.authorizeFeishu(entry, operation);
    else if (entry.provider === "dingtalk") {
      // Table output lets the official CLI own PAT confirmation and polling. JSON mode intentionally exits on PAT_PENDING.
      // Do not pass --yes: the platform's page must present and confirm the recommended grant set.
      const result = await this.command(entry, operation, ["auth", "login", "--device", "--no-browser", "--recommend", "--format", "table"], { watchAuthorization: true, timeoutMs: 32 * 60_000 });
      if (result.code !== 0) throw errorOf(result, entry.config);
      let data = parseOfficeJson(result.stdout);
      if (!structuredString(data, ["corp_id", "corpId"]) || !structuredString(data, ["user_id", "userId"])) {
        // This product-scoped current identity was just selected by this successful login (SaveLoginTokenData).
        // Read it once through the official CLI, then pin all subsequent checks and business calls to corp:user.
        const selected = await this.command(entry, operation, ["auth", "status", "--format", "json"]);
        if (selected.code !== 0) throw errorOf(selected, entry.config);
        data = parseOfficeJson(selected.stdout);
        if (data?.authenticated !== true || data?.token_valid !== true) throw new Error("DingTalk account authorization is incomplete. Try again");
      }
      const corp = structuredString(data, ["corp_id", "corpId"]), user = structuredString(data, ["user_id", "userId"]);
      if (!corp || !user) throw new Error("DingTalk authorization did not return an exact organization and user");
      entry.profile = `${corp}:${user}`; entry.accountId = entry.profile;
      this.update(entry, { recommendedAuthorizationCompletedAt: new Date().toISOString() }, operation);
    } else {
      const botId = entry.config.botId, secret = entry.config.botSecret ?? entry.config.secret;
      if (!botId || !secret) throw new Error("Connect a WeCom AI bot before enabling Office capabilities");
      // This is the official OpenClaw plugin's fixed-version same-bot adapter. No credential-file decryption.
      const result = await this.command(entry, operation, ["auth", "init", "--bot-id", botId, "--secret", secret], { timeoutMs: 120_000 });
      if (result.code !== 0) throw errorOf(result, entry.config);
      entry.accountId = botId;
    }
    if (operation.expirationTimer) clearTimeout(operation.expirationTimer);
    operation.credentialsChanged = true;
    entry.authorized = true;
    if (!await this.verify(entry, operation)) { entry.authorized = false; this.update(entry, { status: "needsAuthorization", lastError: "Platform authorization is incomplete. Authorize again", ...clearAuthorization }, operation); }
  }
  private async authorizeFeishu(entry: Entry, operation: Operation) {
    const { appId, appSecret } = entry.config;
    if (!appId) throw new Error("Connect a Feishu bot before enabling Office capabilities");
    if (appSecret && !entry.profile) {
      const configured = await this.command(entry, operation, ["config", "init", "--app-id", appId, "--app-secret-stdin", "--brand", entry.config.domain === "lark" ? "lark" : "feishu", "--name", "memmate"], { stdin: appSecret + "\n" });
      if (configured.code !== 0) throw errorOf(configured, entry.config);
      entry.profile = "memmate";
    } else if (!entry.profile) throw new Error("Connect a Feishu bot before enabling Office capabilities");
    const request = await this.command(entry, operation, ["auth", "login", "--domain", "im,calendar,docs,drive,contact", "--scope", "im:message.send_as_user im:message", "--no-wait", "--json"]);
    if (request.code !== 0) throw errorOf(request, entry.config);
    const data = parseOfficeJson(request.stdout), device = structuredString(data, ["device_code"]), details = parseOfficeAuthorization("feishu", request.stdout), url = details.url;
    if (!device || !url) throw new Error("Feishu did not return a valid authorization URL");
    await this.setAuthorization(entry, operation, url, details);
    const completed = await this.command(entry, operation, ["auth", "login", "--device-code", device, "--json"], { timeoutMs: 16 * 60_000 });
    const result = parseOfficeJson(completed.stdout);
    if (completed.code !== 0 && result?.event !== "authorization_complete") throw errorOf(completed, entry.config);
    entry.profile = "memmate";
    entry.accountId = structuredString(result, ["user_open_id", "open_id"]);
  }
  private async verify(entry: Entry, operation: Operation): Promise<boolean> {
    this.update(entry, { status: "checking", ...clearAuthorization, lastError: undefined }, operation);
    let accountLabel: string | undefined, organizationLabel: string | undefined, expiresAt: string | undefined;
    let capabilities = capabilitiesWith("unknown");
    if (entry.provider === "feishu") {
      const result = await this.command(entry, operation, ["auth", "status", "--json", "--verify"]);
      if (result.code !== 0) throw errorOf(result, entry.config);
      const data = parseOfficeJson(result.stdout), user = data?.identities?.user;
      if (user?.verified !== true || user?.available !== true || !text(user.openId)) return false;
      if (data?.appId !== entry.config.appId) throw new Error("The authorized Feishu app differs from the current messaging connection");
      if (entry.accountId && entry.accountId !== user.openId) { operation.identityChanged = true; throw new Error("The authorized Feishu account has changed. Authorize again to confirm"); }
      entry.accountId = user.openId; accountLabel = text(user.userName); expiresAt = text(user.expiresAt);
      const scope = String(user.scope ?? "").split(/\s+/);
      const scopes = [
        [["im:message.send_as_user", "im:message"]],
        [["calendar:calendar.event:create"], ["calendar:calendar"]],
        [["docx:document:create"], ["docx:document"]]
      ];
      capabilities = capabilityIds.map((capability, i) => ({ ...capability, status: scopes[i]!.some(group => group.every(grant => scope.includes(grant))) ? "available" : "needsAuthorization" }));
    } else if (entry.provider === "dingtalk") {
      if (!entry.profile?.includes(":")) return false;
      const result = await this.command(entry, operation, ["auth", "status", "--profile", entry.profile, "--format", "json"]);
      if (result.code !== 0) throw errorOf(result, entry.config);
      const data = parseOfficeJson(result.stdout);
      if (data?.authenticated !== true || data?.token_valid !== true || !text(data.user_id) || !text(data.corp_id)) return false;
      if (`${data.corp_id}:${data.user_id}` !== entry.profile) throw new Error("The DingTalk authorization account does not match. Authorize again");
      if (entry.config.organizationId && data.corp_id !== entry.config.organizationId) throw new Error("The authorized DingTalk organization differs from the messaging connection");
      accountLabel = text(data.user_name); organizationLabel = text(data.corp_name); expiresAt = text(data.expires_at);
      // OAuth validity alone does not prove PAT grants for writes. Preserve unknown until the platform's execution gate resolves them.
      capabilities = capabilitiesWith("unknown");
    } else {
      const local = await this.command(entry, operation, ["auth", "show"]);
      if (local.code !== 0 || !/^Status:\s*authorized\s*$/m.test(local.stdout)) return false;
      const savedBotId = local.stdout.match(/^Bot ID:\s*(\S+)\s*$/m)?.[1];
      if (!savedBotId || savedBotId !== entry.config.botId) throw new Error("The WeCom Office bot differs from the messaging connection");
      const identity = await this.command(entry, operation, ["identity", "whoami"]);
      if (identity.code !== 0) throw errorOf(identity, entry.config);
      const data = parseOfficeJson(identity.stdout);
      if (!data || data.error || (typeof data.errcode === "number" && data.errcode !== 0)) throw errorOf(identity, entry.config);
      const botId = structuredString(data, ["botid", "bot_id"]);
      if (botId && botId !== entry.config.botId) throw new Error("The WeCom Office bot differs from the messaging connection");
      accountLabel = structuredString(data, ["bot_name", "botName"]) ?? "Connected AI bot";
      organizationLabel = structuredString(data, ["corp_name", "corpName", "organization_name"]);
      // Bot identity and discovery do not establish grants to write each business resource.
      capabilities = capabilitiesWith("unknown");
    }
    this.assert(operation); entry.lastCheckedAt = Date.now(); entry.authorized = true;
    const status = capabilities.some(capability => capability.status === "needsAuthorization" || capability.status === "adminRequired" || capability.status === "unavailable") ? "partial" : "ready";
    this.update(entry, { status, identity: entry.provider === "wecom" ? "bot" : "user", accountLabel, organizationLabel, capabilities, expiresAt, lastError: undefined }, operation);
    entry.verifiedState = structuredClone(entry.state);
    if (entry.provider === "feishu") entry.verifiedAuthorizationStamp = entry.authorizationStamp = await this.feishuAuthorizationStamp(entry);
    await entry.persist; return true;
  }
  private async feishuAuthorizationStamp(entry: Entry) {
    try { const info = await stat(path.join(entry.directory, "config.json"), { bigint: true }); return `${info.mtimeNs}:${info.size}:${info.ino}`; } catch { return undefined; }
  }
  async getState(provider: OfficeProvider): Promise<OfficeIntegrationState> {
    const entry = await this.entry(provider);
    if (provider === "feishu" && entry.runtime && entry.profile === "memmate" && entry.state.status !== "disabled" && !this.operations.has(entry.key) && !this.starts.has(provider)) {
      const stamp = await this.feishuAuthorizationStamp(entry);
      if (stamp && stamp !== entry.authorizationStamp) { entry.authorizationStamp = stamp; this.begin(entry, false); }
    }
    return structuredClone(entry.state);
  }
  async start(provider: OfficeProvider, options: OfficeIntegrationStartOptions = {}): Promise<OfficeIntegrationState> {
    let result!: OfficeIntegrationState;
    const starting = (this.starts.get(provider) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const entry = await this.entry(provider, true);
      const existing = this.operations.get(entry.key);
      if (existing && (existing.controller.signal.aborted || (options.reauthorize === true && entry.state.status !== "authorizing"))) await existing.done;
      for (const [key, operation] of this.operations) if (key !== entry.key && key.includes(`:${provider}:`)) { operation.controller.abort(); await operation.done; }
      if (this.disposed) throw new Error("Office integration service has stopped");
      await this.persistSelection(entry); this.begin(entry, true, options.reauthorize === true); result = structuredClone(entry.state);
    });
    this.starts.set(provider, starting);
    try { await starting; return result; } finally { if (this.starts.get(provider) === starting) this.starts.delete(provider); }
  }
  async cancel(provider: OfficeProvider): Promise<OfficeIntegrationState> {
    const entry = await this.entry(provider), operation = this.operations.get(entry.key);
    if (operation) {
      operation.controller.abort(); await operation.done;
      const stamp = provider === "feishu" ? await this.feishuAuthorizationStamp(entry) : undefined;
      const configurationChanged = Boolean(stamp && stamp !== operation.authorizationStamp);
      if (operation.credentialsChanged || configurationChanged) this.begin(entry, false);
      else this.update(entry, active(operation.before) ? { ...operation.before, ...clearAuthorization } : { status: entry.runtime ? "needsAuthorization" : "notInstalled", ...clearAuthorization, lastError: undefined });
    }
    await entry.persist; return structuredClone(entry.state);
  }
  async disable(provider: OfficeProvider): Promise<OfficeIntegrationState> {
    const entry = await this.entry(provider), operation = this.operations.get(entry.key); operation?.controller.abort(); if (operation) await operation.done;
    this.update(entry, { status: "disabled", ...clearAuthorization, lastError: undefined }); await entry.persist; return structuredClone(entry.state);
  }
  async getEngineBinding(): Promise<OfficeEngineBinding> {
    if (this.disposed) return buildOfficeBinding([]);
    const verified: VerifiedOfficeCommand[] = [];
    for (const provider of providers) {
      const entry = await this.entry(provider);
      if (!active(entry.state) || !entry.authorized || !entry.runtime || !entry.lastCheckedAt) continue;
      if (provider === "feishu" && await this.feishuAuthorizationStamp(entry) !== entry.verifiedAuthorizationStamp) continue;
      const environment = isolatedOfficeEnvironment(provider, entry.directory);
      const wrapper = entry.wrapper ??= await writeOfficeWrapper(entry.directory, provider, entry.runtime.executable, environment, provider === "dingtalk" ? entry.profile : undefined);
      verified.push({ provider, state: entry.state, wrapper, skillsDirectory: entry.runtime.skillsDirectory, environment });
    }
    return buildOfficeBinding(this.disposed ? [] : verified);
  }
  async dispose() { this.disposed = true; for (const operation of this.operations.values()) operation.controller.abort(); await Promise.allSettled(this.starts.values()); const operations = [...this.operations.values()]; for (const operation of operations) operation.controller.abort(); await Promise.allSettled(operations.map(operation => operation.done)); this.operations.clear(); const entries = await Promise.allSettled(this.entries.values()); await Promise.allSettled(entries.flatMap(entry => entry.status === "fulfilled" ? [entry.value.persist] : [])); }
}
export function createOfficeIntegrations(options: OfficeIntegrationsOptions) { return new OfficeIntegrations(options); }
