import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { sideDiveStoragePath } from "../side-dive/storage.js";
import type { Vault } from "./settings.js";

/** Unpackaged runs have an isolated HOME and no login keychain. Their own
 * per-profile key is never used for the installed application. */
export function developmentVault(profile: string, userData = profile): Vault {
  const keyName = basename(sideDiveStoragePath(userData));
  function key(create: boolean) {
    const directory = join(profile, "local-keys");
    const path = join(directory, keyName);
    if (create) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const file = lstatSync(path);
    if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077 || file.size !== 32)
      throw Error("storage");
    return readFileSync(path);
  }
  return {
    async encryptStringAsync(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key(true), iv);
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    async decryptStringAsync(value) {
      const cipher = createDecipheriv("aes-256-gcm", key(false), value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      const result = Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString("utf8");
      return { result, shouldReEncrypt: false };
    },
  };
}
