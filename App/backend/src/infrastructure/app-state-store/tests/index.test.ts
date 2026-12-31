import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { INSTALLATION_SCAN_SCOPE_UUID } from "../../installation-scan-scope.js";
import { LOCAL_BYOK_ACCOUNT_UUID } from "../account-context.js";
import { createAppStateStore, runMigrations, type AppStateStore } from "../index.js";
import { captureLegacyAppState } from "../legacy-state-migration.js";
import { createSqliteSecretStore } from "../secret-store.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

function readHistoricalModelConfig(store: AppStateStore): Record<string, unknown> {
  const row = store.db.prepare(
    "SELECT * FROM account_model_config WHERE uuid = ?"
  ).get(LOCAL_BYOK_ACCOUNT_UUID) as Record<string, unknown> | undefined;
  if (!row) throw new Error("historical local BYOK model row is missing");
  const secret = (ref: unknown) => typeof ref === "string" ? store.secretStore.get(ref) : null;
  const primaryKey = secret(row.api_key_ref);
  const embeddingKey = secret(row.embedding_api_key_ref);
  const memoryKey = secret(row.memory_api_key_ref) ?? primaryKey;
  const skillKey = secret(row.skill_api_key_ref) ?? primaryKey;
  const asrKey = secret(row.asr_api_key_ref);
  const imageKey = secret(row.image_api_key_ref);
  const masked = (value: string | null) => value ? "••••" : "";
  return {
    provider: row.provider,
    baseUrl: row.base_url,
    modelId: row.model_id,
    hasApiKey: Boolean(primaryKey),
    apiKeyMasked: masked(primaryKey),
    embedding: row.embedding_mode === "custom"
      ? {
          mode: "custom",
          baseUrl: row.embedding_base_url,
          modelId: row.embedding_model_id,
          hasApiKey: Boolean(embeddingKey),
          apiKeyMasked: masked(embeddingKey)
        }
      : { mode: "local", baseUrl: null, modelId: null, hasApiKey: false, apiKeyMasked: "" },
    memmyMemory: {
      summary: {
        provider: row.memory_provider ?? row.provider,
        baseUrl: row.memory_base_url ?? row.base_url,
        modelId: row.memory_model_id ?? row.model_id,
        hasApiKey: Boolean(memoryKey),
        apiKeyMasked: masked(memoryKey)
      },
      evolution: {
        provider: row.skill_provider ?? row.provider,
        baseUrl: row.skill_base_url ?? row.base_url,
        modelId: row.skill_model_id ?? row.model_id,
        hasApiKey: Boolean(skillKey),
        apiKeyMasked: masked(skillKey)
      }
    },
    asr: {
      provider: row.asr_provider,
      baseUrl: row.asr_base_url,
      modelId: row.asr_model_id,
      hasApiKey: Boolean(asrKey),
      apiKeyMasked: masked(asrKey)
    },
    imageGen: row.image_provider && row.image_base_url && row.image_model_id
      ? {
          provider: row.image_provider,
          baseUrl: row.image_base_url,
          modelId: row.image_model_id,
          hasApiKey: Boolean(imageKey),
          apiKeyMasked: masked(imageKey)
        }
      : null,
    updatedAt: row.updated_at
  };
}

function readHistoricalModelSecret(
  store: AppStateStore,
  target: "primary" | "embedding"
): string | null {
  const column = target === "primary" ? "api_key_ref" : "embedding_api_key_ref";
  const row = store.db.prepare(
    `SELECT ${column} AS ref FROM account_model_config WHERE uuid = ?`
  ).get(LOCAL_BYOK_ACCOUNT_UUID) as { ref?: string | null } | undefined;
  return row?.ref ? store.secretStore.get(row.ref) : null;
}

function ensureHistoricalModelRow(db: DatabaseSync): void {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT OR IGNORE INTO cloud_accounts (uuid, created_at, updated_at) VALUES (?, ?, ?)"
  ).run(LOCAL_BYOK_ACCOUNT_UUID, now, now);
  db.prepare(
    `INSERT OR IGNORE INTO account_model_config (
       uuid, provider, base_url, model_id, embedding_mode, created_at, updated_at
     ) VALUES (?, 'openai_compatible', 'https://api.openai.com/v1', '', 'local', ?, ?)`
  ).run(LOCAL_BYOK_ACCOUNT_UUID, now, now);
}

