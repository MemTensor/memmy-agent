import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  maskAccountIdentifier,
  readSharedProjectAccounts,
  resolveAppDatabasePath
} from "../../../src/entrypoints/frontend-bridge/shared-project-accounts.js";

const tmpDirs: string[] = [];

function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-shared-accounts-"));
  tmpDirs.push(dir);
  return dir;
}

function writeAppDatabase(root: string, input: {
  activeAccountId?: string | null;
  accounts?: Array<{ userId: string; nickname?: string | null; phone?: string | null; email?: string | null }>;
} = {}): string {
  const databasePath = path.join(root, "app.sqlite");
  const db = new Database(databasePath);
  try {
    db.exec(`
      CREATE TABLE app_settings (id TEXT PRIMARY KEY, active_uuid TEXT);
      CREATE TABLE cloud_accounts (user_id TEXT, nickname TEXT, phone TEXT, email TEXT);
    `);
    db.prepare("INSERT INTO app_settings (id, active_uuid) VALUES ('default', ?)").run(input.activeAccountId ?? null);
    const insert = db.prepare(
      "INSERT INTO cloud_accounts (user_id, nickname, phone, email) VALUES (?, ?, ?, ?)"
    );
    for (const account of input.accounts ?? []) {
      insert.run(account.userId, account.nickname ?? null, account.phone ?? null, account.email ?? null);
    }
  } finally {
    db.close();
  }
  return databasePath;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("readSharedProjectAccounts", () => {
  it("names the other account the way the account row in settings does", () => {
    const root = tmpRoot();
    const databasePath = writeAppDatabase(root, {
      activeAccountId: "2102247370314383361",
      accounts: [
        { userId: "2117953314485960706", nickname: "孙落", phone: "19921483685" },
        { userId: "2102247370314383361", nickname: "孙起", phone: "15996303138" }
      ]
    });

    const shared = readSharedProjectAccounts(["2117953314485960706", "2102247370314383361"], { databasePath });

    expect(shared?.currentBound).toBe(true);
    expect(shared?.accounts).toEqual([
      { accountId: "2117953314485960706", nickname: "孙落", identifier: "199****3685", current: false },
      { accountId: "2102247370314383361", nickname: "孙起", identifier: "159****3138", current: true }
    ]);
  });

  it("falls back to the account id when this machine has no profile for it", () => {
    const root = tmpRoot();
    const databasePath = writeAppDatabase(root, { activeAccountId: "someone-else" });

    const shared = readSharedProjectAccounts(["removed-account"], { databasePath });

    expect(shared).toEqual({
      accounts: [{ accountId: "removed-account", nickname: null, identifier: null, current: false }],
      currentBound: false
    });
  });

  it("returns null when there is no app database to read, so the caller keeps the generic message", () => {
    expect(readSharedProjectAccounts(["someone"], { databasePath: path.join(tmpRoot(), "missing.sqlite") })).toBeNull();
    expect(readSharedProjectAccounts([])).toBeNull();
  });

  it("masks emails like the settings row as well", () => {
    const root = tmpRoot();
    const databasePath = writeAppDatabase(root, {
      accounts: [{ userId: "email-account", nickname: "Q", email: "q@example.com" }]
    });

    const shared = readSharedProjectAccounts(["email-account"], { databasePath });

    expect(shared?.accounts[0]?.identifier).toBe("q***@example.com");
  });
});

describe("resolveAppDatabasePath", () => {
  it("prefers the path the desktop passes to the agent gateway", () => {
    expect(resolveAppDatabasePath({ MEMMY_APP_DATABASE: "/tmp/custom.sqlite" } as NodeJS.ProcessEnv))
      .toBe("/tmp/custom.sqlite");
  });
});

describe("maskAccountIdentifier", () => {
  it("keeps the same digits visible as the account row", () => {
    expect(maskAccountIdentifier("19921483685")).toBe("199****3685");
    expect(maskAccountIdentifier("")).toBeNull();
  });
});
