/** Account session repo module. */
import { createHash } from "node:crypto";
import {
  AccountProfileViewSchema,
  CreditAccountStateSchema,
  AccountSessionViewSchema,
  type AccountChannel,
  type AccountProfileView,
  type AccountSessionView
} from "@memmy/local-api-contracts";
import type { DatabaseSync } from "node:sqlite";
import { INSTALLATION_SCAN_SCOPE_UUID } from "../../installation-scan-scope.js";
import { ensureAccountDefaults, getActiveAccountUuid, setActiveAccountUuid } from "../account-context.js";
import type { SecretStore } from "../secret-store.js";

export interface AccountSessionRepository {
  get(): AccountSessionView;
  /** Reads effective grants: cloud-issued grants plus products available to every signed-in account. */
  getEntitlements(): string[];
  /** Reads the explicit channel used to create the active login session. */
  getAuthChannel(): AccountChannel | null;
  /** Reads the channel bound to a persisted cloud credential without activating it. */
  getAuthChannelByCloudUuid(cloudUuid: string): AccountChannel | null;
  /** Reads get cloud uuid. */
  getCloudUuid(): string | null;
  /** Reads get latest cloud uuid. */
  getLatestCloudUuid(): string | null;
  /** Handles activate by cloud uuid. */
  activateByCloudUuid(cloudUuid: string, accountChannel?: AccountChannel): boolean;
  upsert(input: UpsertAccountSessionInput): AccountSessionView;
  clear(): void;
  /** Clears only when the expected cloud credential still belongs to the active session. */
  clearIfCloudUuid(cloudUuid: string): boolean;
  getLastCodeSentAt(key: string): string | null;
  markCodeSent(key: string, at: string): void;
}

export interface AccountSessionProfileInput extends AccountProfileView {
  rawProfile: Record<string, unknown>;
}

export interface UpsertAccountSessionInput {
  profile: AccountSessionProfileInput;
  /** Local edits merge raw fields; cloud refreshes replace them so revoked grants are removed. */
  rawProfileMode?: "replace" | "merge";
  /** Uuid. */
  uuid?: string;
  /** Cloud uuid. */
  cloudUuid?: string;
  /** Is new user. */
  isNewUser?: boolean | null;
  /** Verification channel used by this login. */
  authChannel?: AccountChannel;
}

interface AccountSessionRow {
  uuid: string;
  user_id: string | null;
  email: string | null;
  phone: string | null;
  nickname: string | null;
  avatar: string | null;
  plan_type: string | null;
  has_finished_guide: number | null;
  region: string | null;
  registered_at: string | null;
  raw_profile_json: string | null;
  cloud_uuid_ref: string | null;
}

interface VerificationThrottleRow {
  last_code_sent_at: string;
}

const LOCAL_AUTH_CHANNEL_FIELD = "_memmyAuthChannel";