describe("app state store migrations", () => {
  it("creates initial tables and seed rows idempotently", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const expectedMigrations = [
      new URL("../migrations/", import.meta.url),
      new URL("../../agent-source-store/migrations/", import.meta.url),
      new URL("../../idempotency-store/migrations/", import.meta.url)
    ].flatMap((dir) => readdirSync(dir).filter((name) => name.endsWith(".sql"))).sort();

    const firstStore = createAppStateStore({ databasePath });
    const onboarding = firstStore.repositories.bootstrap.getOnboardingState();
    const firstMigrations = getAppliedMigrationNames(firstStore.db);
    firstStore.close();

    const secondStore = createAppStateStore({ databasePath });
    const secondMigrations = getAppliedMigrationNames(secondStore.db);
    const projectBodyCache = secondStore.db.prepare("SELECT name FROM sqlite_schema WHERE name = ?").get("project_memory_cache");
    const settings = secondStore.repositories.bootstrap.getAppSettings();
    const agentSources = secondStore.repositories.agentSources.listSources();
    const pluginColumns = secondStore.db.prepare("PRAGMA table_info(installed_plugins)").all().map(row => row.name);
    secondStore.close();

    expect(onboarding).toMatchObject({
      completed: false,
      currentStep: "scan_permission_required",
      scanPermission: "unset",
      firstEncounterReportStatus: "pending"
    });
    expect(settings.userMode).toBe("unset");
    expect(settings.menuBarIconEnabled).toBe(true);
    expect(settings.stopMemoryServiceOnExit).toBe(false);
    expect(agentSources).toEqual([]);
    expect(firstMigrations).toEqual(expectedMigrations);
    expect(secondMigrations).toEqual(firstMigrations);
    expect(projectBodyCache).toBeUndefined();
    expect(pluginColumns).toEqual(expect.arrayContaining(["native_execution_allowed", "registry_origin", "desired_enabled"]));
  });

  it("preserves the authenticated account when upgrading the legacy 0007 database", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const secretSeedPath = join(tempDir, "secret-seed.sqlite");
    const legacyCloudUuidRef = "account-session:default:cloud-uuid";

    const [encryptedCloudUuid] = createEncryptedSecretFixtures(secretSeedPath, [
      { ref: legacyCloudUuidRef, value: "legacy-cloud-login-uuid" }
    ]);

    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = ?,
        email = ?,
        nickname = ?,
        plan_type = ?,
        has_finished_guide = ?,
        region = ?,
        registered_at = ?,
        raw_profile_json = ?,
        cloud_uuid_ref = ?,
        updated_at = ?
      WHERE id = 'default'`
    ).run(
      "legacy-user-1",
      "legacy@example.com",
      "Legacy User",
      "free",
      1,
      "CN",
      "2026-06-01T10:00:00.000Z",
      JSON.stringify({ userId: "legacy-user-1", userName: "Legacy User" }),
      legacyCloudUuidRef,
      "2026-07-21T10:00:00.000Z"
    );
    insertLegacySecretFixtures(legacyDb, [encryptedCloudUuid]);
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        has_accepted_terms = 1,
        scan_permission = 'scan_only',
        improvement_program = 'accepted',
        completed_at = '2026-06-01T10:30:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE token_usage_cache SET
        plan_name = 'free',
        total_tokens = 40000000,
        used_tokens = 36191554,
        remaining_tokens = 3808446,
        last_synced_at = '2026-07-22T02:22:51.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-model.example/v1',
        model_id = 'deepseek-chat',
        embedding_mode = 'separate',
        embedding_base_url = 'https://legacy-embedding.example/v1',
        embedding_model_id = 'legacy-embedding'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `INSERT INTO agent_sources (
        source_id,
        display_name,
        data_path,
        builtin,
        status,
        last_scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run("legacy-source", "Legacy Source", "/legacy/source", 1, "skill_installed", "2026-07-21T11:00:00.000Z");
    legacyDb.prepare(
      "INSERT INTO ingestion_seen (dedup_key, source_id, created_at) VALUES (?, ?, ?)"
    ).run("legacy-message", "legacy-source", "2026-07-21T11:01:00.000Z");
    legacyDb.prepare(
      `INSERT INTO idempotency_keys (
        adapter_id,
        request_id,
        body_hash,
        response_json,
        status_code,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run("legacy-adapter", "legacy-request", "legacy-hash", "{\"ok\":true}", 200, "2026-07-21T11:02:00.000Z");
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const upgradedSession = upgradedStore.repositories.accountSession.get();
    const upgradedCloudUuid = upgradedStore.repositories.accountSession.getCloudUuid();
    const upgradedTokenUsage = upgradedStore.repositories.bootstrap.getTokenUsage();
    const upgradedOnboarding = upgradedStore.repositories.bootstrap.getOnboardingState();
    const upgradedPrivacy = upgradedStore.repositories.bootstrap.getPrivacySettings();
    const upgradedModelConfig = upgradedStore.db
      .prepare("SELECT provider, base_url, model_id, embedding_mode, embedding_model_id FROM account_model_config WHERE uuid = ?")
      .get("legacy-user-1");
    const upgradedAgentSource = upgradedStore.db
      .prepare("SELECT display_name, status, last_scanned_at FROM account_agent_sources WHERE uuid = ? AND source_id = ?")
      .get("local-agent-sources", "legacy-source");
    const upgradedIngestionSeen = upgradedStore.db
      .prepare("SELECT source_id FROM account_ingestion_seen WHERE uuid = ? AND dedup_key = ?")
      .get("local-agent-sources", "legacy-message");
    const upgradedIdempotency = upgradedStore.repositories.idempotency.lookup("legacy-adapter", "legacy-request");
    const upgradedActiveUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    upgradedStore.close();

    expect(upgradedSession).toMatchObject({
      authenticated: true,
      profile: {
        userId: "legacy-user-1",
        email: "legacy@example.com",
        nickname: "Legacy User"
      }
    });
    expect(upgradedCloudUuid).toBe("legacy-cloud-login-uuid");
    expect(upgradedActiveUuid.active_uuid).toBe("legacy-user-1");
    expect(upgradedTokenUsage).toMatchObject({
      planName: "free",
      totalTokens: 40000000,
      usedTokens: 36191554,
      remainingTokens: 3808446
    });
    expect(upgradedOnboarding).toMatchObject({
      completed: true,
      currentStep: "completed",
      scanPermission: "scan_only",
      improvementProgram: "accepted"
    });
    expect(upgradedPrivacy).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(upgradedModelConfig).toEqual({
      provider: "deepseek",
      base_url: "https://legacy-model.example/v1",
      model_id: "deepseek-chat",
      embedding_mode: "custom",
      embedding_model_id: "legacy-embedding"
    });
    expect(upgradedAgentSource).toEqual({
      display_name: "Legacy Source",
      status: "skill_installed",
      last_scanned_at: "2026-07-21T11:00:00.000Z"
    });
    expect(upgradedIngestionSeen).toEqual({ source_id: "legacy-source" });
    expect(upgradedIdempotency).toEqual({
      bodyHash: "legacy-hash",
      responseJson: "{\"ok\":true}",
      statusCode: 200,
      createdAt: "2026-07-21T11:02:00.000Z"
    });

    const reopenedStore = createAppStateStore({ databasePath });
    expect(reopenedStore.repositories.accountSession.get()).toMatchObject({
      authenticated: true,
      profile: { userId: "legacy-user-1" }
    });
    expect(reopenedStore.repositories.accountSession.getCloudUuid()).toBe("legacy-cloud-login-uuid");
    expect(reopenedStore.repositories.bootstrap.getTokenUsage()).toMatchObject({
      planName: "free",
      totalTokens: 40000000,
      usedTokens: 36191554,
      remainingTokens: 3808446,
      lastSyncedAt: "2026-07-22T02:22:51.000Z"
    });
    expect(reopenedStore.repositories.agentSources.listSources()).toEqual([
      {
        sourceId: "legacy-source",
        displayName: "Legacy Source",
        dataPath: "/legacy/source",
        builtin: true,
        status: "skill_installed",
        messageCount: 1,
        lastScannedAt: "2026-07-21T11:00:00.000Z"
      }
    ]);
    expect(reopenedStore.repositories.agentSources.hasSeen("legacy-message")).toBe(true);
    expect(reopenedStore.repositories.idempotency.lookup("legacy-adapter", "legacy-request")).toEqual({
      bodyHash: "legacy-hash",
      responseJson: "{\"ok\":true}",
      statusCode: 200,
      createdAt: "2026-07-21T11:02:00.000Z"
    });
    reopenedStore.close();
  });

  it("preserves legacy BYOK config and secrets in the local scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const secretSeedPath = join(tempDir, "secret-seed.sqlite");
    const legacyModelRef = "model:default:api-key";
    const legacyEmbeddingRef = "model:default:embedding-api-key";
    const secretFixtures = createEncryptedSecretFixtures(secretSeedPath, [
      { ref: legacyModelRef, value: "primary-fixture-value" },
      { ref: legacyEmbeddingRef, value: "embedding-fixture-value" }
    ]);

    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'byok' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = 'stale-cloud-user',
        nickname = 'Stale Cloud User'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        completed_at = '2026-07-20T10:00:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-byok.example/v1',
        model_id = 'deepseek-chat',
        api_key_ref = ?,
        embedding_mode = 'separate',
        embedding_base_url = 'https://legacy-embedding.example/v1',
        embedding_model_id = 'legacy-embedding',
        embedding_api_key_ref = ?
      WHERE id = 'default'`
    ).run(legacyModelRef, legacyEmbeddingRef);
    insertLegacySecretFixtures(legacyDb, secretFixtures);
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const upgradedSettings = upgradedStore.repositories.bootstrap.getAppSettings();
    const upgradedOnboarding = upgradedStore.repositories.bootstrap.getOnboardingState();
    const upgradedPrivacy = upgradedStore.repositories.bootstrap.getPrivacySettings();
    const upgradedModel = readHistoricalModelConfig(upgradedStore);
    const upgradedActiveUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    const upgradedModelRow = upgradedStore.db
      .prepare(
        `SELECT uuid, api_key_ref, embedding_api_key_ref
         FROM account_model_config
         WHERE uuid = ?`
      )
      .get(LOCAL_BYOK_ACCOUNT_UUID);
    const upgradedSecretRows = upgradedStore.db
      .prepare(
        `SELECT ref, uuid, purpose
         FROM secret_store
         WHERE ref IN (?, ?)
         ORDER BY purpose ASC`
      )
      .all(
        `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
        `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`
      );

    expect(upgradedSettings.userMode).toBe("byok");
    expect(upgradedActiveUuid.active_uuid).toBeNull();
    expect(upgradedOnboarding).toMatchObject({ completed: true, currentStep: "completed" });
    expect(upgradedPrivacy).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(upgradedModel).toMatchObject({
      provider: "deepseek",
      baseUrl: "https://legacy-byok.example/v1",
      modelId: "deepseek-chat",
      hasApiKey: true,
      embedding: {
        mode: "custom",
        baseUrl: "https://legacy-embedding.example/v1",
        modelId: "legacy-embedding",
        hasApiKey: true
      }
    });
    expect(readHistoricalModelSecret(upgradedStore, "primary")).toBe(
      "primary-fixture-value"
    );
    expect(readHistoricalModelSecret(upgradedStore, "embedding")).toBe(
      "embedding-fixture-value"
    );
    expect(upgradedModelRow).toEqual({
      uuid: LOCAL_BYOK_ACCOUNT_UUID,
      api_key_ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
      embedding_api_key_ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`
    });
    expect(upgradedSecretRows).toEqual([
      {
        ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`,
        uuid: LOCAL_BYOK_ACCOUNT_UUID,
        purpose: "embedding_api_key"
      },
      {
        ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
        uuid: LOCAL_BYOK_ACCOUNT_UUID,
        purpose: "model_api_key"
      }
    ]);
    upgradedStore.close();

    const reopenedStore = createAppStateStore({ databasePath });
    expect(reopenedStore.repositories.bootstrap.getAppSettings().userMode).toBe("byok");
    expect(reopenedStore.repositories.bootstrap.getOnboardingState()).toMatchObject({
      completed: true,
      currentStep: "completed"
    });
    expect(reopenedStore.repositories.bootstrap.getPrivacySettings()).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(readHistoricalModelConfig(reopenedStore)).toMatchObject({
      provider: "deepseek",
      modelId: "deepseek-chat",
      hasApiKey: true,
      embedding: { mode: "custom", modelId: "legacy-embedding", hasApiKey: true }
    });
    expect(readHistoricalModelSecret(reopenedStore, "primary")).toBe(
      "primary-fixture-value"
    );
    expect(readHistoricalModelSecret(reopenedStore, "embedding")).toBe(
      "embedding-fixture-value"
    );
    reopenedStore.close();
  });

  it("preserves logged-out legacy singleton state in the local fallback scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        completed_at = '2026-07-20T11:00:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-logged-out.example/v1',
        model_id = 'deepseek-chat'
      WHERE id = 'default'`
    ).run();
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const activeUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    const modelRow = upgradedStore.db
      .prepare("SELECT uuid FROM account_model_config WHERE uuid = ?")
      .get(LOCAL_BYOK_ACCOUNT_UUID);

    expect(upgradedStore.repositories.accountSession.get()).toEqual({ authenticated: false });
    expect(activeUuid.active_uuid).toBeNull();
    expect(upgradedStore.repositories.bootstrap.getOnboardingState()).toMatchObject({
      completed: true,
      currentStep: "completed"
    });
    expect(upgradedStore.repositories.bootstrap.getPrivacySettings()).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(readHistoricalModelConfig(upgradedStore)).toMatchObject({
      provider: "deepseek",
      baseUrl: "https://legacy-logged-out.example/v1",
      modelId: "deepseek-chat"
    });
    expect(modelRow).toEqual({ uuid: LOCAL_BYOK_ACCOUNT_UUID });
    upgradedStore.close();
  });

  it("resumes legacy restoration from the durable snapshot after SQL migrations", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = 'interrupted-user',
        nickname = 'Interrupted User'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `INSERT INTO idempotency_keys (
        adapter_id,
        request_id,
        body_hash,
        response_json,
        status_code,
        created_at
      ) VALUES ('interrupted-adapter', 'interrupted-request', 'hash', '{}', 201, ?)`
    ).run("2026-07-21T12:00:00.000Z");

    expect(captureLegacyAppState(legacyDb)).not.toBeNull();
    runMigrations(legacyDb);
    expect(
      legacyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("_legacy_app_state_snapshot")
    ).toBeDefined();
    legacyDb.close();

    const resumedStore = createAppStateStore({ databasePath });
    expect(resumedStore.repositories.accountSession.get()).toMatchObject({
      authenticated: true,
      profile: { userId: "interrupted-user", nickname: "Interrupted User" }
    });
    expect(
      resumedStore.repositories.idempotency.lookup("interrupted-adapter", "interrupted-request")
    ).toEqual({
      bodyHash: "hash",
      responseJson: "{}",
      statusCode: 201,
      createdAt: "2026-07-21T12:00:00.000Z"
    });
    expect(
      resumedStore.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("_legacy_app_state_snapshot")
    ).toBeUndefined();
    resumedStore.close();
  });

  it("preserves the authenticated account when upgrading the legacy 0007 database", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const secretSeedPath = join(tempDir, "secret-seed.sqlite");
    const legacyCloudUuidRef = "account-session:default:cloud-uuid";

    const [encryptedCloudUuid] = createEncryptedSecretFixtures(secretSeedPath, [
      { ref: legacyCloudUuidRef, value: "legacy-cloud-login-uuid" }
    ]);

    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = ?,
        email = ?,
        nickname = ?,
        plan_type = ?,
        has_finished_guide = ?,
        region = ?,
        registered_at = ?,
        raw_profile_json = ?,
        cloud_uuid_ref = ?,
        updated_at = ?
      WHERE id = 'default'`
    ).run(
      "legacy-user-1",
      "legacy@example.com",
      "Legacy User",
      "free",
      1,
      "CN",
      "2026-06-01T10:00:00.000Z",
      JSON.stringify({ userId: "legacy-user-1", userName: "Legacy User" }),
      legacyCloudUuidRef,
      "2026-07-21T10:00:00.000Z"
    );
    insertLegacySecretFixtures(legacyDb, [encryptedCloudUuid]);
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        has_accepted_terms = 1,
        scan_permission = 'scan_only',
        improvement_program = 'accepted',
        completed_at = '2026-06-01T10:30:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE token_usage_cache SET
        plan_name = 'free',
        total_tokens = 40000000,
        used_tokens = 36191554,
        remaining_tokens = 3808446,
        last_synced_at = '2026-07-22T02:22:51.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-model.example/v1',
        model_id = 'deepseek-chat',
        embedding_mode = 'separate',
        embedding_base_url = 'https://legacy-embedding.example/v1',
        embedding_model_id = 'legacy-embedding'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `INSERT INTO agent_sources (
        source_id,
        display_name,
        data_path,
        builtin,
        status,
        last_scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run("legacy-source", "Legacy Source", "/legacy/source", 1, "skill_installed", "2026-07-21T11:00:00.000Z");
    legacyDb.prepare(
      "INSERT INTO ingestion_seen (dedup_key, source_id, created_at) VALUES (?, ?, ?)"
    ).run("legacy-message", "legacy-source", "2026-07-21T11:01:00.000Z");
    legacyDb.prepare(
      `INSERT INTO idempotency_keys (
        adapter_id,
        request_id,
        body_hash,
        response_json,
        status_code,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run("legacy-adapter", "legacy-request", "legacy-hash", "{\"ok\":true}", 200, "2026-07-21T11:02:00.000Z");
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const upgradedSession = upgradedStore.repositories.accountSession.get();
    const upgradedCloudUuid = upgradedStore.repositories.accountSession.getCloudUuid();
    const upgradedTokenUsage = upgradedStore.repositories.bootstrap.getTokenUsage();
    const upgradedOnboarding = upgradedStore.repositories.bootstrap.getOnboardingState();
    const upgradedPrivacy = upgradedStore.repositories.bootstrap.getPrivacySettings();
    const upgradedModelConfig = upgradedStore.db
      .prepare("SELECT provider, base_url, model_id, embedding_mode, embedding_model_id FROM account_model_config WHERE uuid = ?")
      .get("legacy-user-1");
    const upgradedAgentSource = upgradedStore.db
      .prepare("SELECT display_name, status, last_scanned_at FROM account_agent_sources WHERE uuid = ? AND source_id = ?")
      .get("local-agent-sources", "legacy-source");
    const upgradedIngestionSeen = upgradedStore.db
      .prepare("SELECT source_id FROM account_ingestion_seen WHERE uuid = ? AND dedup_key = ?")
      .get("local-agent-sources", "legacy-message");
    const upgradedIdempotency = upgradedStore.repositories.idempotency.lookup("legacy-adapter", "legacy-request");
    const upgradedActiveUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    upgradedStore.close();

    expect(upgradedSession).toMatchObject({
      authenticated: true,
      profile: {
        userId: "legacy-user-1",
        email: "legacy@example.com",
        nickname: "Legacy User"
      }
    });
    expect(upgradedCloudUuid).toBe("legacy-cloud-login-uuid");
    expect(upgradedActiveUuid.active_uuid).toBe("legacy-user-1");
    expect(upgradedTokenUsage).toMatchObject({
      planName: "free",
      totalTokens: 40000000,
      usedTokens: 36191554,
      remainingTokens: 3808446
    });
    expect(upgradedOnboarding).toMatchObject({
      completed: true,
      currentStep: "completed",
      scanPermission: "scan_only",
      improvementProgram: "accepted"
    });
    expect(upgradedPrivacy).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(upgradedModelConfig).toEqual({
      provider: "deepseek",
      base_url: "https://legacy-model.example/v1",
      model_id: "deepseek-chat",
      embedding_mode: "custom",
      embedding_model_id: "legacy-embedding"
    });
    expect(upgradedAgentSource).toEqual({
      display_name: "Legacy Source",
      status: "skill_installed",
      last_scanned_at: "2026-07-21T11:00:00.000Z"
    });
    expect(upgradedIngestionSeen).toEqual({ source_id: "legacy-source" });
    expect(upgradedIdempotency).toEqual({
      bodyHash: "legacy-hash",
      responseJson: "{\"ok\":true}",
      statusCode: 200,
      createdAt: "2026-07-21T11:02:00.000Z"
    });

    const reopenedStore = createAppStateStore({ databasePath });
    expect(reopenedStore.repositories.accountSession.get()).toMatchObject({
      authenticated: true,
      profile: { userId: "legacy-user-1" }
    });
    expect(reopenedStore.repositories.accountSession.getCloudUuid()).toBe("legacy-cloud-login-uuid");
    expect(reopenedStore.repositories.bootstrap.getTokenUsage()).toMatchObject({
      planName: "free",
      totalTokens: 40000000,
      usedTokens: 36191554,
      remainingTokens: 3808446,
      lastSyncedAt: "2026-07-22T02:22:51.000Z"
    });
    expect(reopenedStore.repositories.agentSources.listSources()).toEqual([
      {
        sourceId: "legacy-source",
        displayName: "Legacy Source",
        dataPath: "/legacy/source",
        builtin: true,
        status: "skill_installed",
        messageCount: 1,
        lastScannedAt: "2026-07-21T11:00:00.000Z"
      }
    ]);
    expect(reopenedStore.repositories.agentSources.hasSeen("legacy-message")).toBe(true);
    expect(reopenedStore.repositories.idempotency.lookup("legacy-adapter", "legacy-request")).toEqual({
      bodyHash: "legacy-hash",
      responseJson: "{\"ok\":true}",
      statusCode: 200,
      createdAt: "2026-07-21T11:02:00.000Z"
    });
    reopenedStore.close();
  });

  it("preserves legacy BYOK config and secrets in the local scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const secretSeedPath = join(tempDir, "secret-seed.sqlite");
    const legacyModelRef = "model:default:api-key";
    const legacyEmbeddingRef = "model:default:embedding-api-key";
    const secretFixtures = createEncryptedSecretFixtures(secretSeedPath, [
      { ref: legacyModelRef, value: "primary-fixture-value" },
      { ref: legacyEmbeddingRef, value: "embedding-fixture-value" }
    ]);

    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'byok' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = 'stale-cloud-user',
        nickname = 'Stale Cloud User'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        completed_at = '2026-07-20T10:00:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-byok.example/v1',
        model_id = 'deepseek-chat',
        api_key_ref = ?,
        embedding_mode = 'separate',
        embedding_base_url = 'https://legacy-embedding.example/v1',
        embedding_model_id = 'legacy-embedding',
        embedding_api_key_ref = ?
      WHERE id = 'default'`
    ).run(legacyModelRef, legacyEmbeddingRef);
    insertLegacySecretFixtures(legacyDb, secretFixtures);
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const upgradedSettings = upgradedStore.repositories.bootstrap.getAppSettings();
    const upgradedOnboarding = upgradedStore.repositories.bootstrap.getOnboardingState();
    const upgradedPrivacy = upgradedStore.repositories.bootstrap.getPrivacySettings();
    const upgradedModel = readHistoricalModelConfig(upgradedStore);
    const upgradedActiveUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    const upgradedModelRow = upgradedStore.db
      .prepare(
        `SELECT uuid, api_key_ref, embedding_api_key_ref
         FROM account_model_config
         WHERE uuid = ?`
      )
      .get(LOCAL_BYOK_ACCOUNT_UUID);
    const upgradedSecretRows = upgradedStore.db
      .prepare(
        `SELECT ref, uuid, purpose
         FROM secret_store
         WHERE ref IN (?, ?)
         ORDER BY purpose ASC`
      )
      .all(
        `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
        `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`
      );

    expect(upgradedSettings.userMode).toBe("byok");
    expect(upgradedActiveUuid.active_uuid).toBeNull();
    expect(upgradedOnboarding).toMatchObject({ completed: true, currentStep: "completed" });
    expect(upgradedPrivacy).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(upgradedModel).toMatchObject({
      provider: "deepseek",
      baseUrl: "https://legacy-byok.example/v1",
      modelId: "deepseek-chat",
      hasApiKey: true,
      embedding: {
        mode: "custom",
        baseUrl: "https://legacy-embedding.example/v1",
        modelId: "legacy-embedding",
        hasApiKey: true
      }
    });
    expect(readHistoricalModelSecret(upgradedStore, "primary")).toBe(
      "primary-fixture-value"
    );
    expect(readHistoricalModelSecret(upgradedStore, "embedding")).toBe(
      "embedding-fixture-value"
    );
    expect(upgradedModelRow).toEqual({
      uuid: LOCAL_BYOK_ACCOUNT_UUID,
      api_key_ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
      embedding_api_key_ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`
    });
    expect(upgradedSecretRows).toEqual([
      {
        ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`,
        uuid: LOCAL_BYOK_ACCOUNT_UUID,
        purpose: "embedding_api_key"
      },
      {
        ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
        uuid: LOCAL_BYOK_ACCOUNT_UUID,
        purpose: "model_api_key"
      }
    ]);
    upgradedStore.close();

    const reopenedStore = createAppStateStore({ databasePath });
    expect(reopenedStore.repositories.bootstrap.getAppSettings().userMode).toBe("byok");
    expect(reopenedStore.repositories.bootstrap.getOnboardingState()).toMatchObject({
      completed: true,
      currentStep: "completed"
    });
    expect(reopenedStore.repositories.bootstrap.getPrivacySettings()).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(readHistoricalModelConfig(reopenedStore)).toMatchObject({
      provider: "deepseek",
      modelId: "deepseek-chat",
      hasApiKey: true,
      embedding: { mode: "custom", modelId: "legacy-embedding", hasApiKey: true }
    });
    expect(readHistoricalModelSecret(reopenedStore, "primary")).toBe(
      "primary-fixture-value"
    );
    expect(readHistoricalModelSecret(reopenedStore, "embedding")).toBe(
      "embedding-fixture-value"
    );
    reopenedStore.close();
  });

  it("preserves logged-out legacy singleton state in the local fallback scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        completed_at = '2026-07-20T11:00:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-logged-out.example/v1',
        model_id = 'deepseek-chat'
      WHERE id = 'default'`
    ).run();
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const activeUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    const modelRow = upgradedStore.db
      .prepare("SELECT uuid FROM account_model_config WHERE uuid = ?")
      .get(LOCAL_BYOK_ACCOUNT_UUID);

    expect(upgradedStore.repositories.accountSession.get()).toEqual({ authenticated: false });
    expect(activeUuid.active_uuid).toBeNull();
    expect(upgradedStore.repositories.bootstrap.getOnboardingState()).toMatchObject({
      completed: true,
      currentStep: "completed"
    });
    expect(upgradedStore.repositories.bootstrap.getPrivacySettings()).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(readHistoricalModelConfig(upgradedStore)).toMatchObject({
      provider: "deepseek",
      baseUrl: "https://legacy-logged-out.example/v1",
      modelId: "deepseek-chat"
    });
    expect(modelRow).toEqual({ uuid: LOCAL_BYOK_ACCOUNT_UUID });
    upgradedStore.close();
  });

  it("resumes legacy restoration from the durable snapshot after SQL migrations", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = 'interrupted-user',
        nickname = 'Interrupted User'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `INSERT INTO idempotency_keys (
        adapter_id,
        request_id,
        body_hash,
        response_json,
        status_code,
        created_at
      ) VALUES ('interrupted-adapter', 'interrupted-request', 'hash', '{}', 201, ?)`
    ).run("2026-07-21T12:00:00.000Z");

    expect(captureLegacyAppState(legacyDb)).not.toBeNull();
    runMigrations(legacyDb);
    expect(
      legacyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("_legacy_app_state_snapshot")
    ).toBeDefined();
    legacyDb.close();

    const resumedStore = createAppStateStore({ databasePath });
    expect(resumedStore.repositories.accountSession.get()).toMatchObject({
      authenticated: true,
      profile: { userId: "interrupted-user", nickname: "Interrupted User" }
    });
    expect(
      resumedStore.repositories.idempotency.lookup("interrupted-adapter", "interrupted-request")
    ).toEqual({
      bodyHash: "hash",
      responseJson: "{}",
      statusCode: 201,
      createdAt: "2026-07-21T12:00:00.000Z"
    });
    expect(
      resumedStore.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("_legacy_app_state_snapshot")
    ).toBeUndefined();
    resumedStore.close();
  });

  it("preserves the authenticated account when upgrading the legacy 0007 database", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const secretSeedPath = join(tempDir, "secret-seed.sqlite");
    const legacyCloudUuidRef = "account-session:default:cloud-uuid";

    const [encryptedCloudUuid] = createEncryptedSecretFixtures(secretSeedPath, [
      { ref: legacyCloudUuidRef, value: "legacy-cloud-login-uuid" }
    ]);

    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = ?,
        email = ?,
        nickname = ?,
        plan_type = ?,
        has_finished_guide = ?,
        region = ?,
        registered_at = ?,
        raw_profile_json = ?,
        cloud_uuid_ref = ?,
        updated_at = ?
      WHERE id = 'default'`
    ).run(
      "legacy-user-1",
      "legacy@example.com",
      "Legacy User",
      "free",
      1,
      "CN",
      "2026-06-01T10:00:00.000Z",
      JSON.stringify({ userId: "legacy-user-1", userName: "Legacy User" }),
      legacyCloudUuidRef,
      "2026-07-21T10:00:00.000Z"
    );
    insertLegacySecretFixtures(legacyDb, [encryptedCloudUuid]);
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        has_accepted_terms = 1,
        scan_permission = 'scan_only',
        improvement_program = 'accepted',
        completed_at = '2026-06-01T10:30:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE token_usage_cache SET
        plan_name = 'free',
        total_tokens = 40000000,
        used_tokens = 36191554,
        remaining_tokens = 3808446,
        last_synced_at = '2026-07-22T02:22:51.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-model.example/v1',
        model_id = 'deepseek-chat',
        embedding_mode = 'separate',
        embedding_base_url = 'https://legacy-embedding.example/v1',
        embedding_model_id = 'legacy-embedding'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `INSERT INTO agent_sources (
        source_id,
        display_name,
        data_path,
        builtin,
        status,
        last_scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run("legacy-source", "Legacy Source", "/legacy/source", 1, "skill_installed", "2026-07-21T11:00:00.000Z");
    legacyDb.prepare(
      "INSERT INTO ingestion_seen (dedup_key, source_id, created_at) VALUES (?, ?, ?)"
    ).run("legacy-message", "legacy-source", "2026-07-21T11:01:00.000Z");
    legacyDb.prepare(
      `INSERT INTO idempotency_keys (
        adapter_id,
        request_id,
        body_hash,
        response_json,
        status_code,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run("legacy-adapter", "legacy-request", "legacy-hash", "{\"ok\":true}", 200, "2026-07-21T11:02:00.000Z");
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const upgradedSession = upgradedStore.repositories.accountSession.get();
    const upgradedCloudUuid = upgradedStore.repositories.accountSession.getCloudUuid();
    const upgradedTokenUsage = upgradedStore.repositories.bootstrap.getTokenUsage();
    const upgradedOnboarding = upgradedStore.repositories.bootstrap.getOnboardingState();
    const upgradedPrivacy = upgradedStore.repositories.bootstrap.getPrivacySettings();
    const upgradedModelConfig = upgradedStore.db
      .prepare("SELECT provider, base_url, model_id, embedding_mode, embedding_model_id FROM account_model_config WHERE uuid = ?")
      .get("legacy-user-1");
    const upgradedAgentSource = upgradedStore.db
      .prepare("SELECT display_name, status, last_scanned_at FROM account_agent_sources WHERE uuid = ? AND source_id = ?")
      .get("local-agent-sources", "legacy-source");
    const upgradedIngestionSeen = upgradedStore.db
      .prepare("SELECT source_id FROM account_ingestion_seen WHERE uuid = ? AND dedup_key = ?")
      .get("local-agent-sources", "legacy-message");
    const upgradedIdempotency = upgradedStore.repositories.idempotency.lookup("legacy-adapter", "legacy-request");
    const upgradedActiveUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    upgradedStore.close();

    expect(upgradedSession).toMatchObject({
      authenticated: true,
      profile: {
        userId: "legacy-user-1",
        email: "legacy@example.com",
        nickname: "Legacy User"
      }
    });
    expect(upgradedCloudUuid).toBe("legacy-cloud-login-uuid");
    expect(upgradedActiveUuid.active_uuid).toBe("legacy-user-1");
    expect(upgradedTokenUsage).toMatchObject({
      planName: "free",
      totalTokens: 40000000,
      usedTokens: 36191554,
      remainingTokens: 3808446
    });
    expect(upgradedOnboarding).toMatchObject({
      completed: true,
      currentStep: "completed",
      scanPermission: "scan_only",
      improvementProgram: "accepted"
    });
    expect(upgradedPrivacy).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(upgradedModelConfig).toEqual({
      provider: "deepseek",
      base_url: "https://legacy-model.example/v1",
      model_id: "deepseek-chat",
      embedding_mode: "custom",
      embedding_model_id: "legacy-embedding"
    });
    expect(upgradedAgentSource).toEqual({
      display_name: "Legacy Source",
      status: "skill_installed",
      last_scanned_at: "2026-07-21T11:00:00.000Z"
    });
    expect(upgradedIngestionSeen).toEqual({ source_id: "legacy-source" });
    expect(upgradedIdempotency).toEqual({
      bodyHash: "legacy-hash",
      responseJson: "{\"ok\":true}",
      statusCode: 200,
      createdAt: "2026-07-21T11:02:00.000Z"
    });

    const reopenedStore = createAppStateStore({ databasePath });
    expect(reopenedStore.repositories.accountSession.get()).toMatchObject({
      authenticated: true,
      profile: { userId: "legacy-user-1" }
    });
    expect(reopenedStore.repositories.accountSession.getCloudUuid()).toBe("legacy-cloud-login-uuid");
    expect(reopenedStore.repositories.bootstrap.getTokenUsage()).toMatchObject({
      planName: "free",
      totalTokens: 40000000,
      usedTokens: 36191554,
      remainingTokens: 3808446,
      lastSyncedAt: "2026-07-22T02:22:51.000Z"
    });
    expect(reopenedStore.repositories.agentSources.listSources()).toEqual([
      {
        sourceId: "legacy-source",
        displayName: "Legacy Source",
        dataPath: "/legacy/source",
        builtin: true,
        status: "skill_installed",
        messageCount: 1,
        lastScannedAt: "2026-07-21T11:00:00.000Z"
      }
    ]);
    expect(reopenedStore.repositories.agentSources.hasSeen("legacy-message")).toBe(true);
    expect(reopenedStore.repositories.idempotency.lookup("legacy-adapter", "legacy-request")).toEqual({
      bodyHash: "legacy-hash",
      responseJson: "{\"ok\":true}",
      statusCode: 200,
      createdAt: "2026-07-21T11:02:00.000Z"
    });
    reopenedStore.close();
  });

  it("preserves legacy BYOK config and secrets in the local scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const secretSeedPath = join(tempDir, "secret-seed.sqlite");
    const legacyModelRef = "model:default:api-key";
    const legacyEmbeddingRef = "model:default:embedding-api-key";
    const secretFixtures = createEncryptedSecretFixtures(secretSeedPath, [
      { ref: legacyModelRef, value: "primary-fixture-value" },
      { ref: legacyEmbeddingRef, value: "embedding-fixture-value" }
    ]);

    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'byok' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = 'stale-cloud-user',
        nickname = 'Stale Cloud User'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        completed_at = '2026-07-20T10:00:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-byok.example/v1',
        model_id = 'deepseek-chat',
        api_key_ref = ?,
        embedding_mode = 'separate',
        embedding_base_url = 'https://legacy-embedding.example/v1',
        embedding_model_id = 'legacy-embedding',
        embedding_api_key_ref = ?
      WHERE id = 'default'`
    ).run(legacyModelRef, legacyEmbeddingRef);
    insertLegacySecretFixtures(legacyDb, secretFixtures);
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const upgradedSettings = upgradedStore.repositories.bootstrap.getAppSettings();
    const upgradedOnboarding = upgradedStore.repositories.bootstrap.getOnboardingState();
    const upgradedPrivacy = upgradedStore.repositories.bootstrap.getPrivacySettings();
    const upgradedModel = readHistoricalModelConfig(upgradedStore);
    const upgradedActiveUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    const upgradedModelRow = upgradedStore.db
      .prepare(
        `SELECT uuid, api_key_ref, embedding_api_key_ref
         FROM account_model_config
         WHERE uuid = ?`
      )
      .get(LOCAL_BYOK_ACCOUNT_UUID);
    const upgradedSecretRows = upgradedStore.db
      .prepare(
        `SELECT ref, uuid, purpose
         FROM secret_store
         WHERE ref IN (?, ?)
         ORDER BY purpose ASC`
      )
      .all(
        `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
        `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`
      );

    expect(upgradedSettings.userMode).toBe("byok");
    expect(upgradedActiveUuid.active_uuid).toBeNull();
    expect(upgradedOnboarding).toMatchObject({ completed: true, currentStep: "completed" });
    expect(upgradedPrivacy).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(upgradedModel).toMatchObject({
      provider: "deepseek",
      baseUrl: "https://legacy-byok.example/v1",
      modelId: "deepseek-chat",
      hasApiKey: true,
      embedding: {
        mode: "custom",
        baseUrl: "https://legacy-embedding.example/v1",
        modelId: "legacy-embedding",
        hasApiKey: true
      }
    });
    expect(readHistoricalModelSecret(upgradedStore, "primary")).toBe(
      "primary-fixture-value"
    );
    expect(readHistoricalModelSecret(upgradedStore, "embedding")).toBe(
      "embedding-fixture-value"
    );
    expect(upgradedModelRow).toEqual({
      uuid: LOCAL_BYOK_ACCOUNT_UUID,
      api_key_ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
      embedding_api_key_ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`
    });
    expect(upgradedSecretRows).toEqual([
      {
        ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:embedding-api-key`,
        uuid: LOCAL_BYOK_ACCOUNT_UUID,
        purpose: "embedding_api_key"
      },
      {
        ref: `account:${LOCAL_BYOK_ACCOUNT_UUID}:model-api-key`,
        uuid: LOCAL_BYOK_ACCOUNT_UUID,
        purpose: "model_api_key"
      }
    ]);
    upgradedStore.close();

    const reopenedStore = createAppStateStore({ databasePath });
    expect(reopenedStore.repositories.bootstrap.getAppSettings().userMode).toBe("byok");
    expect(reopenedStore.repositories.bootstrap.getOnboardingState()).toMatchObject({
      completed: true,
      currentStep: "completed"
    });
    expect(reopenedStore.repositories.bootstrap.getPrivacySettings()).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(readHistoricalModelConfig(reopenedStore)).toMatchObject({
      provider: "deepseek",
      modelId: "deepseek-chat",
      hasApiKey: true,
      embedding: { mode: "custom", modelId: "legacy-embedding", hasApiKey: true }
    });
    expect(readHistoricalModelSecret(reopenedStore, "primary")).toBe(
      "primary-fixture-value"
    );
    expect(readHistoricalModelSecret(reopenedStore, "embedding")).toBe(
      "embedding-fixture-value"
    );
    reopenedStore.close();
  });

  it("preserves logged-out legacy singleton state in the local fallback scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE onboarding_state SET
        completed = 1,
        current_step = 'completed',
        completed_at = '2026-07-20T11:00:00.000Z'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE privacy_settings SET
        allow_memory_improvement_upload = 1,
        local_only_mode = 1
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `UPDATE model_config SET
        provider = 'deepseek',
        base_url = 'https://legacy-logged-out.example/v1',
        model_id = 'deepseek-chat'
      WHERE id = 'default'`
    ).run();
    legacyDb.close();

    const upgradedStore = createAppStateStore({ databasePath });
    const activeUuid = upgradedStore.db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid: string | null };
    const modelRow = upgradedStore.db
      .prepare("SELECT uuid FROM account_model_config WHERE uuid = ?")
      .get(LOCAL_BYOK_ACCOUNT_UUID);

    expect(upgradedStore.repositories.accountSession.get()).toEqual({ authenticated: false });
    expect(activeUuid.active_uuid).toBeNull();
    expect(upgradedStore.repositories.bootstrap.getOnboardingState()).toMatchObject({
      completed: true,
      currentStep: "completed"
    });
    expect(upgradedStore.repositories.bootstrap.getPrivacySettings()).toMatchObject({
      allowMemoryImprovementUpload: true,
      localOnlyMode: true
    });
    expect(readHistoricalModelConfig(upgradedStore)).toMatchObject({
      provider: "deepseek",
      baseUrl: "https://legacy-logged-out.example/v1",
      modelId: "deepseek-chat"
    });
    expect(modelRow).toEqual({ uuid: LOCAL_BYOK_ACCOUNT_UUID });
    upgradedStore.close();
  });

  it("resumes legacy restoration from the durable snapshot after SQL migrations", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const legacyDb = createLegacy0007Database(databasePath);
    legacyDb.prepare("UPDATE app_settings SET user_mode = 'account' WHERE id = 'default'").run();
    legacyDb.prepare(
      `UPDATE account_session SET
        user_id = 'interrupted-user',
        nickname = 'Interrupted User'
      WHERE id = 'default'`
    ).run();
    legacyDb.prepare(
      `INSERT INTO idempotency_keys (
        adapter_id,
        request_id,
        body_hash,
        response_json,
        status_code,
        created_at
      ) VALUES ('interrupted-adapter', 'interrupted-request', 'hash', '{}', 201, ?)`
    ).run("2026-07-21T12:00:00.000Z");

    expect(captureLegacyAppState(legacyDb)).not.toBeNull();
    runMigrations(legacyDb);
    expect(
      legacyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("_legacy_app_state_snapshot")
    ).toBeDefined();
    legacyDb.close();

    const resumedStore = createAppStateStore({ databasePath });
    expect(resumedStore.repositories.accountSession.get()).toMatchObject({
      authenticated: true,
      profile: { userId: "interrupted-user", nickname: "Interrupted User" }
    });
    expect(
      resumedStore.repositories.idempotency.lookup("interrupted-adapter", "interrupted-request")
    ).toEqual({
      bodyHash: "hash",
      responseJson: "{}",
      statusCode: 201,
      createdAt: "2026-07-21T12:00:00.000Z"
    });
    expect(
      resumedStore.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("_legacy_app_state_snapshot")
    ).toBeUndefined();
    resumedStore.close();
  });

  it("recovers when the ASR migration columns already exist but its migration record is missing", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.db.prepare("DELETE FROM _migrations WHERE name = ?").run("0015-asr-model-config.sql");
    initialStore.close();

    const recoveredStore = createAppStateStore({ databasePath });
    const accountModelConfigColumns = listColumnNames(recoveredStore.db, "account_model_config");
    const migration = recoveredStore.db
      .prepare("SELECT name FROM _migrations WHERE name = ?")
      .get("0015-asr-model-config.sql");
    recoveredStore.close();

    expect(accountModelConfigColumns).toEqual(expect.arrayContaining([
      "asr_provider",
      "asr_base_url",
      "asr_model_id",
      "asr_api_key_ref"
    ]));
    expect(migration).toEqual({ name: "0015-asr-model-config.sql" });
  });

  it("recovers when scan preference columns already exist but its migration record is missing", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.db.prepare("DELETE FROM _migrations WHERE name = ?").run("0020-scan-preferences.sql");
    initialStore.close();

    const recoveredStore = createAppStateStore({ databasePath });
    const appSettingsColumns = listColumnNames(recoveredStore.db, "app_settings");
    const migration = recoveredStore.db
      .prepare("SELECT name FROM _migrations WHERE name = ?")
      .get("0020-scan-preferences.sql");
    recoveredStore.close();

    expect(appSettingsColumns).toEqual(expect.arrayContaining([
      "auto_scan_known_agents",
      "watch_file_changes",
      "auto_inject_skill"
    ]));
    expect(migration).toEqual({ name: "0020-scan-preferences.sql" });
  });

  it("treats the historical ASR migration filename as the current migration", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.db
      .prepare("UPDATE _migrations SET name = ? WHERE name = ?")
      .run("0015-asr-config.sql", "0015-asr-model-config.sql");
    initialStore.close();

    const recoveredStore = createAppStateStore({ databasePath });
    const currentMigration = recoveredStore.db
      .prepare("SELECT name FROM _migrations WHERE name = ?")
      .get("0015-asr-model-config.sql");
    const historicalMigration = recoveredStore.db
      .prepare("SELECT name FROM _migrations WHERE name = ?")
      .get("0015-asr-config.sql");
    recoveredStore.close();

    expect(currentMigration).toEqual({ name: "0015-asr-model-config.sql" });
    expect(historicalMigration).toBeUndefined();
  });

  it("recognizes the earlier plugin removal migration filename", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.db
      .prepare("UPDATE _migrations SET name = ? WHERE name = ?")
      .run("0030-plugin-uninstall-preferences.sql", "0029-plugin-uninstall-preferences.sql");
    initialStore.close();

    const recoveredStore = createAppStateStore({ databasePath });
    const currentMigration = recoveredStore.db
      .prepare("SELECT name FROM _migrations WHERE name = ?")
      .get("0029-plugin-uninstall-preferences.sql");
    const historicalMigration = recoveredStore.db
      .prepare("SELECT name FROM _migrations WHERE name = ?")
      .get("0030-plugin-uninstall-preferences.sql");
    const table = recoveredStore.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plugin_uninstall_preferences'")
      .get();
    recoveredStore.close();

    expect(currentMigration).toEqual({ name: "0029-plugin-uninstall-preferences.sql" });
    expect(historicalMigration).toBeUndefined();
    expect(table).toEqual({ name: "plugin_uninstall_preferences" });
  });

  it("migrates the existing account scan permission into the installation scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    initialStore.db.prepare(`
      UPDATE account_onboarding_state
      SET scan_permission = 'scan_and_write_skill', updated_at = ?
      WHERE uuid = 'cloud-account-a'
    `).run("2026-08-03T10:00:00.000Z");
    resetInstallationScanPermissionMigration(initialStore.db);
    initialStore.close();

    const migratedStore = createAppStateStore({ databasePath });
    const onboarding = migratedStore.repositories.bootstrap.getOnboardingState();
    const installationRow = migratedStore.db
      .prepare("SELECT scan_permission FROM account_onboarding_state WHERE uuid = ?")
      .get(INSTALLATION_SCAN_SCOPE_UUID) as { scan_permission: string };
    const accountRow = migratedStore.db
      .prepare("SELECT scan_permission FROM account_onboarding_state WHERE uuid = 'user-a'")
      .get() as { scan_permission: string };
    migratedStore.close();

    expect(onboarding.scanPermission).toBe("scan_and_write_skill");
    expect(installationRow.scan_permission).toBe("scan_and_write_skill");
    expect(accountRow.scan_permission).toBe("unset");
  });

  it("moves account-scoped agent scan state into the installation scope", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    initialStore.db.prepare(`
      INSERT INTO account_agent_sources (
        uuid, source_id, display_name, data_path, builtin, status,
        last_scanned_at, sync_recipe_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "cloud-account-a",
      "codex",
      "Codex",
      "/Users/test/.codex/sessions",
      1,
      "skill_installed",
      "2026-08-01T10:00:00.000Z",
      null,
      "2026-07-01T10:00:00.000Z",
      "2026-08-01T10:00:00.000Z"
    );
    initialStore.db.prepare(`
      INSERT INTO account_ingestion_seen (uuid, dedup_key, source_id, created_at)
      VALUES (?, ?, ?, ?)
    `).run("cloud-account-a", "codex-message-1", "codex", "2026-08-01T10:01:00.000Z");
    initialStore.db.prepare(`
      INSERT INTO account_agent_source_watermarks (
        uuid, source_id, mode, baseline_at, latest_seen_created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "cloud-account-a",
      "codex",
      "incremental",
      "2026-07-01T10:00:00.000Z",
      "2026-08-01T10:00:00.000Z",
      "2026-08-01T10:00:00.000Z"
    );
    initialStore.db.prepare(`
      INSERT INTO account_agent_source_conversation_checkpoints (
        uuid, source_id, conversation_id, last_message_id, last_created_at, content_hash, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "cloud-account-a",
      "codex",
      "conversation-1",
      "message-1",
      "2026-08-01T10:00:00.000Z",
      "hash-1",
      "2026-08-01T10:00:00.000Z"
    );
    initialStore.db.prepare("DELETE FROM _migrations WHERE name = ?").run("0028-installation-agent-source-state.sql");
    initialStore.close();

    const migratedStore = createAppStateStore({ databasePath });
    expect(migratedStore.db.prepare(
      "SELECT display_name, last_scanned_at FROM account_agent_sources WHERE uuid = ? AND source_id = ?"
    ).get(INSTALLATION_SCAN_SCOPE_UUID, "codex")).toEqual({
      display_name: "Codex",
      last_scanned_at: "2026-08-01T10:00:00.000Z"
    });
    expect(migratedStore.db.prepare(
      "SELECT dedup_key FROM account_ingestion_seen WHERE uuid = ? AND source_id = ?"
    ).get(INSTALLATION_SCAN_SCOPE_UUID, "codex")).toEqual({ dedup_key: "codex-message-1" });
    expect(migratedStore.db.prepare(
      "SELECT latest_seen_created_at FROM account_agent_source_watermarks WHERE uuid = ? AND source_id = ?"
    ).get(INSTALLATION_SCAN_SCOPE_UUID, "codex")).toEqual({ latest_seen_created_at: "2026-08-01T10:00:00.000Z" });
    expect(migratedStore.db.prepare(
      "SELECT content_hash FROM account_agent_source_conversation_checkpoints WHERE uuid = ? AND source_id = ? AND conversation_id = ?"
    ).get(INSTALLATION_SCAN_SCOPE_UUID, "codex", "conversation-1")).toEqual({ content_hash: "hash-1" });
    expect(migratedStore.db.prepare(
      "SELECT COUNT(*) AS count FROM account_agent_sources WHERE uuid = ?"
    ).get("cloud-account-a")).toEqual({ count: 0 });
    migratedStore.close();
  });

  it("prefers the BYOK permission over a stale active account during migration", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    initialStore.repositories.bootstrap.updateAppSettings({ userMode: "byok" });
    initialStore.repositories.bootstrap.getOnboardingState();
    initialStore.db.prepare(`
      UPDATE account_onboarding_state
      SET scan_permission = 'scan_only', updated_at = ?
      WHERE uuid = 'cloud-account-a'
    `).run("2026-08-01T10:00:00.000Z");
    initialStore.db.prepare(`
      UPDATE account_onboarding_state
      SET scan_permission = 'none', updated_at = ?
      WHERE uuid = ?
    `).run("2026-08-02T10:00:00.000Z", LOCAL_BYOK_ACCOUNT_UUID);
    resetInstallationScanPermissionMigration(initialStore.db);
    initialStore.close();

    const migratedStore = createAppStateStore({ databasePath });
    const onboarding = migratedStore.repositories.bootstrap.getOnboardingState();
    migratedStore.close();

    expect(onboarding.scanPermission).toBe("none");
  });

  it("inherits the latest explicit permission when the active account is unset", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    initialStore.db.prepare(`
      UPDATE account_onboarding_state
      SET scan_permission = 'scan_and_write_skill', updated_at = ?
      WHERE uuid = 'cloud-account-a'
    `).run("2026-08-01T10:00:00.000Z");
    initialStore.repositories.accountSession.upsert({
      profile: accountProfile("user-b", "b@example.com", "Account B"),
      uuid: "cloud-account-b"
    });
    initialStore.repositories.bootstrap.updateAppSettings({ userMode: "account" });
    resetInstallationScanPermissionMigration(initialStore.db);
    initialStore.close();

    const migratedStore = createAppStateStore({ databasePath });
    const onboarding = migratedStore.repositories.bootstrap.getOnboardingState();
    migratedStore.close();

    expect(onboarding.scanPermission).toBe("scan_and_write_skill");
  });

  it("preserves the active account's explicit denial over historical permission", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    initialStore.db.prepare(`
      UPDATE account_onboarding_state
      SET scan_permission = 'scan_only', updated_at = ?
      WHERE uuid = 'cloud-account-a'
    `).run("2026-08-02T10:00:00.000Z");
    initialStore.repositories.accountSession.upsert({
      profile: accountProfile("user-b", "b@example.com", "Account B"),
      uuid: "cloud-account-b"
    });
    initialStore.db.prepare(`
      UPDATE account_onboarding_state
      SET scan_permission = 'none', updated_at = ?
      WHERE uuid = 'cloud-account-b'
    `).run("2026-08-01T10:00:00.000Z");
    initialStore.repositories.bootstrap.updateAppSettings({ userMode: "account" });
    resetInstallationScanPermissionMigration(initialStore.db);
    initialStore.close();

    const migratedStore = createAppStateStore({ databasePath });
    const onboarding = migratedStore.repositories.bootstrap.getOnboardingState();
    migratedStore.close();

    expect(onboarding.scanPermission).toBe("none");
  });

  it("repairs missing default seed rows when reopening an existing database", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });

    initialStore.db.exec("DELETE FROM app_settings;");
    initialStore.close();

    const repairedStore = createAppStateStore({ databasePath });
    const onboarding = repairedStore.repositories.bootstrap.getOnboardingState();
    const session = repairedStore.repositories.accountSession.get();
    repairedStore.close();

    expect(onboarding).toMatchObject({
      completed: false,
      currentStep: "scan_permission_required"
    });
    expect(session).toEqual({ authenticated: false });
  });

  it("scopes BYOK onboarding to the local scope even when a stale cloud account stays active", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });
    const { bootstrap } = store.repositories;

    const now = new Date().toISOString();
    store.db
      .prepare("INSERT OR IGNORE INTO cloud_accounts (uuid, created_at, updated_at) VALUES (?, ?, ?)")
      .run("acct-stale", now, now);
    store.db
      .prepare("INSERT OR IGNORE INTO account_onboarding_state (uuid, created_at, updated_at) VALUES (?, ?, ?)")
      .run("acct-stale", now, now);
    store.db.prepare("UPDATE app_settings SET active_uuid = ? WHERE id = 'default'").run("acct-stale");

    bootstrap.updateAppSettings({ userMode: "byok" });
    bootstrap.updateOnboarding({ completed: true, currentStep: "completed" });

    const onboarding = bootstrap.getOnboardingState();
    const byokRow = store.db
      .prepare("SELECT has_finished_guide FROM account_onboarding_state WHERE uuid = ?")
      .get(LOCAL_BYOK_ACCOUNT_UUID) as { has_finished_guide: number } | undefined;
    const staleAccountRow = store.db
      .prepare("SELECT has_finished_guide FROM account_onboarding_state WHERE uuid = ?")
      .get("acct-stale") as { has_finished_guide: number } | undefined;
    store.close();

    expect(onboarding.completed).toBe(true);
    expect(byokRow?.has_finished_guide).toBe(1);
    expect(staleAccountRow?.has_finished_guide ?? 0).toBe(0);
  });

  it("keeps pure BYOK onboarding completion after closing and reopening the database", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");

    const first = createAppStateStore({ databasePath });
    first.repositories.bootstrap.updateAppSettings({ userMode: "byok" });
    first.repositories.bootstrap.updateOnboarding({ completed: true, currentStep: "completed" });
    const firstActiveUuid = (
      first.db.prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'").get() as {
        active_uuid: string | null;
      }
    ).active_uuid;
    first.close();

    const second = createAppStateStore({ databasePath });
    const settings = second.repositories.bootstrap.getAppSettings();
    const onboarding = second.repositories.bootstrap.getOnboardingState();
    second.close();

    expect(firstActiveUuid).toBeNull();
    expect(settings.userMode).toBe("byok");
    expect(onboarding.completed).toBe(true);
    expect(onboarding.currentStep).toBe("completed");
  });

  it("persists BYOK privacy toggle to the local scope and survives reopen without a cloud account", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");

    const first = createAppStateStore({ databasePath });
    first.repositories.bootstrap.updateAppSettings({ userMode: "byok" });
    const saved = first.repositories.bootstrap.updatePrivacy({ allowMemoryImprovementUpload: true });
    const firstActiveUuid = (
      first.db.prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'").get() as {
        active_uuid: string | null;
      }
    ).active_uuid;
    const byokRow = first.db
      .prepare("SELECT allow_memory_improvement_upload FROM account_privacy_settings WHERE uuid = ?")
      .get(LOCAL_BYOK_ACCOUNT_UUID) as { allow_memory_improvement_upload: number } | undefined;
    first.close();

    const second = createAppStateStore({ databasePath });
    const privacy = second.repositories.bootstrap.getPrivacySettings();
    second.close();

    expect(firstActiveUuid).toBeNull();
    expect(saved.allowMemoryImprovementUpload).toBe(true);
    expect(byokRow?.allow_memory_improvement_upload).toBe(1);
    expect(privacy.allowMemoryImprovementUpload).toBe(true);
  });

  it("creates app-state schema exactly from docs/数据库设计.md", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    const appSettingsColumns = listColumnNames(store.db, "app_settings");
    const secretStoreColumns = listColumnNames(store.db, "secret_store");
    const cloudAccountColumns = listColumnNames(store.db, "cloud_accounts");
    const accountOnboardingColumns = listColumnNames(store.db, "account_onboarding_state");
    const accountPrivacyColumns = listColumnNames(store.db, "account_privacy_settings");
    const accountModelConfigColumns = listColumnNames(store.db, "account_model_config");
    const byokTokenUsageColumns = listColumnNames(store.db, "byok_token_usage_events");
    const byokTokenUsageIndexes = listIndexNames(store.db, "byok_token_usage_events");
    const ingestionForeignKeys = listForeignKeys(store.db, "account_ingestion_seen");
    const idempotencyColumns = listColumnNames(store.db, "idempotency_keys");
    const tables = listTableNames(store.db);
    const settings = store.repositories.bootstrap.getAppSettings();
    store.close();

    expect(appSettingsColumns).toEqual([
      "id",
      "user_mode",
      "language",
      "theme",
      "auto_update_enabled",
      "created_at",
      "updated_at",
      "default_launch_mode",
      "avatar",
      "skin",
      "active_uuid",
      "last_launch_mode",
      "task_done_notification_enabled",
      "notification_sound_enabled",
      "menu_bar_icon_enabled",
      "auto_scan_known_agents",
      "watch_file_changes",
      "auto_inject_skill",
      "installation_id",
      "stop_memory_service_on_exit",
      "memory_byok_daily_limit_m",
      "memory_byok_total_limit_m"
    ]);
    expect(settings).toMatchObject({
      defaultLaunchMode: "last",
      lastLaunchMode: "full",
      avatarId: "memmy-default",
      skinId: "default",
      taskDoneNotificationEnabled: true,
      notificationSoundEnabled: true,
      menuBarIconEnabled: true,
      stopMemoryServiceOnExit: false,
      memoryByokDailyLimitM: 10,
      memoryByokTotalLimitM: 500
    });
    expect(cloudAccountColumns).toEqual([
      "uuid",
      "user_id",
      "email",
      "phone",
      "nickname",
      "avatar",
      "plan_type",
      "has_finished_guide",
      "region",
      "registered_at",
      "cloud_uuid_ref",
      "raw_profile_json",
      "last_login_at",
      "created_at",
      "updated_at"
    ]);
    expect(secretStoreColumns).toEqual(expect.arrayContaining(["ref", "uuid", "purpose", "ciphertext", "iv", "auth_tag", "updated_at"]));
    expect(accountOnboardingColumns).toContain("has_finished_guide");
    expect(accountOnboardingColumns).not.toContain("completed");
    expect(accountPrivacyColumns).toEqual([
      "uuid",
      "allow_memory_improvement_upload",
      "local_only_mode",
      "created_at",
      "updated_at"
    ]);
    expect(accountModelConfigColumns).toEqual(expect.arrayContaining([
      "uuid",
      "provider",
      "base_url",
      "model_id",
      "api_key_ref",
      "memory_provider",
      "memory_base_url",
      "memory_model_id",
      "memory_api_key_ref",
      "skill_provider",
      "skill_base_url",
      "skill_model_id",
      "skill_api_key_ref",
      "asr_provider",
      "asr_base_url",
      "asr_model_id",
      "asr_api_key_ref"
    ]));
    expect(byokTokenUsageColumns).toEqual([
      "id",
      "kind",
      "source",
      "operation_id",
      "dedupe_key",
      "input_tokens",
      "output_tokens",
      "total_tokens",
      "cached_input_tokens",
      "cache_creation_input_tokens",
      "metadata_json",
      "usage_json",
      "created_at",
      "preset_id",
      "provider",
      "model",
      "capability"
    ]);
    expect(byokTokenUsageIndexes).toEqual(expect.arrayContaining([
      "idx_byok_token_usage_events_created",
      "idx_byok_token_usage_events_kind_created",
      "idx_byok_token_usage_events_model",
      "idx_byok_token_usage_events_source_created"
    ]));
    expect(idempotencyColumns).toContain("uuid");
    expect(ingestionForeignKeys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "account_agent_sources", from: "uuid", to: "uuid" }),
        expect.objectContaining({ table: "account_agent_sources", from: "source_id", to: "source_id" })
      ])
    );
    expect(tables).not.toEqual(
      expect.arrayContaining([
        "account_session",
        "onboarding_state",
        "privacy_settings",
        "token_usage_cache",
        "model_config",
        "agent_sources",
        "ingestion_seen",
        "account_idempotency_keys"
      ])
    );
  });

  it("stores secrets encrypted in a dedicated table", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });
    const secretStore = createSqliteSecretStore(store.db, { keyMaterial: "test-key-material" });

    secretStore.set("model:default:api-key", "sk-live-secret");
    const row = store.db
      .prepare("SELECT ciphertext, iv, auth_tag FROM secret_store WHERE ref = ?")
      .get("model:default:api-key") as { ciphertext: string; iv: string; auth_tag: string } | undefined;

    expect(row).toBeDefined();
    expect(row?.ciphertext).not.toContain("sk-live-secret");
    expect(secretStore.get("model:default:api-key")).toBe("sk-live-secret");

    secretStore.delete("model:default:api-key");
    expect(secretStore.get("model:default:api-key")).toBeNull();
    store.close();
  });

  it("keeps the model row current secret when normalizing conflicting secret refs", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const initialStore = createAppStateStore({ databasePath });
    const uuid = "local-byok-onboarding";
    const currentRef = "legacy:model-api-key";
    const targetRef = `account:${uuid}:model-api-key`;

    ensureHistoricalModelRow(initialStore.db);
    initialStore.secretStore.set(currentRef, "sk-current-secret", { uuid, purpose: "model_api_key" });
    initialStore.secretStore.set(targetRef, "sk-stale-secret", { uuid, purpose: "model_api_key" });
    initialStore.db.prepare("UPDATE account_model_config SET api_key_ref = ? WHERE uuid = ?").run(currentRef, uuid);
    initialStore.close();

    const repairedStore = createAppStateStore({ databasePath });
    const row = repairedStore.db
      .prepare("SELECT api_key_ref FROM account_model_config WHERE uuid = ?")
      .get(uuid) as { api_key_ref: string };

    expect(row.api_key_ref).toBe(targetRef);
    expect(repairedStore.secretStore.get(targetRef)).toBe("sk-current-secret");
    expect(repairedStore.secretStore.get(currentRef)).toBeNull();
    repairedStore.close();
  });
});

