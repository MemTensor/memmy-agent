import {
  mutateRuntimeConfig,
  mutateRuntimeConfigLockHeld,
  type RuntimeConfigDocument,
} from "../../runtime-config-writer.js";
import {
  MigrationError,
  type AgentWorkspaceMigrationContext,
  type MigrationDefinition,
  type MigrationResult,
} from "../../types.js";

const MIGRATION_ID = "v1.2.9/0001-upgrade-subagent-concurrency";
const LEGACY_SUBAGENT_CONCURRENCY = 1;
const SUBAGENT_CONCURRENCY = 5;

function isObject(value: unknown): value is RuntimeConfigDocument {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upgradeSubagentConcurrency(config: RuntimeConfigDocument): void {
  const agents = isObject(config.agents) ? config.agents : null;
  const defaults = agents && isObject(agents.defaults) ? agents.defaults : null;
  if (defaults?.maxConcurrentSubagents === LEGACY_SUBAGENT_CONCURRENCY) {
    defaults.maxConcurrentSubagents = SUBAGENT_CONCURRENCY;
  }
}

function wrapError(error: unknown): never {
  if (error instanceof MigrationError) {
    throw new MigrationError(error.code, error.message, {
      migrationId: MIGRATION_ID,
      scope: "runtime-config",
      cause: error.cause,
    });
  }
  throw new MigrationError("migration_config_invalid", "Unable to upgrade subagent concurrency", {
    migrationId: MIGRATION_ID,
    scope: "runtime-config",
    cause: error,
  });
}

async function runSubagentConcurrencyMigration(
  context: AgentWorkspaceMigrationContext,
): Promise<MigrationResult> {
  try {
    const options = { createIfMissing: false as const };
    const result = context.runtimeConfigLock
      ? await mutateRuntimeConfigLockHeld(context.runtimeConfigLock, upgradeSubagentConcurrency, options)
      : await mutateRuntimeConfig(context.runtimeConfigFile, upgradeSubagentConcurrency, options);
    if (!result.sourceExists) {
      return { scanned: 0, changed: 0, ignored: 0, deferred: true };
    }
    return result.changed
      ? { scanned: 1, changed: 1, ignored: 0 }
      : { scanned: 1, changed: 0, ignored: 1 };
  } catch (error) {
    wrapError(error);
  }
}

export const upgradeSubagentConcurrencyV129: MigrationDefinition = {
  id: MIGRATION_ID,
  introducedIn: "1.2.9",
  scope: "runtime-config",
  description: "Upgrade the legacy single-subagent limit to five children per parent session",
  up: runSubagentConcurrencyMigration,
};