/** Creates create account session repository. */
export function createAccountSessionRepository(db: DatabaseSync, secretStore: SecretStore): AccountSessionRepository {
  return {
    get() {
      const row = repairAccountContactFromRawProfile(db, getActiveAccountRow(db));
      if (!row?.user_id || !row.nickname) {
        return AccountSessionViewSchema.parse({ authenticated: false });
      }

      return AccountSessionViewSchema.parse({
        authenticated: true,
        isNewUser: false,
        profile: toProfileView(row)
      });
    },

    getEntitlements() {
      const row = getActiveAccountRow(db);
      if (!row?.user_id || !row.nickname) return [];
      // Match the cloud PluginEntitlements policy, including older/offline profiles
      // that predate its entitlements field. Legal and other private grants remain
      // exclusively cloud-issued; logout removes this account-wide product grant.
      const grants = readEntitlements(parseRawProfile(row.raw_profile_json ?? "{}")?.entitlements);
      return [...new Set([...grants, "plugin:literature-review"])];
    },

    getAuthChannel() {
      return resolveAccountAuthChannel(getActiveAccountRow(db));
    },

    getAuthChannelByCloudUuid(cloudUuid) {
      const normalizedCloudUuid = cloudUuid.trim();
      if (!normalizedCloudUuid) return null;
      const row = listRowsWithCloudUuidRef(db).find(
        (candidate) => getCloudUuidFromRow(secretStore, candidate) === normalizedCloudUuid
      );
      return resolveAccountAuthChannel(row ?? null);
    },

    getCloudUuid() {
      return getCloudUuidFromRow(secretStore, getActiveAccountRow(db));
    },

    getLatestCloudUuid() {
      return findLatestCloudUuid(db, secretStore);
    },

    activateByCloudUuid(cloudUuid, accountChannel) {
      const normalizedCloudUuid = cloudUuid.trim();
      if (!normalizedCloudUuid) {
        setActiveAccountUuid(db, null);
        return false;
      }

      const rows = listRowsWithCloudUuidRef(db);
      for (const row of rows) {
        if (accountChannel && resolveAccountAuthChannel(row) !== accountChannel) {
          continue;
        }
        if (getCloudUuidFromRow(secretStore, row) !== normalizedCloudUuid) {
          continue;
        }

        ensureAccountDefaults(db, row.uuid);
        setActiveAccountUuid(db, row.uuid);
        return true;
      }

      return false;
    },

    upsert(input) {
      const activeUuid = getActiveAccountUuid(db);
      const accountUuid = input.uuid ?? activeUuid;
      if (!accountUuid) {
        throw Object.assign(new Error("Cloud account uuid is required"), { code: "invalid_argument" as const });
      }

      const previous = getAccountRow(db, accountUuid);
      const isNewUser = input.isNewUser ?? (!previous?.user_id || previous.user_id !== input.profile.userId);
      const now = new Date().toISOString();
      const registeredAt = resolveRegisteredAt(previous, input.profile, now);

      db.prepare(
        `INSERT INTO cloud_accounts (
          uuid,
          user_id,
          email,
          phone,
          nickname,
          avatar,
          plan_type,
          has_finished_guide,
          region,
          registered_at,
          raw_profile_json,
          cloud_uuid_ref,
          last_login_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(uuid) DO UPDATE SET
          user_id = excluded.user_id,
          email = excluded.email,
          phone = excluded.phone,
          nickname = excluded.nickname,
          avatar = excluded.avatar,
          plan_type = excluded.plan_type,
          has_finished_guide = excluded.has_finished_guide,
          region = excluded.region,
          registered_at = excluded.registered_at,
          raw_profile_json = excluded.raw_profile_json,
          cloud_uuid_ref = excluded.cloud_uuid_ref,
          last_login_at = excluded.last_login_at,
          updated_at = excluded.updated_at`
      ).run(
        accountUuid,
        input.profile.userId,
        input.profile.email,
        input.profile.phoneNumber,
        input.profile.nickname,
        input.profile.avatarUrl,
        input.profile.planType,
        toNullableInteger(input.profile.hasFinishedGuide),
        input.profile.region,
        registeredAt,
        JSON.stringify(buildPersistedRawProfile(
          previous,
          input.rawProfileMode === "merge" && previous?.user_id === input.profile.userId
            ? { ...parseRawProfile(previous.raw_profile_json ?? "{}"), ...input.profile.rawProfile }
            : input.profile.rawProfile,
          input.authChannel
        )),
        previous?.cloud_uuid_ref ?? null,
        now,
        now,
        now
      );
      const uuidRef = persistUuid(secretStore, accountUuid, input.cloudUuid, previous?.cloud_uuid_ref ?? null);
      if (uuidRef !== (previous?.cloud_uuid_ref ?? null)) {
        db.prepare("UPDATE cloud_accounts SET cloud_uuid_ref = ?, updated_at = ? WHERE uuid = ?").run(uuidRef, now, accountUuid);
      }
      ensureAccountDefaults(db, accountUuid);
      // A reinstall wipes the local database while the cloud keeps the account's guide
      // completion, so a returning user would be sent back through onboarding. Copy the
      // cloud flag into the local row; the `has_finished_guide = 0` guard keeps a locally
      // finished account untouched, which makes repeated logins idempotent.
      if (input.profile.hasFinishedGuide === true) {
        db.prepare(
          `UPDATE account_onboarding_state
          SET has_finished_guide = 1,
              current_step = 'completed',
              completed_at = COALESCE(completed_at, ?),
              updated_at = ?
          WHERE uuid = ?
            AND has_finished_guide = 0`
        ).run(now, now, accountUuid);
        // The first-encounter report runs once per installation and gates the initial route.
        // Migration 0031 back-fills it from an already finished account row, but on a fresh
        // install it runs before any account exists, so the flag stays pending forever.
        db.prepare(
          `UPDATE account_onboarding_state
          SET first_encounter_report_status = 'skipped',
              updated_at = ?
          WHERE uuid = ?
            AND first_encounter_report_status = 'pending'`
        ).run(now, INSTALLATION_SCAN_SCOPE_UUID);
      }
      setActiveAccountUuid(db, accountUuid);

      const userName = input.rawProfileMode === "merge" && previous?.user_id === input.profile.userId
        && !Object.hasOwn(input.profile.rawProfile, "userName")
        ? parseRawProfile(previous.raw_profile_json ?? "{}")?.userName
        : input.profile.rawProfile.userName;
      return AccountSessionViewSchema.parse({
        authenticated: true,
        isNewUser,
        profile: AccountProfileViewSchema.parse({
          ...CreditAccountStateSchema.parse(input.profile),
          userId: input.profile.userId,
          email: input.profile.email,
          phoneNumber: input.profile.phoneNumber,
          nickname: input.profile.nickname,
          hasCloudNickname: Boolean(readRawProfileString(userName)),
          avatarUrl: input.profile.avatarUrl,
          planType: input.profile.planType,
          hasFinishedGuide: input.profile.hasFinishedGuide,
          region: input.profile.region,
          registeredAt
        })
      });
    },

    clear() {
      setActiveAccountUuid(db, null);
    },

    clearIfCloudUuid(cloudUuid) {
      if (getCloudUuidFromRow(secretStore, getActiveAccountRow(db)) !== cloudUuid) return false;
      setActiveAccountUuid(db, null);
      return true;
    },

    getLastCodeSentAt(key) {
      const throttleKey = toThrottleKey(key);
      const row = db
        .prepare("SELECT last_code_sent_at FROM verification_code_throttle WHERE throttle_key = ?")
        .get(throttleKey) as VerificationThrottleRow | undefined;
      return row?.last_code_sent_at ?? null;
    },

    markCodeSent(key, at) {
      const throttle = toThrottleRecord(key);
      db.prepare(
        `INSERT INTO verification_code_throttle (
          throttle_key,
          channel,
          identifier_hash,
          last_code_sent_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(throttle_key) DO UPDATE SET
          last_code_sent_at = excluded.last_code_sent_at,
          updated_at = excluded.updated_at`
      ).run(throttle.throttleKey, throttle.channel, throttle.identifierHash, at, at, at);
    }
  };
}