describe("bootstrap repository writes", () => {
  it("persists onboarding completion without an active cloud account for BYOK users", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    const onboarding = store.repositories.bootstrap.updateOnboarding({
      currentStep: "completed",
      completed: true,
      completedAt: "2026-06-09T10:00:00.000Z"
    });
    const session = store.repositories.accountSession.get();
    store.close();

    const reloadedStore = createAppStateStore({ databasePath });
    const reloadedOnboarding = reloadedStore.repositories.bootstrap.getOnboardingState();
    reloadedStore.close();

    expect(session).toEqual({ authenticated: false });
    expect(onboarding).toMatchObject({
      completed: true,
      currentStep: "completed",
      completedAt: "2026-06-09T10:00:00.000Z"
    });
    expect(reloadedOnboarding).toMatchObject({
      completed: true,
      currentStep: "completed",
      completedAt: "2026-06-09T10:00:00.000Z"
    });
  });

  it("persists the explicit product tour onboarding step", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    const onboarding = store.repositories.bootstrap.updateOnboarding({
      currentStep: "product_tour_required",
      scanPermission: "scan_only"
    });
    store.close();

    const reloadedStore = createAppStateStore({ databasePath });
    const reloadedOnboarding = reloadedStore.repositories.bootstrap.getOnboardingState();
    reloadedStore.close();

    expect(onboarding).toMatchObject({
      completed: false,
      currentStep: "product_tour_required",
      scanPermission: "scan_only"
    });
    expect(reloadedOnboarding).toMatchObject({
      completed: false,
      currentStep: "product_tour_required",
      scanPermission: "scan_only"
    });
  });

  it("patches app settings, privacy, and onboarding without overwriting omitted fields", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    const app = store.repositories.bootstrap.updateAppSettings({
      language: "zh-CN",
      defaultLaunchMode: "pet",
      menuBarIconEnabled: false
    });
    store.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    const privacy = store.repositories.bootstrap.updatePrivacy({
      telemetryOptIn: true,
      localOnlyMode: true
    });
    const onboarding = store.repositories.bootstrap.updateOnboarding({
      currentStep: "completed",
      completed: true,
      completedAt: "2026-06-02T10:00:00.000Z"
    });
    store.close();

    expect(app).toMatchObject({
      userMode: "unset",
      language: "zh-CN",
      theme: "system",
      defaultLaunchMode: "pet",
      menuBarIconEnabled: false
    });
    expect(privacy).toMatchObject({
      telemetryOptIn: false,
      crashReportOptIn: false,
      localOnlyMode: true
    });
    expect(onboarding).toMatchObject({
      completed: true,
      currentStep: "completed",
      scanPermission: "unset",
      completedAt: "2026-06-02T10:00:00.000Z"
    });
  });

  it("updates avatar and skin selection without changing other app settings", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    const updated = store.repositories.bootstrap.setAvatarSkin({
      avatarId: "memmy-focus",
      skinId: "midnight"
    });
    store.close();

    expect(updated).toMatchObject({
      userMode: "unset",
      language: "system",
      avatarId: "memmy-focus",
      skinId: "midnight"
    });
  });

  it("records the last used launch mode so a 'last' default can resolve it after restart", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    const updated = store.repositories.bootstrap.recordLastLaunchMode("pet");
    store.close();

    const reloadedStore = createAppStateStore({ databasePath });
    const reloaded = reloadedStore.repositories.bootstrap.getAppSettings();
    reloadedStore.close();

    expect(updated.lastLaunchMode).toBe("pet");
    expect(reloaded.lastLaunchMode).toBe("pet");
  });

  it("persists token usage snapshots from cloud refreshes", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    store.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    const updated = store.repositories.bootstrap.updateTokenUsage({
      planName: "体验 Token",
      totalTokens: 35000000,
      usedTokens: 1000000,
      remainingTokens: 34000000,
      expiresAt: null,
      lastSyncedAt: "2026-06-05T10:00:00.000Z",
      sceneUsages: [
        {
          scene: "agent_chat",
          totalTokens: 10000000,
          usedTokens: 1000000,
          remainingTokens: 9000000
        },
        {
          scene: "memory_summary",
          totalTokens: 20000000,
          usedTokens: 0,
          remainingTokens: 20000000
        },
        {
          scene: "memory_evolution",
          totalTokens: 5000000,
          usedTokens: 0,
          remainingTokens: 5000000
        }
      ]
    });
    const reloaded = store.repositories.bootstrap.getTokenUsage();
    store.close();

    expect(updated).toEqual(reloaded);
    expect(reloaded).toMatchObject({
      totalTokens: 35000000,
      remainingTokens: 34000000,
      lastSyncedAt: "2026-06-05T10:00:00.000Z",
      sceneUsages: expect.arrayContaining([
        expect.objectContaining({
          scene: "agent_chat",
          totalTokens: 10000000,
          usedTokens: 1000000,
          remainingTokens: 9000000
        })
      ])
    });
  });

  it("keeps account data isolated while sharing scan permission across accounts and BYOK", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const store = createAppStateStore({ databasePath });

    store.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    store.repositories.bootstrap.updateOnboarding({
      currentStep: "completed",
      completed: true,
      scanPermission: "scan_and_write_skill",
      completedAt: "2026-06-08T10:00:00.000Z"
    });
    store.repositories.bootstrap.updatePrivacy({ localOnlyMode: true });
    store.repositories.bootstrap.updateTokenUsage({
      planName: "Account A Plan",
      totalTokens: 100,
      usedTokens: 40,
      remainingTokens: 60,
      expiresAt: null,
      lastSyncedAt: "2026-06-08T10:00:00.000Z"
    });

    store.repositories.accountSession.upsert({
      profile: accountProfile("user-b", "b@example.com", "Account B"),
      uuid: "cloud-account-b"
    });
    const accountBOnboarding = store.repositories.bootstrap.getOnboardingState();
    const accountBPrivacy = store.repositories.bootstrap.getPrivacySettings();
    const accountBTokenUsage = store.repositories.bootstrap.getTokenUsage();

    store.repositories.bootstrap.updateOnboarding({ scanPermission: "scan_only" });
    store.repositories.bootstrap.updatePrivacy({ localOnlyMode: false, allowMemoryImprovementUpload: true });
    store.repositories.bootstrap.updateAppSettings({ userMode: "byok" });
    const byokOnboarding = store.repositories.bootstrap.getOnboardingState();
    store.repositories.bootstrap.updateOnboarding({ scanPermission: "none" });
    store.repositories.bootstrap.updateAppSettings({ userMode: "account" });
    store.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    const accountAOnboarding = store.repositories.bootstrap.getOnboardingState();
    const accountAPrivacy = store.repositories.bootstrap.getPrivacySettings();
    const accountATokenUsage = store.repositories.bootstrap.getTokenUsage();
    store.close();

    expect(accountBOnboarding).toMatchObject({
      completed: false,
      currentStep: "scan_permission_required",
      scanPermission: "scan_and_write_skill"
    });
    expect(byokOnboarding.scanPermission).toBe("scan_only");
    expect(accountBPrivacy).toMatchObject({ localOnlyMode: false, allowMemoryImprovementUpload: false });
    expect(accountBTokenUsage.planName).not.toBe("Account A Plan");
    expect(accountAOnboarding).toMatchObject({
      completed: true,
      currentStep: "completed",
      scanPermission: "none"
    });
    expect(accountAPrivacy).toMatchObject({ localOnlyMode: true, allowMemoryImprovementUpload: false });
    expect(accountATokenUsage).toMatchObject({ planName: "Account A Plan", remainingTokens: 60 });
  });

  it("shares the first encounter report state across accounts, BYOK, and database reopen", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const databasePath = join(tempDir, "app.sqlite");
    const first = createAppStateStore({ databasePath });

    first.repositories.accountSession.upsert({
      profile: accountProfile("user-a", "a@example.com", "Account A"),
      uuid: "cloud-account-a"
    });
    first.repositories.bootstrap.updateOnboarding({ firstEncounterReportStatus: "shown" });

    first.repositories.accountSession.upsert({
      profile: accountProfile("user-b", "b@example.com", "Account B"),
      uuid: "cloud-account-b"
    });
    expect(first.repositories.bootstrap.getOnboardingState().firstEncounterReportStatus).toBe("shown");

    first.repositories.bootstrap.updateAppSettings({ userMode: "byok" });
    expect(first.repositories.bootstrap.getOnboardingState().firstEncounterReportStatus).toBe("shown");
    first.close();

    const reopened = createAppStateStore({ databasePath });
    expect(reopened.repositories.bootstrap.getOnboardingState().firstEncounterReportStatus).toBe("shown");
    reopened.close();
  });

  it("keeps a denied first encounter report skipped after scan permission changes", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-app-state-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });

    store.repositories.bootstrap.updateOnboarding({
      scanPermission: "none",
      firstEncounterReportStatus: "skipped"
    });
    store.repositories.bootstrap.updateOnboarding({ scanPermission: "scan_only" });

    expect(store.repositories.bootstrap.getOnboardingState()).toMatchObject({
      scanPermission: "scan_only",
      firstEncounterReportStatus: "skipped"
    });
    store.close();
  });
});

