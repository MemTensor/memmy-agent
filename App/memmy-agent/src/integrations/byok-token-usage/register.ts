import { LegacyHistorySummaryUsage } from "./history-summary-usage.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HttpByokTokenUsageClient } from "./client.js";
import { ByokTokenUsageHook } from "./hook.js";
import { ByokTokenUsageRecorder } from "./recorder.js";
import type { ByokTokenUsageClient, ByokTokenUsageInstallOptions, ByokTokenUsageRuntimeConfig } from "./types.js";

export type ByokTokenUsageIntegration = {
  enabled: boolean;
  client?: ByokTokenUsageClient;
  hook?: ByokTokenUsageHook;
};

export function installByokTokenUsage(
  _config: unknown,
  options: ByokTokenUsageInstallOptions = {},
): ByokTokenUsageIntegration {
  const env = options.env ?? process.env;
  if (isTestRuntime(env)) return { enabled: false };

  const runtimeConfigPath = resolveRuntimeConfigPath(options);
  const client = new HttpByokTokenUsageClient({
    runtimeConfigProvider: () => readRuntimeConfig(runtimeConfigPath),
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });
  const hook = new ByokTokenUsageHook({ client });
  if (Array.isArray(options.hooks)) options.hooks.push(hook);
  return { enabled: true, client, hook };
}

export function createByokTokenUsageRecorder(
  _config: unknown,
  options: ByokTokenUsageInstallOptions = {},
): ByokTokenUsageRecorder {
  return new ByokTokenUsageRecorder({ client: createByokTokenUsageClient(options) });
}

/** Resolve the current Desktop runtime lazily, including profile relocations. */
export function createByokTokenUsageClient(options: ByokTokenUsageInstallOptions = {}): HttpByokTokenUsageClient {
  const runtimeConfigPath = resolveRuntimeConfigPath(options);
  return new HttpByokTokenUsageClient({
    runtimeConfigProvider: () => readRuntimeConfig(runtimeConfigPath),
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });
}

/** Retry only receipts already recorded by older CH versions. */
export function legacyHistoryUsageRecovery(options: ByokTokenUsageInstallOptions = {}): () => void {
  const file = path.join(path.dirname(resolveRuntimeConfigPath(options)), "history-summary-usage", "outbox.json");
  const usage = new LegacyHistorySummaryUsage(file, createByokTokenUsageClient(options));
  let complete = false;
  return () => {
    if (!complete) void usage.flush().then(() => { complete = true; }, () => { /* Retry at the next maintenance pass. */ });
  };
}

function isTestRuntime(env: Record<string, string | undefined>): boolean {
  return env.NODE_ENV === "test" || Boolean(env.VITEST_WORKER_ID);
}

function resolveRuntimeConfigPath(options: ByokTokenUsageInstallOptions): string {
  if (options.runtimeConfigPath) return options.runtimeConfigPath;
  const env = options.env ?? process.env;
  const memmyHome = env.MEMMY_HOME?.trim()
    || path.join(options.homeDir ?? os.homedir(), ".memmy");
  return path.join(memmyHome, "runtime.json");
}

function readRuntimeConfig(filePath: string): ByokTokenUsageRuntimeConfig | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const baseUrl = stringOrNull(record.baseUrl);
    const localToken = stringOrNull(record.localToken);
    if (!baseUrl || !localToken) return null;
    return { baseUrl, localToken };
  } catch {
    return null;
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
