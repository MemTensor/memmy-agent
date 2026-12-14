import {
  buildOfficeBinding,
  type OfficeEngineBinding,
  type VerifiedOfficeCommand,
} from "./agent-binding.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import QRCode from "qrcode";
import {
  OfficeIntegrationStateSchema,
  type OfficeProvider,
  type OfficeIntegrationState,
  type OfficeIntegrationStartOptions,
} from "@memmy/local-api-contracts";
import {
  cliVersion,
  compatibleOfficeVersion,
  ensureOfficeRuntime,
  isolatedOfficeEnvironment,
  officeProcessEnvironment,
  runOfficeProcess,
  writeOfficeWrapper,
  type InstalledOfficeRuntime,
  type OfficeRun,
} from "./cli-runtime.js";
import { cleanError, OfficeCliError, parseOfficeAuthorization, text } from "./cli-output.js";
import {
  capabilitiesWith,
  OfficeIdentityChangedError,
  type OfficeAccount,
  type OfficeChannelConfig,
  type OfficeCommandOptions,
  type OfficeProviderContext,
  type OfficeRunResult,
  type AuthorizationDetails,
} from "./provider.js";
import { officeProviderIds, officeProviders } from "./providers/index.js";

export type OfficeIntegrationsOptions = {
  getStateDirectory(): string | Promise<string>;
  getChannelConfig(
    provider: OfficeProvider,
  ): OfficeChannelConfig | null | undefined | Promise<OfficeChannelConfig | null | undefined>;
  fetchImpl?: typeof fetch;
  run?: OfficeRun;
  /** Overrides are for deterministic installer tests and controlled packaging probes. */
  ensureRuntime?: typeof ensureOfficeRuntime;
};
type Entry = OfficeAccount & {
  key: string;
  root: string;
  provider: OfficeProvider;
  fingerprint: string;
  directory: string;
  state: OfficeIntegrationState;
  runtime?: InstalledOfficeRuntime;
  authorized?: boolean;
  lastCheckedAt?: number;
  wrapper?: string;
  persist: Promise<void>;
  verifiedState?: OfficeIntegrationState;
  authorizationStamp?: string;
  verifiedAuthorizationStamp?: string;
};
type Operation = {
  controller: AbortController;
  before: OfficeIntegrationState;
  done: Promise<void>;
  authorizationUrl?: string;
  expiresAt?: string;
  expirationTimer?: NodeJS.Timeout;
  expired?: boolean;
  credentialsChanged?: boolean;
  authorizationStamp?: string;
  authorizationStage?: "account" | "permissions";
};
const active = (state: OfficeIntegrationState) =>
  state.status === "ready" || state.status === "partial";
const clearAuthorization = {
  authorizationUrl: undefined,
  authorizationUserCode: undefined,
  authorizationStage: undefined,
  qrCodeDataUrl: undefined,
};

