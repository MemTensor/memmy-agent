import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sideDiveStoragePath } from "./storage.js";
import type { SideDivePreferences } from "@memmy/desktop-interface";
import { panelLayout } from "./panel-layout.js";
import { defaults, settingsPatch } from "./contract.js";
import type { Conversation } from "./model-protocol.js";

export const dialogueLimit = 18;
// Preserve the existing on-disk history budget. Keep whole messages, with
// no separate length limit on the user's request or the model's answer.
const dialogueFileLimit = 865_154;

export class SideDivePreferencesStore {
  readonly directory: string;
  private file: string;
  private historyFile: string;
  constructor(root: string, owner: string) {
    const id = createHash("sha256").update(owner).digest("hex");
    this.directory = join(sideDiveStoragePath(root), id);
    this.file = join(this.directory, "preferences.json");
    this.historyFile = join(this.directory, "conversation.json");
  }
  read(): SideDivePreferences {
    try {
      if (existsSync(this.file)) {
        const stat = lstatSync(this.file);
        if (stat.isFile() && stat.size < 20000) {
          // Both legacy speeds start with thinking off. "default" was saved even
          // when the user had never made a choice, so it is not an opt-in.
          const { connection: legacy, modelSpeed: _legacySpeed, systemShortcuts: _legacyShortcuts, ...values } =
            JSON.parse(readFileSync(this.file, "utf8"));
          // Never carry a personal provider's microphone choice into a managed session.
          if (legacy !== undefined) delete values.realtimeAudio;
          return { ...defaults, ...settingsPatch.parse(values) };
        }
      }
    } catch {
      /* Ignore incomplete local settings. Never read another account. */
    }
    return { ...defaults };
  }
  save(value: SideDivePreferences) {
    const { connection: _derived, ...preferences } = value;
    this.write(this.file, settingsPatch.parse(preferences));
  }
  readHistory(): Conversation[] {
    try {
      const stat = lstatSync(this.historyFile);
      if (!stat.isFile() || stat.size > dialogueFileLimit) return [];
      const value: unknown = JSON.parse(readFileSync(this.historyFile, "utf8"));
      return Array.isArray(value) ? this.dialogue(value) : [];
    } catch {
      return [];
    }
  }
  saveHistory(history: readonly Conversation[]) {
    try {
      this.write(this.historyFile, this.dialogue(history));
    } catch {
      // Keep using the active conversation if local storage is unavailable.
    }
  }
  private dialogue(history: readonly unknown[]): Conversation[] {
    const entries: Conversation[] = [];
    for (const item of history) {
      if (!item || typeof item !== "object" || !("speaker" in item) || !("message" in item)) continue;
      const { speaker, message } = item;
      if ((speaker === "user" || speaker === "assistant") && typeof message === "string" && message.trim())
        entries.push({ speaker, message });
    }
    const recent = entries.slice(-dialogueLimit);
    let bytes = 2;
    for (let i = recent.length - 1; i >= 0; i--) {
      bytes += Buffer.byteLength(JSON.stringify(recent[i])) + (i === recent.length - 1 ? 0 : 1);
      if (bytes > dialogueFileLimit) return recent.slice(i + 1);
    }
    return recent;
  }
  private write(file: string, value: unknown) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const tmp = file + "." + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}

export type Area = { x: number; y: number; width: number; height: number };
export function panelLocation(position: SideDivePreferences["position"], area: Area, height: number, withAction = false): Area {
  // Give the centred 448px transcript room for a trailing action without
  // moving the original panel centre. Edge panels only need one extra side.
  const preferred = withAction ? (position === "center" ? 865 : 677) : 509;
  const width = Math.max(1, Math.min(preferred, Math.floor(area.width) - 24));
  const left = position === "center" ? (area.width - width) / 2 : position === "right" ? area.width - width : 0;
  return {
    x: Math.round(area.x + left),
    y: area.y + 1,
    width,
    height: Math.min(panelLayout(position, area.height).maxHeight, Math.max(64, Math.ceil(height))),
  };
}
export function snap(x: number, area: Area): SideDivePreferences["position"] {
  const relative = (x - area.x) / area.width;
  return relative < 0.33 ? "left" : relative > 0.67 ? "right" : "center";
}
