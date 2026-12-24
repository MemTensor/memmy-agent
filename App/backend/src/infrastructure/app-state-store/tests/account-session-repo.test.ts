/** Account session repo tests. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAppStateStore } from "../index.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("account session repository", () => {
  it("distinguishes saved names from identical display fallbacks on login, restore and update", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-nickname-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });
    const repo = store.repositories.accountSession;
    const profile = {
      userId: "user-a", email: null, phoneNumber: null, avatarUrl: null,
      planType: "free", hasFinishedGuide: false, region: null, registeredAt: null
    };
    try {
      for (const [rawProfile, nickname, hasCloudNickname] of [
        [{}, "Memmy User", false],
        [{ userName: "   " }, "Memmy User", false],
        [{ userName: null, email: "alice@example.com" }, "alice", false],
        [{ userName: "Memmy User" }, "Memmy User", true],
        [{ userName: null }, "Memmy User", false]
      ] as const) {
        const session = repo.upsert({
          uuid: "account-a", cloudUuid: "credential-a", profile: { ...profile, nickname, rawProfile }
        });
        expect(session.profile).toMatchObject({ nickname, hasCloudNickname });
        expect(repo.get().profile).toMatchObject({ nickname, hasCloudNickname });
      }
      const saved = { ...profile, nickname: "小明", rawProfile: { userName: "小明" } };
      expect(repo.upsert({ profile: saved, rawProfileMode: "merge" }).profile?.hasCloudNickname).toBe(true);
      const refreshed = repo.upsert({ profile: { ...saved, rawProfile: {} }, rawProfileMode: "merge" });
      expect(refreshed.profile?.hasCloudNickname).toBe(true);
      expect(repo.get().profile).toMatchObject({ nickname: "小明", hasCloudNickname: true });
    } finally {
      store.close();
    }
  });

  it("isolates grants by account identity even when nicknames match or change", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-identity-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });
    const repo = store.repositories.accountSession;
    const profile = (userId: string, nickname: string, grants?: string[]) => ({
      userId, nickname, email: null, phoneNumber: null, avatarUrl: null,
      planType: "free", hasFinishedGuide: true, region: null, registeredAt: null,
      rawProfile: { id: userId, userName: nickname, ...(grants ? { entitlements: grants } : {}) }
    });
    try {
      repo.upsert({ uuid: "account-a", cloudUuid: "credential-a", profile: profile("user-a", "Same Name", ["plugin:legal-labor"]) });
      repo.upsert({ profile: profile("user-a", "Changed Name"), rawProfileMode: "merge" });
      expect(repo.getEntitlements()).toEqual(["plugin:legal-labor", "plugin:literature-review"]);

      repo.upsert({ uuid: "account-b", cloudUuid: "credential-b", profile: profile("user-b", "Changed Name"), rawProfileMode: "merge" });
      expect(repo.getEntitlements()).toEqual(["plugin:literature-review"]);
      expect(repo.activateByCloudUuid("credential-a")).toBe(true);
      expect(repo.getEntitlements()).toEqual(["plugin:legal-labor", "plugin:literature-review"]);

      // Even a reused local row must not merge grants across different cloud user IDs.
      repo.upsert({ uuid: "account-a", profile: profile("user-c", "Changed Name"), rawProfileMode: "merge" });
      expect(repo.getEntitlements()).toEqual(["plugin:literature-review"]);
      repo.clear();
      expect(repo.getEntitlements()).toEqual([]);
    } finally {
      store.close();
    }
  });
  it("tracks send-code timestamps by hashed identifier before login", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });

    store.repositories.accountSession.markCodeSent("email:hello@example.com", "2026-06-02T10:00:00.000Z");
    const same = store.repositories.accountSession.getLastCodeSentAt("email:hello@example.com");
    const other = store.repositories.accountSession.getLastCodeSentAt("phone:13800138000");
    const rows = store.db.prepare("SELECT * FROM verification_code_throttle").all() as Record<string, unknown>[];
    store.close();

    expect(same).toBe("2026-06-02T10:00:00.000Z");
    expect(other).toBeNull();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("hello@example.com");
    expect(rows[0]?.channel).toBe("email");
  });

  it("stores cloud accounts by uuid and switches the active account", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });

    const session = store.repositories.accountSession.upsert({
      profile: {
        userId: "user-1",
        email: "hello@example.com",
        phoneNumber: null,
        nickname: "hello",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: "2026-06-02T10:00:00.000Z",
        rawProfile: {
          id: "user-1",
          email: "hello@example.com",
          userName: "hello",
          createdAt: "2026-06-02T10:00:00.000Z"
        }
      },
      uuid: "cloud-account-a",
      cloudUuid: "cloud.login.uuid.a"
    });
    const updated = store.repositories.accountSession.upsert({
      profile: {
        userId: "user-1",
        email: "hello@example.com",
        phoneNumber: null,
        nickname: "Memmy User",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: true,
        region: null,
        registeredAt: null,
        rawProfile: {
          id: "user-1",
          email: "hello@example.com",
          userName: "Memmy User"
        }
      }
    });
    store.repositories.accountSession.upsert({
      profile: {
        userId: "user-2",
        email: "other@example.com",
        phoneNumber: null,
        nickname: "Other User",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: "2026-06-03T10:00:00.000Z",
        rawProfile: {
          id: "user-2",
          email: "other@example.com",
          userName: "Other User"
        }
      },
      uuid: "cloud-account-b"
    });
    const activeB = store.repositories.accountSession.get();
    store.repositories.accountSession.upsert({
      profile: {
        userId: "user-1",
        email: "hello@example.com",
        phoneNumber: null,
        nickname: "Memmy User",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: true,
        region: null,
        registeredAt: null,
        rawProfile: {
          id: "user-1",
          email: "hello@example.com",
          userName: "Memmy User"
        }
      },
      uuid: "cloud-account-a"
    });
    const row = store.db.prepare("SELECT * FROM cloud_accounts WHERE uuid = ?").get("cloud-account-a") as Record<string, unknown>;
    const activeUuid = store.db.prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'").get() as { active_uuid: string | null };
    const storedUuid = store.secretStore.get("account:cloud-account-a:cloud-uuid");
    const reloaded = store.repositories.accountSession.get();
    const activeCloudUuid = store.repositories.accountSession.getCloudUuid();

    store.db.prepare("UPDATE app_settings SET active_uuid = NULL WHERE id = 'default'").run();
    const localModeSession = store.repositories.accountSession.get();
    const fallbackCloudUuid = store.repositories.accountSession.getLatestCloudUuid();
    const accountAAfterClear = store.db.prepare("SELECT uuid FROM cloud_accounts WHERE uuid = ?").get("cloud-account-a");
    store.close();

    expect(session).toMatchObject({
      authenticated: true,
      isNewUser: true,
      profile: {
        userId: "user-1",
        nickname: "hello",
        registeredAt: "2026-06-02T10:00:00.000Z"
      }
    });
    expect(updated).toMatchObject({
      authenticated: true,
      profile: {
        nickname: "Memmy User",
        registeredAt: "2026-06-02T10:00:00.000Z"
      }
    });
    expect(activeB).toMatchObject({
      authenticated: true,
      profile: {
        userId: "user-2",
        email: "other@example.com"
      }
    });
    expect(reloaded).toMatchObject({
      authenticated: true,
      profile: {
        userId: "user-1",
        registeredAt: "2026-06-02T10:00:00.000Z"
      }
    });
    expect(row.registered_at).toBe("2026-06-02T10:00:00.000Z");
    expect(JSON.stringify(session)).not.toContain("cloud-account-a");
    expect(activeUuid.active_uuid).toBe("cloud-account-a");
    expect(row.cloud_uuid_ref).toBe("account:cloud-account-a:cloud-uuid");
    expect(storedUuid).toBe("cloud.login.uuid.a");
    expect(activeCloudUuid).toBe("cloud.login.uuid.a");
    expect(localModeSession).toEqual({ authenticated: false });
    expect(fallbackCloudUuid).toBe("cloud.login.uuid.a");
    expect(accountAAfterClear).toBeDefined();
  });

  it("uses cloud new-user flag instead of local first-seen heuristic", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });

    const session = store.repositories.accountSession.upsert({
      profile: {
        userId: "registered-user-1",
        email: "registered@example.com",
        phoneNumber: null,
        nickname: "registered",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: "2026-06-02T10:00:00.000Z",
        rawProfile: {
          id: "registered-user-1",
          email: "registered@example.com",
          userName: "registered"
        }
      },
      isNewUser: false,
      uuid: "registered-user-1",
      cloudUuid: "cloud.login.uuid"
    });
    store.close();

    expect(session).toMatchObject({
      authenticated: true,
      isNewUser: false,
      profile: {
        userId: "registered-user-1",
        email: "registered@example.com"
      }
    });
  });

  it("activates only an existing account whose encrypted cloud uuid matches", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });

    store.repositories.accountSession.upsert({
      profile: {
        userId: "user-1",
        email: "hello@example.com",
        phoneNumber: null,
        nickname: "hello",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: "2026-06-02T10:00:00.000Z",
        rawProfile: {
          id: "user-1",
          email: "hello@example.com",
          userName: "hello"
        }
      },
      uuid: "cloud-account-a",
      cloudUuid: "cloud.login.uuid.a"
    });
    store.repositories.accountSession.upsert({
      profile: {
        userId: "user-2",
        email: "other@example.com",
        phoneNumber: null,
        nickname: "other",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: "2026-06-03T10:00:00.000Z",
        rawProfile: {
          id: "user-2",
          email: "other@example.com",
          userName: "other"
        }
      },
      uuid: "cloud-account-b",
      cloudUuid: "cloud.login.uuid.b"
    });

    expect(store.repositories.accountSession.activateByCloudUuid("cloud.login.uuid.a")).toBe(true);
    const activeA = store.db.prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'").get() as { active_uuid: string | null };
    const sessionA = store.repositories.accountSession.get();

    expect(store.repositories.accountSession.activateByCloudUuid("missing-cloud-login-uuid")).toBe(false);
    const activeMissing = store.db.prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'").get() as { active_uuid: string | null };
    const fabricatedAccount = store.db.prepare("SELECT uuid FROM cloud_accounts WHERE uuid = ?").get("missing-cloud-login-uuid");
    store.close();

    expect(activeA.active_uuid).toBe("cloud-account-a");
    expect(sessionA).toMatchObject({
      authenticated: true,
      profile: {
        userId: "user-1"
      }
    });
    expect(activeMissing.active_uuid).toBe("cloud-account-a");
    expect(fabricatedAccount).toBeUndefined();
  });

  it("clears only the session whose cloud uuid is still active", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });
    store.repositories.accountSession.upsert({
      profile: {
        userId: "user-1",
        email: "hello@example.com",
        phoneNumber: null,
        nickname: "hello",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: null,
        rawProfile: { id: "user-1" }
      },
      uuid: "cloud-account-a",
      cloudUuid: "cloud.login.uuid.a"
    });

    expect(store.repositories.accountSession.clearIfCloudUuid("cloud.login.uuid.b")).toBe(false);
    expect(store.repositories.accountSession.get()).toMatchObject({ authenticated: true });
    expect(store.repositories.accountSession.clearIfCloudUuid("cloud.login.uuid.a")).toBe(true);
    expect(store.repositories.accountSession.get()).toEqual({ authenticated: false });
    store.close();
  });

  it("infers a legacy login channel only from one unambiguous bound contact", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });
    const createProfile = (input: { userId: string; email: string | null; phoneNumber: string | null }) => ({
      ...input,
      nickname: input.userId,
      avatarUrl: null,
      planType: "free",
      hasFinishedGuide: false,
      region: null,
      registeredAt: "2026-06-02T10:00:00.000Z",
      rawProfile: {
        id: input.userId,
        ...(input.email ? { email: input.email } : {}),
        ...(input.phoneNumber ? { phoneNumber: input.phoneNumber } : {})
      }
    });

    store.repositories.accountSession.upsert({
      profile: createProfile({ userId: "legacy-email", email: "legacy@example.com", phoneNumber: null }),
      uuid: "legacy-email",
      cloudUuid: "legacy.email.credential"
    });
    expect(store.repositories.accountSession.getAuthChannel()).toBe("email");

    store.repositories.accountSession.upsert({
      profile: createProfile({ userId: "legacy-phone", email: null, phoneNumber: "13800138000" }),
      uuid: "legacy-phone",
      cloudUuid: "legacy.phone.credential"
    });
    expect(store.repositories.accountSession.getAuthChannel()).toBe("phone");

    store.repositories.accountSession.upsert({
      profile: createProfile({ userId: "legacy-ambiguous", email: "both@example.com", phoneNumber: "13800138000" }),
      uuid: "legacy-ambiguous",
      cloudUuid: "legacy.ambiguous.credential"
    });
    expect(store.repositories.accountSession.getAuthChannel()).toBeNull();
    store.close();
  });

  it("uses the persisted login channel instead of inferring from bound contact fields", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });

    store.repositories.accountSession.upsert({
      profile: {
        userId: "user-both",
        email: "both@example.com",
        phoneNumber: "13800138000",
        nickname: "both",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: "2026-06-02T10:00:00.000Z",
        rawProfile: { id: "user-both", email: "both@example.com", phoneNumber: "13800138000" }
      },
      uuid: "cloud-account-both",
      cloudUuid: "cloud.login.uuid.both",
      authChannel: "email"
    });

    expect(store.repositories.accountSession.getAuthChannel()).toBe("email");
    store.repositories.accountSession.clear();
    expect(store.repositories.accountSession.activateByCloudUuid("cloud.login.uuid.both", "phone")).toBe(false);
    expect(store.repositories.accountSession.get()).toEqual({ authenticated: false });
    expect(store.repositories.accountSession.activateByCloudUuid("cloud.login.uuid.both", "email")).toBe(true);
    store.close();
  });

  it("restores cloud guide completion into the local onboarding state on every login", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-onboarding-sync-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });
    const profile = {
      userId: "u1",
      nickname: "n",
      email: null,
      phoneNumber: null,
      avatarUrl: null,
      planType: "free",
      hasFinishedGuide: true,
      region: null,
      registeredAt: null,
      rawProfile: { id: "u1" }
    };
    try {
      // A fresh install starts with the default (unfinished) onboarding row.
      expect(store.repositories.bootstrap.getOnboardingState()).toMatchObject({
        completed: false,
        firstEncounterReportStatus: "pending"
      });

      store.repositories.accountSession.upsert({ uuid: "acct-1", cloudUuid: "cred-1", profile });
      expect(store.repositories.bootstrap.getOnboardingState()).toMatchObject({
        completed: true,
        currentStep: "completed",
        firstEncounterReportStatus: "skipped"
      });

      store.repositories.accountSession.upsert({ uuid: "acct-1", cloudUuid: "cred-1", profile });
      expect(store.repositories.bootstrap.getOnboardingState()).toMatchObject({
        completed: true,
        currentStep: "completed",
        firstEncounterReportStatus: "skipped"
      });
    } finally {
      store.close();
    }
  });

  it("repairs missing phone column from raw cloud profile", () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-account-session-"));
    const store = createAppStateStore({ databasePath: join(tempDir, "app.sqlite") });

    store.repositories.accountSession.upsert({
      profile: {
        userId: "phone-user-1",
        email: null,
        phoneNumber: null,
        nickname: "喜乐松鼠",
        avatarUrl: null,
        planType: "free",
        hasFinishedGuide: false,
        region: null,
        registeredAt: "2026-06-09T10:00:00.000Z",
        rawProfile: {
          id: "phone-user-1",
          phone: "13800138000",
          userName: "喜乐松鼠",
          createdAt: "2026-06-09T10:00:00.000Z"
        }
      },
      uuid: "phone-user-1"
    });
    const before = store.db.prepare("SELECT phone FROM cloud_accounts WHERE uuid = ?").get("phone-user-1") as { phone: string | null };
    const session = store.repositories.accountSession.get();
    const after = store.db.prepare("SELECT phone FROM cloud_accounts WHERE uuid = ?").get("phone-user-1") as { phone: string | null };
    store.close();

    expect(before.phone).toBeNull();
    expect(session).toMatchObject({
      authenticated: true,
      profile: {
        phoneNumber: "13800138000"
      }
    });
    expect(after.phone).toBe("13800138000");
  });
});

it("persists lightweight credit account state in the existing profile across restart", () => {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-credit-session-"));
  const databasePath = join(tempDir, "app.sqlite");
  const creditState = { currentPlan: "PRO" as const, creditAccountInitialized: true, creditAccountVersion: 20 };
  let store = createAppStateStore({ databasePath });
  try {
    const session = store.repositories.accountSession.upsert({ uuid: "credit-account", cloudUuid: "cloud-token", profile: {
      ...creditState, userId: "credit-user", email: "credit@example.com", phoneNumber: null,
      nickname: "Credit User", avatarUrl: null, planType: "pro", hasFinishedGuide: true,
      region: "CN", registeredAt: null, rawProfile: { ...creditState, id: "credit-user" }
    } });
    expect(session).toMatchObject({ authenticated: true, profile: creditState });
  } finally { store.close(); }
  store = createAppStateStore({ databasePath });
  try { expect(store.repositories.accountSession.get()).toMatchObject({ authenticated: true, profile: creditState }); }
  finally { store.close(); }
});