/** One instance belongs to one signed-in employee. dispose it before rebinding the employee store. */
export class OfficeIntegrations {
  private readonly entries = new Map<string, Promise<Entry>>();
  private readonly selections = new Map<
    string,
    Promise<{ fingerprint: string; config: OfficeChannelConfig }>
  >();
  private readonly operations = new Map<string, Operation>();
  private readonly starts = new Map<OfficeProvider, Promise<void>>();
  private disposed = false;
  private readonly run: OfficeRun;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly options: OfficeIntegrationsOptions) {
    this.run = options.run ?? runOfficeProcess;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async entry(provider: OfficeProvider, selectCurrent = false): Promise<Entry> {
    if (this.disposed) throw new Error("Office integration service has stopped");
    const root = path.resolve(await this.options.getStateDirectory(), "office-integrations");
    const supplied = (await this.options.getChannelConfig(provider)) ?? {};
    const credentials = officeProviders[provider].credentials(supplied);
    const suppliedFingerprint = createHash("sha256")
      .update(JSON.stringify(credentials.fields))
      .digest("hex")
      .slice(0, 24);
    const selectionKey = `${root}:${provider}`;
    let selection = this.selections.get(selectionKey);
    if (!selection) {
      selection = (async () => {
        try {
          const saved = JSON.parse(
            await readFile(path.join(root, "bindings", `${provider}.json`), "utf8"),
          );
          if (!/^[a-f0-9]{24}$/.test(saved.fingerprint)) throw new Error("Invalid office binding");
          return {
            fingerprint: saved.fingerprint as string,
            config: saved.config as OfficeChannelConfig,
          };
        } catch {
          return { fingerprint: suppliedFingerprint, config: supplied };
        }
      })();
      this.selections.set(selectionKey, selection);
    }
    if (selectCurrent && credentials.configured) {
      selection = Promise.resolve({ fingerprint: suppliedFingerprint, config: supplied });
      this.selections.set(selectionKey, selection);
    }
    const { fingerprint, config } = await selection;
    const key = `${root}:${provider}:${fingerprint}`;
    let pending = this.entries.get(key);
    if (!pending) {
      pending = this.load(root, provider, config, fingerprint, key);
      this.entries.set(key, pending);
    }
    const entry = await pending;
    if (selectCurrent && credentials.configured && suppliedFingerprint === fingerprint)
      entry.config = supplied;
    return entry;
  }
  private async persistSelection(entry: Entry) {
    const directory = path.join(entry.root, "bindings");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const config: OfficeChannelConfig = {
      appId: entry.config.appId,
      domain: entry.config.domain,
      clientId: entry.config.clientId,
      botId: entry.config.botId,
      organizationId: entry.config.organizationId,
    };
    const temporary = path.join(directory, `${entry.provider}-${randomUUID()}.json`);
    await writeFile(temporary, JSON.stringify({ fingerprint: entry.fingerprint, config }), {
      mode: 0o600,
    });
    await rename(temporary, path.join(directory, `${entry.provider}.json`));
  }
  private async load(
    root: string,
    provider: OfficeProvider,
    config: OfficeChannelConfig,
    fingerprint: string,
    key: string,
  ): Promise<Entry> {
    const directory = path.join(root, "accounts", provider, fingerprint);
    const initial: OfficeIntegrationState = {
      provider,
      cliName: officeProviders[provider].cli.name,
      status: "notInstalled",
      updatedAt: new Date().toISOString(),
    };
    const entry: Entry = {
      key,
      root,
      provider,
      config,
      fingerprint,
      directory,
      state: initial,
      persist: Promise.resolve(),
    };
    try {
      const saved = JSON.parse(await readFile(path.join(directory, "integration.json"), "utf8"));
      entry.state = OfficeIntegrationStateSchema.parse(saved.state);
      if (entry.state.provider !== provider) throw new Error("Invalid saved provider");
      if (
        saved.runtime &&
        typeof saved.runtime.executable === "string" &&
        typeof saved.runtime.version === "string" &&
        typeof saved.runtime.skillsDirectory === "string"
      )
        entry.runtime = saved.runtime;
      entry.profile = text(saved.profile);
      entry.accountId = text(saved.accountId);
      entry.authorized = saved.authorized === true;
      entry.state = { ...entry.state, ...clearAuthorization };
      if (["installing", "authorizing", "checking"].includes(entry.state.status))
        entry.state.status = entry.runtime ? "needsAuthorization" : "notInstalled";
      if (active(entry.state) && entry.authorized && entry.runtime) {
        const expectedProfile = officeProviders[provider].externalAuthorization?.profile;
        if (!expectedProfile || entry.profile === expectedProfile)
          entry.verifiedState = structuredClone(entry.state);
        entry.state.status = "checking";
        queueMicrotask(() => this.begin(entry, false));
      }
    } catch {
      entry.state = initial;
    }
    return entry;
  }
  private update(entry: Entry, patch: Partial<OfficeIntegrationState>, operation?: Operation) {
    if (
      this.disposed ||
      (operation &&
        (operation.controller.signal.aborted || this.operations.get(entry.key) !== operation))
    )
      return;
    entry.state = {
      ...entry.state,
      ...patch,
      provider: entry.provider,
      updatedAt: new Date().toISOString(),
    };
    const snapshot = JSON.stringify({
      state: entry.state,
      runtime: entry.runtime,
      profile: entry.profile,
      accountId: entry.accountId,
      authorized: entry.authorized,
    });
    entry.persist = entry.persist
      .catch(() => {})
      .then(async () => {
        await mkdir(entry.directory, { recursive: true, mode: 0o700 });
        const temporary = path.join(entry.directory, `.integration-${randomUUID()}.json`);
        await writeFile(temporary, snapshot, { mode: 0o600 });
        await rename(temporary, path.join(entry.directory, "integration.json"));
      });
    void entry.persist.catch(() => {});
  }
  private assert(operation: Operation) {
    if (this.disposed) throw new Error("Office integration service has stopped");
    operation.controller.signal.throwIfAborted();
  }
  private async command(
    entry: Entry,
    operation: Operation,
    args: string[],
    options: OfficeCommandOptions = {},
  ): Promise<OfficeRunResult> {
    this.assert(operation);
    if (!entry.runtime) throw new Error("Office CLI has not been installed");
    await mkdir(entry.directory, { recursive: true, mode: 0o700 });
    let output = "";
    const result = await this.run(entry.runtime.executable, args, {
      cwd: entry.directory,
      env: officeProcessEnvironment(entry.provider, entry.directory),
      signal: operation.controller.signal,
      stdin: options.stdin,
      timeoutMs: options.timeoutMs,
      onOutput: options.watchAuthorization
        ? (_stream, chunk) => {
            output = (output + chunk).slice(-100_000);
            const details = parseOfficeAuthorization(
              officeProviders[entry.provider].authorizationLinks,
              output,
            );
            if (details.url)
              void this.setAuthorization(entry, operation, details.url, details).catch(() => {});
          }
        : undefined,
    });
    this.assert(operation);
    return result;
  }
  private async setAuthorization(
    entry: Entry,
    operation: Operation,
    authorizationUrl: string,
    details: AuthorizationDetails = {},
  ) {
    if (
      operation.controller.signal.aborted ||
      this.disposed ||
      this.operations.get(entry.key) !== operation ||
      entry.state.status !== "authorizing"
    )
      return;
    const stage = details.stage ?? "account";
    const stageChanged = operation.authorizationStage !== stage;
    if (stageChanged) {
      if (operation.expirationTimer) clearTimeout(operation.expirationTimer);
      operation.expirationTimer = undefined;
      operation.expiresAt = undefined;
      operation.authorizationStage = stage;
    }
    if (!operation.expiresAt && details.expiresIn && Number.isFinite(details.expiresIn)) {
      operation.expiresAt = new Date(Date.now() + details.expiresIn * 1000).toISOString();
      operation.expirationTimer = setTimeout(() => {
        operation.expired = true;
        operation.controller.abort();
      }, details.expiresIn * 1000);
      operation.expirationTimer.unref();
    }
    const changed = operation.authorizationUrl !== authorizationUrl;
    if (
      !changed &&
      entry.state.authorizationUserCode === details.userCode &&
      entry.state.expiresAt === operation.expiresAt
    )
      return;
    operation.authorizationUrl = authorizationUrl;
    this.update(
      entry,
      {
        authorizationUrl,
        authorizationUserCode:
          details.userCode ?? (stageChanged ? undefined : entry.state.authorizationUserCode),
        authorizationStage: officeProviders[entry.provider].authorizationLinks.permissions
          ? stage
          : undefined,
        expiresAt: operation.expiresAt,
        ...(changed ? { qrCodeDataUrl: undefined } : {}),
      },
      operation,
    );
    if (!changed) return;
    const qrCodeDataUrl = await QRCode.toDataURL(authorizationUrl, { margin: 2, width: 320 });
    if (entry.state.status !== "authorizing" || operation.authorizationUrl !== authorizationUrl)
      return;
    this.update(entry, { qrCodeDataUrl }, operation);
  }
  private begin(entry: Entry, authorize: boolean, reauthorize = false) {
    if (this.disposed || this.operations.has(entry.key)) return;
    const operation: Operation = {
      controller: new AbortController(),
      before: structuredClone(entry.verifiedState ?? entry.state),
      done: Promise.resolve(),
      authorizationStamp: entry.verifiedAuthorizationStamp ?? entry.authorizationStamp,
    };
    this.operations.set(entry.key, operation);
    // Returning an active state immediately lets the UI poll while the existing binary's version check awaits I/O.
    this.update(
      entry,
      {
        status: entry.runtime ? "checking" : "installing",
        lastError: undefined,
        ...clearAuthorization,
      },
      operation,
    );
    operation.done = this.perform(entry, operation, authorize, reauthorize)
      .catch((cause) => {
        if (this.disposed) return;
        if (operation.controller.signal.aborted) {
          if (operation.expired && this.operations.get(entry.key) === operation)
            this.update(entry, {
              ...(active(operation.before) ? operation.before : { status: "needsAuthorization" }),
              ...clearAuthorization,
              lastError: "The authorization QR code expired. Request a new one",
            });
          return;
        }
        const lastError = cleanError(
          cause instanceof Error ? cause.message : String(cause),
          entry.config,
        );
        // Plain diagnostics improve display only; retain the existing enterprise-status classification.
        const statusMessage = cause instanceof OfficeCliError ? cause.statusMessage : lastError;
        const status = /admin|administrator|企业.*开通|管理员|未开通|未开启|cli_not_enabled/i.test(
          statusMessage,
        )
          ? "adminRequired"
          : "error";
        const preserve =
          entry.authorized &&
          active(operation.before) &&
          !(cause instanceof OfficeIdentityChangedError) &&
          !operation.credentialsChanged;
        if (preserve) {
          const capabilities = operation.before.capabilities?.map((capability) =>
            capability.status === "available" || capability.status === "unknown"
              ? capability
              : {
                  ...capability,
                  status:
                    status === "adminRequired" ? ("adminRequired" as const) : capability.status,
                },
          );
          this.update(
            entry,
            { ...operation.before, ...clearAuthorization, lastError, capabilities },
            operation,
          );
        } else
          this.update(
            entry,
            {
              status,
              lastError,
              ...clearAuthorization,
              capabilities: capabilitiesWith(
                status === "adminRequired" ? "adminRequired" : "unknown",
              ),
            },
            operation,
          );
      })
      .finally(() => {
        if (operation.expirationTimer) clearTimeout(operation.expirationTimer);
        if (this.operations.get(entry.key) === operation) this.operations.delete(entry.key);
      });
  }
  private async perform(
    entry: Entry,
    operation: Operation,
    authorize: boolean,
    reauthorize: boolean,
  ) {
    if (entry.runtime) {
      try {
        const result = await this.command(entry, operation, ["--version"], { timeoutMs: 10_000 });
        const version = cliVersion(result.stdout + result.stderr);
        if (result.code !== 0 || !version || !compatibleOfficeVersion(entry.provider, version))
          entry.runtime = undefined;
      } catch {
        this.assert(operation);
        entry.runtime = undefined;
      }
    }
    if (!entry.runtime) {
      this.update(entry, { status: "installing", lastError: undefined }, operation);
      entry.runtime = await (this.options.ensureRuntime ?? ensureOfficeRuntime)({
        root: entry.root,
        provider: entry.provider,
        fetchImpl: this.fetchImpl,
        run: this.run,
        signal: operation.controller.signal,
      });
      entry.wrapper = undefined;
      this.assert(operation);
      this.update(
        entry,
        { version: entry.runtime.version, status: "needsAuthorization" },
        operation,
      );
    }
    this.assert(operation);
    // Never probe a global/default token slot before this product's own successful authorization.
    const adapter = officeProviders[entry.provider];
    const external = adapter.externalAuthorization;
    if (external && entry.profile && entry.profile !== external.profile) {
      await external.migrateProfile(this.providerContext(entry, operation));
      entry.profile = external.profile;
    }
    if (entry.authorized || (!authorize && external && entry.profile === external.profile)) {
      const verified = await this.verify(entry, operation);
      if (verified && (!authorize || !reauthorize)) return;
      if (verified) {
        operation.before = structuredClone(entry.state);
        operation.authorizationStamp = entry.authorizationStamp;
      }
      if (!verified) {
        entry.authorized = false;
        operation.before = { ...operation.before, status: "needsAuthorization" };
      }
    }
    if (!authorize) {
      this.update(entry, { status: "needsAuthorization", ...clearAuthorization }, operation);
      return;
    }
    this.update(
      entry,
      { status: "authorizing", lastError: undefined, ...clearAuthorization, expiresAt: undefined },
      operation,
    );
    const result = await adapter.authorize(this.providerContext(entry, operation));
    if (operation.expirationTimer) clearTimeout(operation.expirationTimer);
    operation.credentialsChanged = true;
    entry.authorized = true;
    this.assert(operation);
    if (result) this.update(entry, result, operation);
    if (!(await this.verify(entry, operation))) {
      entry.authorized = false;
      this.update(
        entry,
        {
          status: "needsAuthorization",
          lastError: "Platform authorization is incomplete. Authorize again",
          ...clearAuthorization,
        },
        operation,
      );
    }
  }
  private providerContext(entry: Entry, operation: Operation): OfficeProviderContext {
    return {
      account: entry,
      command: (args, options) => this.command(entry, operation, args, options),
      showAuthorization: (url, details) => this.setAuthorization(entry, operation, url, details),
    };
  }

  private async verify(entry: Entry, operation: Operation): Promise<boolean> {
    this.update(
      entry,
      { status: "checking", ...clearAuthorization, lastError: undefined },
      operation,
    );
    const adapter = officeProviders[entry.provider];
    const verified = await adapter.verify(this.providerContext(entry, operation));
    this.assert(operation);
    if (!verified) return false;
    const {
      accountLabel,
      organizationLabel,
      expiresAt,
      capabilities = capabilitiesWith("unknown"),
    } = verified;
    entry.lastCheckedAt = Date.now();
    entry.authorized = true;
    const status = capabilities.some(
      (capability) =>
        capability.status === "needsAuthorization" ||
        capability.status === "adminRequired" ||
        capability.status === "unavailable",
    )
      ? "partial"
      : "ready";
    this.update(
      entry,
      {
        status,
        identity: adapter.identity,
        accountLabel,
        organizationLabel,
        capabilities,
        expiresAt,
        lastError: undefined,
      },
      operation,
    );
    entry.verifiedState = structuredClone(entry.state);
    if (adapter.externalAuthorization)
      entry.verifiedAuthorizationStamp = entry.authorizationStamp =
        await adapter.externalAuthorization.stamp(entry.directory);
    await entry.persist;
    return true;
  }
  async getState(provider: OfficeProvider): Promise<OfficeIntegrationState> {
    const entry = await this.entry(provider);
    const external = officeProviders[provider].externalAuthorization;
    if (
      external &&
      entry.runtime &&
      entry.profile &&
      entry.state.status !== "disabled" &&
      !this.operations.has(entry.key) &&
      !this.starts.has(provider)
    ) {
      const stamp = await external.stamp(entry.directory);
      if (stamp && stamp !== entry.authorizationStamp) {
        entry.authorizationStamp = stamp;
        this.begin(entry, false);
      }
    }
    return structuredClone(entry.state);
  }
  async start(
    provider: OfficeProvider,
    options: OfficeIntegrationStartOptions = {},
  ): Promise<OfficeIntegrationState> {
    let result!: OfficeIntegrationState;
    const starting = (this.starts.get(provider) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const entry = await this.entry(provider, true);
        const existing = this.operations.get(entry.key);
        if (
          existing &&
          (existing.controller.signal.aborted ||
            (options.reauthorize === true && entry.state.status !== "authorizing"))
        )
          await existing.done;
        for (const [key, operation] of this.operations)
          if (key !== entry.key && key.includes(`:${provider}:`)) {
            operation.controller.abort();
            await operation.done;
          }
        if (this.disposed) throw new Error("Office integration service has stopped");
        await this.persistSelection(entry);
        this.begin(entry, true, options.reauthorize === true);
        result = structuredClone(entry.state);
      });
    this.starts.set(provider, starting);
    try {
      await starting;
      return result;
    } finally {
      if (this.starts.get(provider) === starting) this.starts.delete(provider);
    }
  }
  async cancel(provider: OfficeProvider): Promise<OfficeIntegrationState> {
    const entry = await this.entry(provider),
      operation = this.operations.get(entry.key);
    if (operation) {
      operation.controller.abort();
      await operation.done;
      const external = officeProviders[provider].externalAuthorization;
      const stamp = external ? await external.stamp(entry.directory) : undefined;
      const configurationChanged = Boolean(stamp && stamp !== operation.authorizationStamp);
      if (operation.credentialsChanged || configurationChanged) this.begin(entry, false);
      else
        this.update(
          entry,
          active(operation.before)
            ? { ...operation.before, ...clearAuthorization }
            : {
                status: entry.runtime ? "needsAuthorization" : "notInstalled",
                ...clearAuthorization,
                lastError: undefined,
              },
        );
    }
    await entry.persist;
    return structuredClone(entry.state);
  }
  async disable(provider: OfficeProvider): Promise<OfficeIntegrationState> {
    const entry = await this.entry(provider),
      operation = this.operations.get(entry.key);
    operation?.controller.abort();
    if (operation) await operation.done;
    this.update(entry, { status: "disabled", ...clearAuthorization, lastError: undefined });
    await entry.persist;
    return structuredClone(entry.state);
  }
  async getEngineBinding(): Promise<OfficeEngineBinding> {
    if (this.disposed) return buildOfficeBinding([]);
    const verified: Array<VerifiedOfficeCommand & { isCurrent(): boolean }> = [];
    for (const provider of officeProviderIds) {
      const entry = await this.entry(provider);
      const { state, runtime } = entry;
      if (!active(state) || !entry.authorized || !runtime || !entry.lastCheckedAt) continue;
      const selectionKey = `${entry.root}:${provider}`;
      const selection = this.selections.get(selectionKey);
      if ((await selection)?.fingerprint !== entry.fingerprint) continue;
      const adapter = officeProviders[provider];
      if (
        adapter.externalAuthorization &&
        (await adapter.externalAuthorization.stamp(entry.directory)) !==
          entry.verifiedAuthorizationStamp
      )
        continue;
      const environment = isolatedOfficeEnvironment(provider, entry.directory);
      const wrapper =
        entry.wrapper ??
        (await writeOfficeWrapper(
          entry.directory,
          provider,
          runtime.executable,
          environment,
          adapter.pinProfile ? entry.profile : undefined,
        ));
      if (entry.state !== state) continue;
      entry.wrapper = wrapper;
      verified.push({
        provider,
        state,
        wrapper,
        skillsDirectory: runtime.skillsDirectory,
        environment,
        isCurrent: () => entry.state === state && this.selections.get(selectionKey) === selection,
      });
    }
    // Reading the next provider can yield while an earlier account is disabled or replaced.
    return buildOfficeBinding(this.disposed ? [] : verified.filter((command) => command.isCurrent()));
  }
  async dispose() {
    this.disposed = true;
    for (const operation of this.operations.values()) operation.controller.abort();
    await Promise.allSettled(this.starts.values());
    const operations = [...this.operations.values()];
    for (const operation of operations) operation.controller.abort();
    await Promise.allSettled(operations.map((operation) => operation.done));
    this.operations.clear();
    const entries = await Promise.allSettled(this.entries.values());
    await Promise.allSettled(
      entries.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value.persist] : [])),
    );
  }
}
export function createOfficeIntegrations(options: OfficeIntegrationsOptions) {
  return new OfficeIntegrations(options);
}