function getAppliedMigrationNames(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM _migrations ORDER BY name").all() as { name: string }[];
  return rows.map((row) => row.name);
}

function resetInstallationScanPermissionMigration(db: DatabaseSync): void {
  db.prepare("DELETE FROM account_onboarding_state WHERE uuid = ?").run(INSTALLATION_SCAN_SCOPE_UUID);
  db.prepare("DELETE FROM _migrations WHERE name = ?").run("0024-installation-scan-permission.sql");
}

/**
 * Creates the last legacy app-state schema before account isolation was introduced.
 *
 * @param databasePath SQLite path for the legacy fixture.
 * @returns The open legacy database.
 */
function createLegacy0007Database(databasePath: string): DatabaseSync {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE _migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  for (const [migrationName, migrationUrl] of [
    ["0001-init-app-state.sql", new URL("../migrations/0001-init-app-state.sql", import.meta.url)],
    ["0002-agent-sources.sql", new URL("../../agent-source-store/migrations/0002-agent-sources.sql", import.meta.url)],
    ["0003-idempotency.sql", new URL("../../idempotency-store/migrations/0003-idempotency.sql", import.meta.url)],
    ["0004-account-and-config.sql", new URL("../migrations/0004-account-and-config.sql", import.meta.url)],
    ["0005-account-registered-at.sql", new URL("../migrations/0005-account-registered-at.sql", import.meta.url)],
    ["0006-token-usage-real-plan.sql", new URL("../migrations/0006-token-usage-real-plan.sql", import.meta.url)],
    ["0007-cloud-login-uuid.sql", new URL("../migrations/0007-cloud-login-uuid.sql", import.meta.url)]
  ]) {
    db.exec(readFileSync(migrationUrl, "utf8"));
    db.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)").run(
      migrationName,
      "2026-07-21T10:00:00.000Z"
    );
  }

  return db;
}

