import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_OBSERVATION_SETTINGS,
  ObservationSettingsError,
  parseObservationSettings,
  type ObservationSettings,
} from "./observation-settings.js";

export function defaultSettingsFile(): string {
  const home = process.env.MEMMY_HOME?.trim() || path.join(os.homedir(), ".memmy");
  return path.join(home, "computer-history", "observation-settings.json");
}

export function readRecorderPolicy(file: string | undefined, occurredAt?: number): ObservationSettings {
  if (!file) return DEFAULT_OBSERVATION_SETTINGS;
  try {
    if (occurredAt === undefined) return parseObservationSettings(JSON.parse(fs.readFileSync(file, "utf8")));
    const fd = fs.openSync(file, "r");
    try {
      // Settings are published by rename. A newer policy cannot authorize
      // a WeChat observation that was already in flight when the rule changed.
      if (Math.ceil(fs.fstatSync(fd).mtimeMs) >= occurredAt) {
        throw new Error("Observation policy changed after the event");
      }
      return parseObservationSettings(JSON.parse(fs.readFileSync(fd, "utf8")));
    } finally { fs.closeSync(fd); }
  } catch {
    // An explicit policy that is temporarily unreadable must not revert to
    // recording everything. The next event retries the current file.
    return { memory: { syncEnabled: false }, observation: {
      defaultApplicationBehavior: "do_not_observe",
      defaultURLBehavior: "do_not_observe",
      rules: [],
    } };
  }
}

/**
 * Persists the observation policy.
 *
 * Reads are forgiving — a missing or corrupt file falls back to the safe
 * default rather than leaving the recorder without a policy. Writes are strict:
 * the document is validated in full, because a write replaces the previous one.
 */
export class ObservationSettingsStore {
  private readonly file: string;

  constructor(file?: string) {
    this.file = file ?? defaultSettingsFile();
  }

  get filePath(): string {
    return this.file;
  }

  read(): ObservationSettings {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch {
      return structuredClone(DEFAULT_OBSERVATION_SETTINGS);
    }
    try {
      return parseObservationSettings(JSON.parse(raw));
    } catch {
      return structuredClone(DEFAULT_OBSERVATION_SETTINGS);
    }
  }

  write(input: unknown): ObservationSettings {
    const settings = parseObservationSettings(input);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // The recorder reads this file for each event. Publish a complete policy
    // in one rename so a concurrent read never sees half a JSON document.
    const temporaryFile = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporaryFile, `${JSON.stringify(settings, null, 2)}\n`, {
        encoding: "utf8", mode: 0o600, flag: "wx",
      });
      fs.renameSync(temporaryFile, this.file);
    } finally {
      try { fs.rmSync(temporaryFile, { force: true }); } catch { /* Preserve the write error. */ }
    }
    return settings;
  }
}

export { ObservationSettingsError };