/** Reads get active account row. */
function getActiveAccountRow(db: DatabaseSync): AccountSessionRow | null {
  const activeUuid = getActiveAccountUuid(db);
  return activeUuid ? getAccountRow(db, activeUuid) : null;
}

/** Reads get account row. */
function getAccountRow(db: DatabaseSync, uuid: string): AccountSessionRow | null {
  const row = db
    .prepare(
      `SELECT
        ${ACCOUNT_SESSION_COLUMNS}
      FROM cloud_accounts
      WHERE uuid = ?`
    )
    .get(uuid) as AccountSessionRow | undefined;
  return row ?? null;
}

const ACCOUNT_SESSION_COLUMNS = `
  uuid,
  user_id,
  email,
  phone,
  nickname,
  avatar,
  plan_type,
  has_finished_guide,
  region,
  registered_at,
  raw_profile_json,
  cloud_uuid_ref
`;

function findLatestCloudUuid(db: DatabaseSync, secretStore: SecretStore): string | null {
  const rows = listRowsWithCloudUuidRef(db);

  for (const row of rows) {
    const cloudUuid = getCloudUuidFromRow(secretStore, row);
    if (cloudUuid) {
      return cloudUuid;
    }
  }

  return null;
}

function listRowsWithCloudUuidRef(db: DatabaseSync): AccountSessionRow[] {
  return db
    .prepare(
      `SELECT
        ${ACCOUNT_SESSION_COLUMNS}
      FROM cloud_accounts
      WHERE cloud_uuid_ref IS NOT NULL AND trim(cloud_uuid_ref) <> ''
      ORDER BY COALESCE(last_login_at, updated_at, created_at, '') DESC`
    )
    .all() as unknown as AccountSessionRow[];
}