interface EncryptedSecretFixture {
  ref: string;
  ciphertext: string;
  iv: string;
  auth_tag: string;
  created_at: string;
  updated_at: string;
}

function createEncryptedSecretFixtures(
  databasePath: string,
  inputs: ReadonlyArray<{ ref: string; value: string }>
): EncryptedSecretFixture[] {
  const store = createAppStateStore({ databasePath });
  const fixtures = inputs.map(({ ref, value }) => {
    store.secretStore.set(ref, value);
    const row = store.db
      .prepare(
        `SELECT ref, ciphertext, iv, auth_tag, created_at, updated_at
         FROM secret_store
         WHERE ref = ?`
      )
      .get(ref) as EncryptedSecretFixture | undefined;
    if (!row) {
      throw new Error(`Missing encrypted test fixture for ${ref}`);
    }
    return row;
  });
  store.close();
  return fixtures;
}

function insertLegacySecretFixtures(db: DatabaseSync, fixtures: EncryptedSecretFixture[]): void {
  const insert = db.prepare(
    `INSERT INTO secret_store (ref, ciphertext, iv, auth_tag, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (const fixture of fixtures) {
    insert.run(
      fixture.ref,
      fixture.ciphertext,
      fixture.iv,
      fixture.auth_tag,
      fixture.created_at,
      fixture.updated_at
    );
  }
}

function listColumnNames(db: { prepare(sql: string): { all(): unknown[] } }, tableName: string): string[] {
  return db.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => (row as { name: string }).name);
}

function listTableNames(db: { prepare(sql: string): { all(): unknown[] } }): string[] {
  return db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => (row as { name: string }).name);
}

function listIndexNames(db: { prepare(sql: string): { all(): unknown[] } }, tableName: string): string[] {
  return db.prepare(`PRAGMA index_list(${tableName})`).all().map((row) => (row as { name: string }).name);
}

function listForeignKeys(db: { prepare(sql: string): { all(): unknown[] } }, tableName: string): Array<{ table: string; from: string; to: string }> {
  return db.prepare(`PRAGMA foreign_key_list(${tableName})`).all().map((row) => {
    const value = row as { table: string; from: string; to: string };
    return {
      table: value.table,
      from: value.from,
      to: value.to
    };
  });
}

function accountProfile(userId: string, email: string, nickname: string) {
  return {
    userId,
    email,
    phoneNumber: null,
    nickname,
    avatarUrl: null,
    planType: "free",
    hasFinishedGuide: false,
    region: null,
    registeredAt: "2026-06-08T10:00:00.000Z",
    rawProfile: { id: userId, email, userName: nickname }
  };
}
