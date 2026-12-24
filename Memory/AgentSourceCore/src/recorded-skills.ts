import { createHash } from "node:crypto";
import { join } from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { parseSkillFrontmatter } from "./skill-inventory.js";

export interface RecordedEntry {
  name: string;
  directory: string;
  files: Record<string, string>;
  checks?: Record<string, string>;
  instanceId?: string;
  archived?: boolean;
  deleting?: boolean;
}
export const recordedOwner = "teach-mode";
export const recordedFiles = ["SKILL.md", "references/source.json", "references/events.jsonl", "references/teaching-gaps.json"];
export const recordedSession = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const recordedHash = (content: Buffer | string) => createHash("sha256").update(content).digest("hex");

export function readOwnedFile(path: string, maxSize: number, hash?: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > maxSize || realpathSync.native(path) !== path) throw new Error("Invalid recorded file");
  const bytes = readFileSync(path);
  if (hash && recordedHash(bytes) !== hash) throw new Error("Recorded file changed");
  return bytes;
}

export function readRecordedEntry(dataRoot: string, entry: RecordedEntry) {
  const root = join(realpathSync.native(dataRoot), recordedOwner);
  const dir = join(root, "generated-skills", entry.name);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.name) || entry.directory !== dir
    || !entry.checks || Object.keys(entry.checks).length !== 1 || Object.keys(entry.files).length !== recordedFiles.length) {
    throw new Error("Invalid recorded skill directory or manifest");
  }
  let remaining = 20_000_000;
  const contents = new Map<string, string>();
  for (const key of recordedFiles) {
    if (!entry.files[key]) throw new Error("Missing recorded skill file");
    const bytes = readOwnedFile(join(dir, key), remaining, entry.files[key]);
    remaining -= bytes.length;
    if (key === "SKILL.md" || key === "references/source.json") contents.set(key, bytes.toString());
  }
  const body = contents.get("SKILL.md")!;
  const frontmatter = parseSkillFrontmatter(body);
  const source = JSON.parse(contents.get("references/source.json")!);
  const sessionId = String(source.sessionId);
  const events = "event-sessions/" + sessionId + "/events.jsonl";
  if (frontmatter.error || frontmatter.data.name !== entry.name || source.pluginId !== recordedOwner
    || source.schema !== "memmy.recorded-skill/v1" || !recordedSession.test(sessionId)
    || !/^[a-f0-9]{64}$/.test(source.draftSha256) || !entry.checks[events]
    || entry.checks[events] !== source.eventsSha256) throw new Error("Invalid recording provenance");
  const sessionPath = join(root, "event-sessions", sessionId, "session.json");
  const session = JSON.parse(readOwnedFile(sessionPath, 200_000).toString());
  if (session.id !== sessionId || session.pluginId !== recordedOwner || session.eventsSha256 !== source.eventsSha256) {
    throw new Error("Invalid recording owner");
  }
  readOwnedFile(join(root, events), 2_000_000, source.eventsSha256);
  return {
    sessionId, body, eventsSha256: String(source.eventsSha256), draftSha256: String(source.draftSha256),
    updatedAt: lstatSync(join(dir, "SKILL.md")).mtime.toISOString()
  };
}