function getCloudUuidFromRow(secretStore: SecretStore, row: AccountSessionRow | null): string | null {
  return row?.cloud_uuid_ref ? secretStore.get(row.cloud_uuid_ref) : null;
}

/**
 * Repairs missing account contact info from the historical raw profile.
 *
 * @param db the app-state SQLite connection.
 * @param row the current cloud_accounts row.
 * @returns the account row with contact info filled in; returns the original row when there is no repairable data.
 */
function repairAccountContactFromRawProfile(db: DatabaseSync, row: AccountSessionRow | null): AccountSessionRow | null {
  if (!row?.raw_profile_json || (row.email && row.phone)) {
    return row;
  }

  const rawProfile = parseRawProfile(row.raw_profile_json);
  if (!rawProfile) {
    return row;
  }

  const email = row.email ?? readRawProfileString(rawProfile.email);
  const phone = row.phone ?? readRawProfileString(rawProfile.phoneNumber) ?? readRawProfileString(rawProfile.phone);
  if (email === row.email && phone === row.phone) {
    return row;
  }

  db.prepare("UPDATE cloud_accounts SET email = ?, phone = ?, updated_at = ? WHERE uuid = ?").run(
    email,
    phone,
    new Date().toISOString(),
    row.uuid
  );
  return {
    ...row,
    email,
    phone
  };
}

/**
 * Parses raw_profile_json.
 *
 * @param rawProfileJson the cloud_accounts.raw_profile_json string.
 * @returns an object whose fields can be read; returns null for invalid JSON or a non-object.
 */
function parseRawProfile(rawProfileJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawProfileJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function buildPersistedRawProfile(
  previous: AccountSessionRow | null,
  rawProfile: Record<string, unknown>,
  authChannel: AccountChannel | undefined
): Record<string, unknown> {
  const result = stripCloudCredential(rawProfile);
  delete result[LOCAL_AUTH_CHANNEL_FIELD];
  const persistedChannel = authChannel ?? resolveAccountAuthChannel(previous);
  if (persistedChannel) result[LOCAL_AUTH_CHANNEL_FIELD] = persistedChannel;
  return result;
}

function resolveAccountAuthChannel(row: AccountSessionRow | null): AccountChannel | null {
  return resolveExplicitAccountAuthChannel(row) ?? resolveLegacyAccountAuthChannel(row);
}

function resolveExplicitAccountAuthChannel(row: AccountSessionRow | null): AccountChannel | null {
  if (!row?.raw_profile_json) return null;
  const value = parseRawProfile(row.raw_profile_json)?.[LOCAL_AUTH_CHANNEL_FIELD];
  return value === "email" || value === "phone" ? value : null;
}

/**
 * Infers the login channel for sessions written before `_memmyAuthChannel` existed.
 *
 * Only a single bound contact is trusted: an account containing both email and phone remains
 * ambiguous and must still be rejected when a package requires a specific login channel.
 *
 * @param row the persisted account row.
 * @returns the unambiguous legacy channel, or null when it cannot be inferred safely.
 */
function resolveLegacyAccountAuthChannel(row: AccountSessionRow | null): AccountChannel | null {
  if (!row) return null;
  const rawProfile = row.raw_profile_json ? parseRawProfile(row.raw_profile_json) : null;
  const hasEmail = Boolean(row.email?.trim() || readRawProfileString(rawProfile?.email));
  const hasPhone = Boolean(
    row.phone?.trim()
    || readRawProfileString(rawProfile?.phoneNumber)
    || readRawProfileString(rawProfile?.phone)
  );
  if (hasEmail === hasPhone) return null;
  return hasEmail ? "email" : "phone";
}

/**
 * Reads account entitlements out of the persisted raw profile.
 *
 * Entitlements ride along in raw_profile_json rather than a dedicated column so the cloud can add
 * grants without a client migration, matching how every other unrecognised profile field is kept.
 *
 * @param value the raw entitlements field.
 * @returns the deduplicated non-empty grants; returns an empty array when absent or malformed.
 */
function readEntitlements(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const entries = value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
  return [...new Set(entries)];
}

/**
 * Reads a string from a raw profile field.
 *
 * @param value the candidate field value from the raw profile.
 * @returns a non-empty string; returns null for empty values or unsupported types.
 */
function readRawProfileString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return null;
}

