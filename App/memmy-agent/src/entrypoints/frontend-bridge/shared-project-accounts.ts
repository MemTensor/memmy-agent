/**
 * Which accounts on this machine still bind a local project to a collaboration project.
 *
 * Shared bindings are stored per account: `~/.memmy/projects/<cloud project id>/links.json` keeps the `accountId`
 * and the `localProjectId` it points at. That file has no nickname, so the person is told which account it is by
 * reading the profile this machine cached for that account at its last login (`cloud_accounts` in the app
 * database). Everything here is best-effort: when the database cannot be read, callers fall back to the generic
 * message instead of failing the removal check.
 */
import Database from "better-sqlite3";
import os from "node:os";
import path from "node:path";

/** Desktop passes the app database path to the agent gateway on startup. */
export const APP_DATABASE_ENV = "MEMMY_APP_DATABASE";

export type SharedProjectAccount = {
  /** Account id recorded in the collaboration links file. */
  accountId: string;
  /** Nickname cached by that account's last login on this machine. */
  nickname: string | null;
  /** Masked phone number or email, formatted like the account row in settings. */
  identifier: string | null;
  /** Whether this is the account signed in right now. */
  current: boolean;
};

export type SharedProjectAccounts = {
  accounts: SharedProjectAccount[];
  /** True when at least one binding belongs to the account signed in right now. */
  currentBound: boolean;
};

export type ReadSharedProjectAccountsOptions = {
  env?: NodeJS.ProcessEnv;
  databasePath?: string;
};

type AccountRow = {
  user_id: string | null;
  nickname: string | null;
  phone: string | null;
  email: string | null;
};

/**
 * Resolves the app database path the same way the desktop backend does, so a standalone gateway still finds the
 * profiles cached on this machine.
 *
 * @param env Process environment.
 * @returns Absolute path, or null when the machine has no app database.
 */
export function resolveAppDatabasePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env[APP_DATABASE_ENV]?.trim();
  if (configured) {
    return configured;
  }

  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Memmy", "app.sqlite");
  }

  if (process.platform === "win32") {
    return path.join(env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "Memmy", "app.sqlite");
  }

  return path.join(env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "Memmy", "app.sqlite");
}

/**
 * Reads the cached nickname and masked identifier of the given accounts.
 *
 * @param accountIds Account ids taken from the collaboration links files.
 * @param options Environment and database override, used by tests.
 * @returns Labels plus whether the current account is among them, or null when nothing could be read.
 */
export function readSharedProjectAccounts(
  accountIds: readonly string[],
  options: ReadSharedProjectAccountsOptions = {}
): SharedProjectAccounts | null {
  const ids = [...new Set(accountIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  const databasePath = options.databasePath ?? resolveAppDatabasePath(options.env ?? process.env);
  if (!databasePath || ids.length === 0) {
    return null;
  }

  let db: Database.Database | null = null;
  try {
    // Read-only and short-lived: the desktop backend owns this database and may be writing it at the same time.
    db = new Database(databasePath, { readonly: true, fileMustExist: true, timeout: 3_000 });
    const activeAccountId = db
      .prepare("SELECT active_uuid FROM app_settings WHERE id = 'default'")
      .get() as { active_uuid?: string | null } | undefined;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT user_id, nickname, phone, email FROM cloud_accounts WHERE user_id IN (${placeholders})`
      )
      .all(...ids) as AccountRow[];

    const byId = new Map<string, AccountRow>();
    for (const row of rows) {
      if (row.user_id) byId.set(row.user_id.trim(), row);
    }

    const accounts: SharedProjectAccount[] = ids.map((accountId) => {
      const row = byId.get(accountId);
      return {
        accountId,
        nickname: row?.nickname?.trim() || null,
        identifier: maskAccountIdentifier(row?.phone?.trim() || row?.email?.trim() || ""),
        current: activeAccountId?.active_uuid?.trim() === accountId
      };
    });

    // A binding can outlive the profile this machine cached for its account (an app database rebuilt, or the account
    // removed here while its links stay). The id is logged so a report can still be traced; it is never shown to the
    // person, to whom it means nothing.
    const unnamed = accounts.filter((account) => !account.nickname && !account.identifier);
    if (unnamed.length > 0) {
      console.warn(`Shared project accounts without a cached profile: ${unnamed.map((account) => account.accountId).join(", ")}`);
    }

    return {
      accounts,
      currentBound: accounts.some((account) => account.current)
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Closing is best-effort; the label was already read.
    }
  }
}

/**
 * Masks a phone number or an email exactly like the account row in settings
 * (`App/frontend/desktop/src/utils/mask-account-identifier.ts`), so the same account reads the same in both places.
 *
 * @param identifier Phone number or email address.
 * @returns Masked text, or null when there is nothing to show.
 */
export function maskAccountIdentifier(identifier: string): string | null {
  const normalized = identifier.trim();
  if (!normalized) {
    return null;
  }

  if (normalized.includes("@")) {
    const atIndex = normalized.indexOf("@");
    if (atIndex <= 0) return normalized;
    const domain = normalized.slice(atIndex + 1);
    if (!domain) return normalized;
    return `${normalized.slice(0, 1)}***@${domain}`;
  }

  const digits = normalized.replace(/\D/g, "");
  if (!digits) {
    return null;
  }
  if (digits.length >= 7) {
    return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  }
  if (digits.length <= 2) {
    return "*".repeat(digits.length);
  }
  return `${digits.slice(0, 1)}${"*".repeat(digits.length - 2)}${digits.slice(-1)}`;
}
