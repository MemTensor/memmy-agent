import { lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  recordedFiles,
  recordedOwner,
  recordedSession,
  readOwnedFile,
  type RecordedEntry
} from "@memmy/agent-source-core";

function absent(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
function present(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (absent(error)) return false;
    throw error;
  }
}
function cleanDirectory(dir: string) {
  if (!present(dir)) return;
  if (realpathSync.native(dir) !== dir) throw new Error("Unsafe cleanup directory");
  if (!readdirSync(dir).length) rmdirSync(dir);
}

function clearRecording(folder: string, id: string, hash: string, copy = false) {
  if (!present(folder)) return;
  if (realpathSync.native(folder) !== folder) throw new Error("Invalid evidence directory");
  const manifest = join(folder, "session.json");
  const events = join(folder, "events.jsonl");
  if (!present(manifest) && !present(events)) return cleanDirectory(folder);
  const info = JSON.parse(readOwnedFile(manifest, 200_000).toString());
  if (info.id !== id || info.pluginId !== recordedOwner || info.eventsSha256 !== hash)
    throw new Error("Evidence ownership changed");
  if (!copy) {
    for (const name of readdirSync(folder)) {
      if (!/^export-[a-f0-9-]{36}\.json$/.test(name)) continue;
      const receipt = join(folder, name);
      const { workspace, scope, target } = JSON.parse(readOwnedFile(receipt, 16384).toString());
      if (
        !/^[a-f0-9]{64}$/.test(scope) ||
        !basename(target).startsWith(id + "-") ||
        dirname(target) !== join(realpathSync.native(workspace), ".teach-evidence", recordedOwner, scope)
      ) {
        throw new Error("Invalid evidence export receipt");
      }
      clearRecording(target, id, hash, true);
      unlinkSync(receipt);
    }
  }
  if (present(events)) {
    readOwnedFile(events, 2_000_000, hash);
    unlinkSync(events);
  }
  unlinkSync(manifest);
  cleanDirectory(folder);
}

/** The registry entry remains a non-callable tombstone until all owned files are gone. */
export function cleanRecordedSkill(
  dataRoot: string,
  entry: RecordedEntry & { deletionTarget?: string },
  registry: RecordedEntry[]
) {
  const root = join(realpathSync.native(dataRoot), recordedOwner);
  const dir = join(root, "generated-skills", entry.name);
  const [check, hash] = Object.entries(entry.checks ?? {})[0] ?? [];
  const id = check?.split("/")[1];
  if (
    !entry.deleting ||
    !entry.instanceId ||
    !recordedSession.test(entry.instanceId) ||
    !id ||
    !recordedSession.test(id) ||
    check !== "event-sessions/" + id + "/events.jsonl" ||
    !hash ||
    dir !== entry.directory ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.name)
  )
    throw new Error("Unknown cleanup target");
  if (registry.some((other) => other !== entry && other.name === entry.name)) throw new Error("Skill was replaced");
  const staged = join(dirname(dir), ".removing-" + entry.instanceId);
  function isOriginal(directory: string) {
    if (realpathSync.native(directory) !== directory) throw new Error("Unsafe skill path");
    const stat = lstatSync(directory);
    return stat.isDirectory() && entry.deletionTarget === [stat.dev, stat.ino, stat.birthtimeMs].join("/");
  }
  if (present(dir) && !present(staged) && isOriginal(dir)) {
    const owned = recordedFiles.filter((key) => present(join(dir, key)));
    // Stage only a directory whose contents we own. Extra files stay at their original paths.
    const extra =
      owned.length !== recordedFiles.length ||
      readdirSync(dir).some((key) => !["SKILL.md", "references"].includes(key)) ||
      realpathSync.native(join(dir, "references")) !== join(dir, "references") ||
      readdirSync(join(dir, "references")).some((key) => !recordedFiles.includes("references/" + key));
    for (const key of owned) {
      if (!entry.files[key]) throw new Error("Missing ownership proof");
      readOwnedFile(join(dir, key), 20_000_000, entry.files[key]);
    }
    if (extra) {
      for (const key of owned) unlinkSync(join(dir, key));
      cleanDirectory(join(dir, "references"));
    } else renameSync(dir, staged);
  }
  if (present(staged)) {
    if (!isOriginal(staged)) throw new Error("Staged skill directory changed");
    for (const key of recordedFiles) {
      const path = join(staged, key);
      if (!present(path)) continue;
      readOwnedFile(path, 20_000_000, entry.files[key]);
      unlinkSync(path);
    }
    cleanDirectory(join(staged, "references"));
    cleanDirectory(staged);
  }
  // Include disabled and temporarily invalid registrations. The host serializes publication and deletion.
  if (registry.some((other) => other !== entry && Object.hasOwn(other.checks ?? {}, check))) return;
  if (registry.some((other) => other !== entry && (!other.checks || Object.keys(other.checks).length !== 1))) {
    throw new Error("Cannot confirm recording references");
  }
  clearRecording(join(root, "event-sessions", id), id, hash);
}
