/** Persistent generated contributions; the active index contains no executable code. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, lstat, realpath } from "node:fs/promises";
import { join, resolve, relative, isAbsolute, sep } from "node:path";
import { recordedOwner, readRecordedEntry } from "@memmy/agent-source-core";
import { cleanRecordedSkill } from "./recorded-skill-cleanup.js";
import { z } from "zod";

const Entry = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  directory: z.string().min(1), files: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
  checks: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).optional() });
const Registration = Entry.extend({ instanceId: z.string().uuid().optional(), archived: z.boolean().optional(), deleting: z.boolean().optional(), deletionTarget: z.string().optional() });
type Entry = z.infer<typeof Registration>;
export interface GeneratedPluginSkills {
  publish(pluginId: string, input: unknown): Promise<void>;
  assertStaticNames(pluginId: string, names: readonly string[]): Promise<void>;
  remove(pluginId: string, name: string): Promise<void>;
  activate(pluginId: string): Promise<void>;
  deactivate(pluginId: string): Promise<void>;
  manage(instanceId: string, action: "archive" | "reactivate" | "delete"): Promise<void>;
  reset(): Promise<void>;
}

export function createGeneratedPluginSkills(dataRoot: string, indexPath: string, staticSkillsRoot?: string): GeneratedPluginSkills {
  const active = new Set<string>();
  const entries = new Map<string, Entry[]>();
  let pending: Promise<unknown> = Promise.resolve();
  const serial = <T>(operation: () => Promise<T>) => {
    const next = pending.catch(() => undefined).then(operation); pending = next; return next;
  };
  const file = (id: string) => join(dataRoot, id, ".generated-skills.json");
  const assertWorkspaceName = async (name: string) => {
    if (!staticSkillsRoot) return;
    try { await lstat(join(staticSkillsRoot, name, "SKILL.md")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    throw new Error("Generated skill name conflicts with an existing static or workspace skill");
  };
  // The registry owns every recording. Workspace precedence only affects the
  // active index and is re-evaluated whenever that index is replaced.
  const flush = async () => {
    const index: Array<Entry & { pluginId: string }> = [];
    for (const pluginId of active) {
      for (const entry of entries.get(pluginId) ?? []) {
        if (pluginId === recordedOwner) {
          if (!entry.instanceId || entry.archived || entry.deleting) continue;
          try {
            await assertWorkspaceName(entry.name);
            readRecordedEntry(dataRoot, entry);
          } catch {
            // A conflict or an unreadable path only disqualifies this entry.
            continue;
          }
        }
        index.push({ pluginId, ...entry });
      }
    }
    await atomic(indexPath, index);
  };
  const saveRecorded = async (next: Entry[]) => {
    await atomic(file(recordedOwner), next);
    entries.set(recordedOwner, next);
    active.add(recordedOwner);
    await flush();
  };
  const finishDelete = async (entry: Entry[], target: Entry) => {
    // A fast delete can finish between two catalog reads. Keep only the opaque
    // deletion receipt so a disconnected catalog can distinguish it from revocation.
    if (!target.instanceId) throw new Error("Missing recorded skill identity");
    const receipts=join(await realpath(dataRoot),recordedOwner,".removed-skills");
    await mkdir(receipts,{recursive:true,mode:0o700});
    if(await realpath(receipts)!==receipts)throw new Error("Invalid removal receipt directory");
    await atomic(join(receipts,target.instanceId),true);
    cleanRecordedSkill(dataRoot, target, entry);
    await saveRecorded(entry.filter(item => item !== target));
  };
  const restoreRecorded = async () => {
    const stored = await readJson(file(recordedOwner), []);
    if (!Array.isArray(stored)) throw new Error("Invalid recorded skill registry");
    const restored = stored.map(item => Registration.safeParse(item)).flatMap(r => r.success ? [r.data] : []);
    if (restored.length !== stored.length || new Set(restored.flatMap(item => item.instanceId ? [item.instanceId] : [])).size !== restored.filter(item => item.instanceId).length) throw new Error("Incomplete recorded skill registry");
    const names = new Set<string>();
    for (const item of restored) {
      if (names.has(item.name)) throw new Error("Duplicate recorded skill registration");
      names.add(item.name);
    }
    if (restored.some(item => !item.instanceId)) {
      for (const item of restored) item.instanceId ??= randomUUID();
      await saveRecorded(restored);
    } else {
      entries.set(recordedOwner, restored);
      active.add(recordedOwner);
    }
    for (const item of restored.filter(item => item.deleting)) {
      try { await finishDelete(entries.get(recordedOwner)!, item); } catch { /* Keep pending until the files are available again. */ }
    }
  };
  return {
    manage: (instanceId, action) => serial(async () => {
      const all = entries.get(recordedOwner) ?? [];
      const stored = z.array(Registration).parse(await readJson(file(recordedOwner), []));
      if (JSON.stringify(stored) !== JSON.stringify(z.array(Registration).parse(all))) throw new Error("Skill registry changed; reload");
      const item = all.find(entry => entry.instanceId === instanceId);
      if (!item || all.filter(e => e.instanceId === instanceId).length !== 1) throw new Error("Unknown recorded skill");
      if (item.deleting && action !== "delete") throw new Error("Removal pending");
      if (!item.deleting) readRecordedEntry(dataRoot, item);
      const target = { ...item, archived: action !== "reactivate", deleting: action === "delete" };
      if (!item.deleting && target.deleting) {
        const directory=await lstat(item.directory);
        target.deletionTarget=[directory.dev,directory.ino,directory.birthtimeMs].join("/");
      }
      const next = all.map(entry => entry === item ? target : entry);
      await saveRecorded(next);
      if (target.deleting) await finishDelete(next, target);
    }),
    assertStaticNames: (id, names) => serial(async () => {
      const own = entries.get(id) ?? z.array(Registration).parse(await readJson(file(id), []));
      if (own.some(entry => names.includes(entry.name)) || [...active].some(owner => owner !== id && entries.get(owner)?.some(entry => names.includes(entry.name)))) {
        throw new Error("Static skill name conflicts with a retained generated skill");
      }
    }),
    publish: (id, raw) => serial(async () => {
      const entry = Entry.parse(raw), root = await realpath(join(dataRoot, id));
      await assertWorkspaceName(entry.name);
      entry.directory = await realpath(entry.directory);
      descendant(root, entry.directory);
      if (!Object.hasOwn(entry.files, "SKILL.md") || Object.keys(entry.files).length > 100) throw new Error("Invalid generated skill bundle");
      let bytes = 0;
      for (const [name, hash] of Object.entries(entry.files)) {
        const target = resolve(entry.directory, name); descendant(entry.directory, target);
        if (name.includes("\\") || await realpath(target) !== target) throw new Error("Unsafe generated skill path");
        const stat = await lstat(target);
        if (!stat.isFile() || stat.isSymbolicLink() || (bytes += stat.size) > 20_000_000) throw new Error("Invalid generated skill file");
        if (createHash("sha256").update(await readFile(target)).digest("hex") !== hash) throw new Error("Generated skill hash mismatch");
      }
      const all = entries.get(id) ?? z.array(Registration).parse(await readJson(file(id), []));
      if ([...active].some(owner => owner !== id && entries.get(owner)?.some(other => other.name === entry.name))) throw new Error("Generated skill name is already used by another active plugin");
      for (const [name, hash] of Object.entries(entry.checks ?? {})) {
        const target = resolve(root, name); descendant(root, target);
        if (await realpath(target) !== target || !(await lstat(target)).isFile()
          || createHash("sha256").update(await readFile(target)).digest("hex") !== hash) throw new Error("Generated skill evidence mismatch");
      }
      if (all.length >= 10_000 && !all.some(e => e.name === entry.name)) throw new Error("Generated skill limit reached");
      if (id === recordedOwner) {
        const previous = all.find(item => item.name === entry.name);
        readRecordedEntry(dataRoot, entry);
        if (previous && (previous.deleting || previous.files["references/source.json"] !== entry.files["references/source.json"])) {
          throw new Error("A different recording already owns this name");
        }
        return saveRecorded([...all.filter(item => item !== previous), {
          ...entry, instanceId: previous?.instanceId ?? randomUUID(), archived: previous?.archived ?? false
        }]);
      }
      const next = [...all.filter(e => e.name !== entry.name), entry]; entries.set(id, next);
      await atomic(file(id), next); await flush();
    }),
    remove: (id, name) => serial(async () => {
      if (id === recordedOwner) throw new Error("Manage published user skills from the skill library");
      const all = entries.get(id) ?? z.array(Registration).parse(await readJson(file(id), []));
      const next = all.filter(e => e.name !== name); entries.set(id, next);
      await atomic(file(id), next); await flush();
    }),
    activate: id => serial(async () => {
      if (id === recordedOwner) { await restoreRecorded(); await flush(); return; }
      const restored = z.array(Registration).parse(await readJson(file(id), []));
      for (const entry of restored) await assertWorkspaceName(entry.name);
      if ([...active].some(owner => owner !== id && entries.get(owner)?.some(other => restored.some(entry => entry.name === other.name)))) throw new Error("Generated skill name conflicts with another active plugin");
      entries.set(id, restored);
      active.add(id); await flush();
    }),
    deactivate: id => serial(async () => { if (id !== recordedOwner) active.delete(id); await flush(); }),
    reset: () => serial(async () => { active.clear();
      try { await restoreRecorded(); } catch { active.delete(recordedOwner); entries.delete(recordedOwner); }
      await flush(); })
  };
}
function descendant(root: string, target: string) {
  const value = relative(root, target);
  if (!value || value === ".." || value.startsWith(`..${sep}`) || isAbsolute(value)) throw new Error("Generated skill escapes plugin data directory");
}
async function readJson(file: string, fallback: unknown) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw e; }
}
async function atomic(file: string, value: unknown) {
  await mkdir(resolve(file, ".."), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, file);
}
