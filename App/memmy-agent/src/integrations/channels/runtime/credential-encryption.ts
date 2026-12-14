// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/local-credential-encryption.ts
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  accessSync, chmodSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync
} from "node:fs";
import path from "node:path";
export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

const HEADER = Buffer.from([0x4d, 0x4d, 0x43, 0x45, 1]); // MMCE, format version 1
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const STORAGE_ERROR = "Local credential encryption is unavailable.";
const DECRYPTION_ERROR = "Stored credential cannot be decrypted; sign in again.";
const FORMAT_ERROR = "Stored credential format is unsupported; sign in again.";

/**
 * Encrypts device-local credentials without an OS credential service. A random key
 * is protected by filesystem permissions, so other processes running as this OS
 * user can still read it; this does not provide Keychain's cross-app isolation.
 */
export function createLocalCredentialEncryption(userDataPath: string): SafeStorageAdapter {
  const directory = path.join(userDataPath, "credentials");
  const keyPath = path.join(directory, "local-encryption.key");

  function hasPersistedRecords(): boolean {
    const roots = [{ directory, recursive: false }, { directory: path.join(userDataPath, "im-channels"), recursive: true }];
    while (roots.length > 0) {
      const current = roots.pop()!;
      let entries;
      try {
        entries = readdirSync(current.directory, { withFileTypes: true });
      } catch (error: unknown) {
        if (hasCode(error, "ENOENT")) continue;
        throw new Error(STORAGE_ERROR);
      }
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".local.bin")) return true;
        if (current.recursive && entry.isDirectory()) roots.push({ directory: path.join(current.directory, entry.name), recursive: true });
      }
    }
    return false;
  }

  function readKey(): Buffer | null {
    let descriptor: number;
    try {
      descriptor = openSync(keyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error: unknown) {
      if (hasCode(error, "ENOENT")) return null;
      throw new Error(STORAGE_ERROR);
    }
    try {
      const stat = fstatSync(descriptor);
      if (!stat.isFile() || stat.size !== KEY_BYTES || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
        throw new Error(STORAGE_ERROR);
      }
      const key = readFileSync(descriptor);
      if (key.length !== KEY_BYTES) throw new Error(STORAGE_ERROR);
      return key;
    } finally {
      closeSync(descriptor);
    }
  }

  function canCreateKey(): boolean {
    // Availability checks and decryption must not initialize a missing key. In
    // particular, reading an old Electron record must leave it untouched.
    if (hasPersistedRecords()) return false;
    let ancestor = directory;
    while (true) {
      try {
        if (!lstatSync(ancestor).isDirectory()) return false;
        accessSync(ancestor, constants.W_OK | constants.X_OK);
        return true;
      } catch (error: unknown) {
        if (!hasCode(error, "ENOENT")) return false;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return false;
        ancestor = parent;
      }
    }
  }

  function getOrCreateKey(): Buffer {
    const existing = readKey();
    if (existing) return existing;
    // A lost key must not silently orphan persisted credentials or IM settings.
    if (hasPersistedRecords()) throw new Error(STORAGE_ERROR);

    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error(STORAGE_ERROR);
    if (process.platform !== "win32") chmodSync(directory, 0o700);

    const temporary = path.join(directory, `.local-encryption-${randomBytes(16).toString("hex")}.tmp`);
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, randomBytes(KEY_BYTES));
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      try {
        // A hard link publishes a completely written key exclusively. Competing
        // processes use the winner's key, never an incomplete or ephemeral one.
        linkSync(temporary, keyPath);
      } catch (error: unknown) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      const persisted = readKey();
      if (!persisted) throw new Error(STORAGE_ERROR);
      return persisted;
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      try { unlinkSync(temporary); } catch { /* A failed write must not enable encryption. */ }
    }
  }

  return {
    isEncryptionAvailable() {
      try {
        return readKey() !== null || canCreateKey();
      } catch {
        return false;
      }
    },
    encryptString(value) {
      try {
        const key = getOrCreateKey();
        const nonce = randomBytes(NONCE_BYTES);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(HEADER);
        const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return Buffer.concat([HEADER, nonce, cipher.getAuthTag(), ciphertext]);
      } catch {
        throw new Error(STORAGE_ERROR);
      }
    },
    decryptString(value) {
      if (value.length < HEADER.length + NONCE_BYTES + TAG_BYTES || !value.subarray(0, HEADER.length).equals(HEADER)) {
        throw new Error(FORMAT_ERROR);
      }
      try {
        const key = readKey();
        if (!key) throw new Error(DECRYPTION_ERROR);
        const nonceEnd = HEADER.length + NONCE_BYTES;
        const tagEnd = nonceEnd + TAG_BYTES;
        const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(HEADER.length, nonceEnd));
        decipher.setAAD(HEADER);
        decipher.setAuthTag(value.subarray(nonceEnd, tagEnd));
        return Buffer.concat([decipher.update(value.subarray(tagEnd)), decipher.final()]).toString("utf8");
      } catch {
        throw new Error(DECRYPTION_ERROR);
      }
    }
  };
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
