import { AsyncLocalStorage } from "node:async_hooks";
import type { EmbeddingConfig, LlmConfig, MemmyConfig } from "../config/index.js";
import type { Repositories } from "../storage/repositories.js";
import { newId, stableHash } from "../utils/id.js";
import { accountSpendable } from "./credit-checkpoint.js";

type Config = LlmConfig | EmbeddingConfig;
type Role = "summary" | "evolution" | "embedding";
export type AccountHold = "login" | "balance" | "risk";
type Pause = {
  kind: AccountHold;
  revision: string;
  credential?: string;
  balance?: number;
  ready?: boolean;
  until?: number;
  probe?: boolean;
};
const RISK_WAIT_MS = 10 * 60_000;
const CREDIT_CHECK_MS = 30_000;
const current = new AsyncLocalStorage<{ gate: AccountModelGate; config: Config }>();

export class AccountModelPausedError extends Error {
  constructor(readonly kind: AccountHold) {
    super(`Memory account requests paused (${kind})`);
  }
}

export function accountKey(config: Config): string | undefined {
  const context = config.actualModelContext;
  if (context?.source !== "account") return undefined;
  return "memory.account_gate." + stableHash(context.ownerAccountId || config.apiKey || config.extraHeaders || "local");
}

function credential(config: Config) {
  // Role-specific routing headers can differ even for the same login.
  const auth = Object.entries(config.extraHeaders ?? {}).find(([name]) => name.toLowerCase() === "authorization");
  return stableHash(auth?.[1] ?? config.apiKey ?? config.extraHeaders ?? "local");
}

// Check the active request without reserving a recovery probe or polling the balance.
export function assertAccountSendAllowed() {
  const request = current.getStore();
  request?.gate.assertSendAllowed(request.config);
}

// Checked after concurrency admission, checkpoints and any background delay.
export function beginAccountSend() {
  const request = current.getStore();
  return request?.gate.begin(request.config);
}

/** One durable pause per platform owner, shared by all Memory roles. */
export class AccountModelGate {
  private readonly activeProbes = new Set<string>();
  private readonly nextBalanceCheck = new Map<string, number>();

  constructor(private readonly repos: Repositories, private readonly notify: () => void) {}

  run<T>(config: Config, operation: () => T): T {
    return config.actualModelContext?.source === "account" ? current.run({ gate: this, config }, operation) : operation();
  }

  private read(key: string): Pause | undefined {
    const state = this.repos.runtime.getKv(key)?.value as Pause | undefined;
    return state?.kind ? state : undefined;
  }

  private save(key: string, pause: Pause | { recoveredAt: number }) {
    this.nextBalanceCheck.delete(key);
    this.repos.runtime.setKv(key, pause);
    this.notify();
  }

  private blocked(config: Config, state: Pause): boolean {
    if (this.activeProbes.has(state.revision)) return true;
    if (state.probe || state.kind === "risk") return Date.now() < (state.until ?? 0);
    if (state.kind === "login") return Date.now() < (state.until ?? 0) || credential(config) === state.credential;
    return !state.ready;
  }

  assertSendAllowed(config: Config) {
    const key = accountKey(config);
    const state = key && this.read(key);
    if (state && this.blocked(config, state)) throw new AccountModelPausedError(state.kind);
  }

  // The worker uses this same decision before leasing and when choosing its next wake-up.
  admission(config: MemmyConfig) {
    const held = new Set<Role>();
    let wakeAt = Infinity;
    let probing = false;
    for (const role of ["summary", "evolution", "embedding"] as const) {
      const key = accountKey(config[role]);
      const state = key && this.read(key);
      if (!state) continue;
      if (!this.blocked(config[role], state)) {
        probing = true;
        continue;
      }
      held.add(role);
      if (this.activeProbes.has(state.revision)) continue;
      const due = this.nextBalanceCheck.get(key) ?? state.until;
      if (due !== undefined && (state.kind !== "login" || due > Date.now())) wakeAt = Math.min(wakeAt, due);
    }
    return { held, wakeAt, probing };
  }

  // Only an actual model send consumes the probe. An unused checkpoint, invalid
  // input, or cancelled admission cannot clear the pause. A crash during the
  // probe leaves a bounded wait and never grants the old job another attempt.
  begin(config: Config) {
    const key = accountKey(config)!;
    const previous = this.read(key);
    const probe = previous && this.repos.transaction(() => {
      const state = this.read(key);
      if (!state) return;
      if (this.blocked(config, state)) throw new AccountModelPausedError(state.kind);
      const claim = { ...state, probe: true, revision: newId("probe"), until: Date.now() + RISK_WAIT_MS };
      this.save(key, claim);
      return claim;
    }, "immediate");

    if (probe) this.activeProbes.add(probe.revision);
    return (success: boolean, reason?: AccountHold) => {
      if (probe) this.activeProbes.delete(probe.revision);
      if (!probe && !reason) return;
      const state = this.read(key);
      // Late completions must never release another probe or a newer pause.
      if (probe && state?.revision !== probe.revision) return;
      if (probe && success) {
        this.save(key, { recoveredAt: Date.now() });
        return;
      }
      if (!probe && state && (state.kind === reason || state.probe || state.kind === "risk" ||
        (state.kind === "login" && reason === "balance"))) return;
      const kind = reason ?? probe?.kind;
      if (!kind) return;
      const revision = newId("pause");
      // A different error on a risk probe adds its own recovery condition,
      // but must not shorten the ten-minute hold measured from the failure.
      const retryAt = probe?.kind === "risk" ? Date.now() + RISK_WAIT_MS : undefined;
      if (kind === "login" && reason === "login") {
        this.save(key, { kind, revision, credential: credential(config), until: retryAt });
      } else if (kind === "balance" && reason === "balance") {
        this.save(key, { kind, revision, balance: probe?.balance, until: retryAt ?? Date.now() + CREDIT_CHECK_MS });
      } else {
        this.save(key, { kind: "risk", revision, until: Date.now() + RISK_WAIT_MS });
      }
    };
  }

  /** A constantly positive but insufficient balance must not restart every job. */
  async checkBalances(config: MemmyConfig): Promise<void> {
    const checked = new Set<string>();
    for (const model of [config.summary, config.evolution, config.embedding]) {
      const key = accountKey(model);
      if (!key || checked.has(key)) continue;
      checked.add(key);
      const state = this.read(key);
      if (state?.kind !== "balance" || state.probe || state.ready ||
          (this.nextBalanceCheck.get(key) ?? state.until ?? 0) > Date.now()) continue;
      // Keep the polling clock in memory. An unchanged balance should not
      // dirty SQLite or wake the scheduler on every tick.
      this.nextBalanceCheck.set(key, Date.now() + CREDIT_CHECK_MS);
      const balance = await accountSpendable(model);
      if (this.read(key)?.revision !== state.revision || balance === undefined || balance === state.balance) continue;
      const ready = balance > (state.balance ?? 0);
      this.save(key, { ...state, balance, ready, until: ready ? undefined : Date.now() + CREDIT_CHECK_MS });
    }
  }

  async canResume(config: Config): Promise<boolean> {
    const key = accountKey(config);
    if (!key) return true;
    const state = this.read(key);
    return state ? !this.blocked(config, state) : (await accountSpendable(config) ?? 0) > 0;
  }
}