/**
 * Converts a database row into an account profile view.
 *
 * @param row the cloud_accounts row.
 * @returns an account profile view without the cloud uuid.
 */
function toProfileView(row: AccountSessionRow): AccountProfileView {
  const rawProfile = parseRawProfile(row.raw_profile_json ?? "{}");
  return AccountProfileViewSchema.parse({
    ...CreditAccountStateSchema.parse(rawProfile ?? {}),
    userId: row.user_id,
    email: row.email,
    phoneNumber: row.phone,
    nickname: row.nickname,
    hasCloudNickname: Boolean(readRawProfileString(rawProfile?.userName)),
    avatarUrl: row.avatar,
    planType: row.plan_type,
    hasFinishedGuide: row.has_finished_guide === null ? null : row.has_finished_guide === 1,
    region: row.region,
    registeredAt: row.registered_at
  });
}

/**
 * Resolves the account registration time.
 *
 * @param previous the current cloud_accounts account row.
 * @param profile the account profile to be written this time.
 * @param now the local fallback time.
 * @returns the cloud registration time, the already-saved registration time, or the local first-write time.
 */
function resolveRegisteredAt(
  previous: AccountSessionRow | null,
  profile: AccountSessionProfileInput,
  now: string
): string {
  if (previous?.user_id === profile.userId && previous.registered_at) {
    return previous.registered_at;
  }

  return profile.registeredAt ?? now;
}

/**
 * Saves the cloud uuid and returns the business-table ref.
 *
 * @param secretStore the SecretStore instance.
 * @param accountUuid the stable account primary key.
 * @param cloudUuid the cloud login credential returned by this login.
 * @param previousRef the existing uuid ref.
 * @returns the uuid ref saved in the business table.
 */
function persistUuid(
  secretStore: SecretStore,
  accountUuid: string,
  cloudUuid: string | undefined,
  previousRef: string | null
): string | null {
  if (cloudUuid) {
    const ref = `account:${accountUuid}:cloud-uuid`;
    secretStore.set(ref, cloudUuid, { uuid: accountUuid, purpose: "cloud_uuid" });
    return ref;
  }

  return previousRef;
}

/**
 * Strips login-credential fields that may appear in the raw profile.
 *
 * @param rawProfile the raw cloud profile.
 * @returns a profile without token/uuid fields.
 */
function stripCloudCredential(rawProfile: Record<string, unknown>): Record<string, unknown> {
  const result = { ...rawProfile };
  delete result.token;
  delete result.uuid;
  return result;
}

/**
 * Converts a nullable boolean into a SQLite nullable integer.
 *
 * @param value a boolean value or null.
 * @returns 1, 0, or null.
 */
function toNullableInteger(value: boolean | null): number | null {
  if (value === null) {
    return null;
  }

  return value ? 1 : 0;
}

/**
 * Converts a verification-code key into a hashed throttle record.
 *
 * @param key the channel:identifier key passed in by AccountService.
 * @returns throttle fields ready to be persisted.
 */
function toThrottleRecord(key: string): {
  throttleKey: string;
  channel: "email" | "phone";
  identifierHash: string;
} {
  const separatorIndex = key.indexOf(":");
  const channel = key.slice(0, separatorIndex);
  const identifier = key.slice(separatorIndex + 1);
  if (channel !== "email" && channel !== "phone") {
    throw Object.assign(new Error("Unsupported verification channel"), { code: "invalid_argument" as const });
  }

  const identifierHash = createHash("sha256").update(identifier.trim().toLowerCase()).digest("hex");
  return {
    throttleKey: `${channel}:${identifierHash}`,
    channel,
    identifierHash
  };
}

/**
 * Generates the verification-code throttle primary key.
 *
 * @param key the channel:identifier key passed in by AccountService.
 * @returns a throttle key without the plaintext email/phone number.
 */
function toThrottleKey(key: string): string {
  return toThrottleRecord(key).throttleKey;
}
