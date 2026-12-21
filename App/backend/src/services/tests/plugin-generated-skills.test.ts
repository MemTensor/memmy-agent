import { existsSync, renameSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createGeneratedPluginSkills } from "../plugin-generated-skills.js";
import { listPluginSkills, loadPluginSkill } from "../../../../memmy-agent/src/core/agent-runtime/plugin-skills.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "plugin-skills-")); roots.push(root);
  const data = join(root, "data"), skills = join(root, "skills"), directory = join(data, "fixture.capture", "session", "exports");
  mkdirSync(directory, { recursive: true });
  const text = "---\nname: captured-example\ndescription: Run a demonstrated task\n---\nRun the plugin capability.";
  writeFileSync(join(directory, "SKILL.md"), text); writeFileSync(join(data, "fixture.capture", "plan.json"), "{}");
  const entry = { name: "captured-example", directory, files: { "SKILL.md": hash(text) }, checks: { "plan.json": hash("{}") } };
  const store = createGeneratedPluginSkills(data, join(skills, "active.json"));
  return { root, data, skills, directory, entry, store };
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
describe("generated plugin skill lifecycle", () => {
  it("keeps generated names separate from user/workspace and packaged static contributions", async () => {
    const f = fixture(), workspace = join(f.root, "workspace-skills");
    mkdirSync(join(workspace, f.entry.name), { recursive: true }); writeFileSync(join(workspace, f.entry.name, "SKILL.md"), "user content");
    const guarded = createGeneratedPluginSkills(f.data, join(f.skills, "guarded.json"), workspace);
    await expect(guarded.publish("fixture.capture", f.entry)).rejects.toThrow("static or workspace");
    await f.store.publish("fixture.capture", f.entry); await f.store.activate("fixture.capture");
    await expect(f.store.assertStaticNames("other", [f.entry.name])).rejects.toThrow("generated skill");
    expect(readFileSync(join(workspace, f.entry.name, "SKILL.md"), "utf8")).toBe("user content");
  });

  it("registers only active owners, deactivates without deleting data, and restores after reinstall", async () => {
    const f = fixture(); await f.store.reset(); await f.store.publish("fixture.capture", f.entry);
    expect(listPluginSkills(f.skills, f.data)).toEqual([]);
    await f.store.activate("fixture.capture"); expect(listPluginSkills(f.skills, f.data)).toHaveLength(1);
    await f.store.deactivate("fixture.capture"); expect(listPluginSkills(f.skills, f.data)).toEqual([]);
    expect(readFileSync(join(f.directory, "SKILL.md"), "utf8")).toContain("demonstrated");
    const reinstalled = createGeneratedPluginSkills(f.data, join(f.skills, "active.json"));
    await reinstalled.reset(); await reinstalled.activate("fixture.capture"); expect(listPluginSkills(f.skills, f.data)).toHaveLength(1);
  });
  it("withdraws a changed bundle or changed source plan immediately", async () => {
    const f = fixture(); await f.store.publish("fixture.capture", f.entry); await f.store.activate("fixture.capture");
    writeFileSync(join(f.data, "fixture.capture", "plan.json"), "tampered"); expect(listPluginSkills(f.skills, f.data)).toEqual([]);
    writeFileSync(join(f.data, "fixture.capture", "plan.json"), "{}");
    writeFileSync(join(f.directory, "SKILL.md"), "tampered"); expect(listPluginSkills(f.skills, f.data)).toEqual([]);
  });
  it("rejects traversal, symlinks, hash mismatches and another plugin's data", async () => {
    const f = fixture();
    await expect(f.store.publish("fixture.capture", { ...f.entry, name: "../escape" })).rejects.toThrow();
    await expect(f.store.publish("fixture.capture", { ...f.entry, files: { "../SKILL.md": hash("wrong") } })).rejects.toThrow();
    await expect(f.store.publish("fixture.capture", { ...f.entry, files: { "SKILL.md": "a".repeat(64) } })).rejects.toThrow("hash");
    mkdirSync(join(f.data, "other")); await expect(f.store.publish("other", f.entry)).rejects.toThrow("escapes");
    symlinkSync(join(f.directory, "SKILL.md"), join(f.directory, "link.md"));
    await expect(f.store.publish("fixture.capture", { ...f.entry, files: { ...f.entry.files, "link.md": f.entry.files["SKILL.md"] } })).rejects.toThrow("Unsafe");
  });
  it("removes a deleted skill from persisted contributions", async () => {
    const f = fixture(); await f.store.publish("fixture.capture", f.entry); await f.store.activate("fixture.capture");
    await f.store.remove("fixture.capture", f.entry.name); expect(listPluginSkills(f.skills, f.data)).toEqual([]);
    await f.store.activate("fixture.capture"); expect(listPluginSkills(f.skills, f.data)).toEqual([]);
  });

  it("refuses conflicting contributions from another active owner without overwriting retained skills", async () => {
    const f = fixture(); await f.store.publish("fixture.capture", f.entry); await f.store.activate("fixture.capture");
    const directory = join(f.data, "other", "exports"); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "SKILL.md"), readFileSync(join(f.directory, "SKILL.md")));
    writeFileSync(join(f.data, "other", "plan.json"), "{}");
    await expect(f.store.publish("other", { ...f.entry, directory })).rejects.toThrow("another active plugin");
    await f.store.deactivate("fixture.capture"); await f.store.publish("other", { ...f.entry, directory }); await f.store.activate("other");
    await expect(f.store.activate("fixture.capture")).rejects.toThrow("conflicts");
    expect(readFileSync(join(f.directory, "SKILL.md"), "utf8")).toContain("demonstrated");
  });
});

describe("Memmy Teach Mode user skills", () => {
  const sessionId = "11111111-1111-4111-a111-111111111111";
  const pluginId = "teach-mode";
  function recorded() {
    const f = fixture();
    const root = join(f.data, pluginId);
    const capture = join(root, "event-sessions", sessionId);
    const source = { sessionId, pluginId, schema: "memmy.recorded-skill/v1", draftSha256: hash("draft"), eventsSha256: hash("raw") };
    mkdirSync(capture, { recursive: true });
    writeFileSync(join(capture, "session.json"), JSON.stringify({ ...source, id: sessionId }));
    writeFileSync(join(capture, "events.jsonl"), "raw");
    function bundle(name: string) {
      const directory = join(root, "generated-skills", name);
      mkdirSync(join(directory, "references"), { recursive: true });
      const files: Record<string, string> = {};
      for (const [key, text] of Object.entries({ "SKILL.md": "---\nname: " + name + "\n---\n# Title",
        "references/source.json": JSON.stringify(source), "references/events.jsonl": "subset", "references/teaching-gaps.json": "{}" })) {
        writeFileSync(join(directory, key), text); files[key] = hash(text);
      }
      return { directory: realpathSync.native(directory), name, files, checks: { ["event-sessions/" + sessionId + "/events.jsonl"]: hash("raw") } };
    }
    const registry = (): Array<{ instanceId: string; name: string; archived?: boolean }> => JSON.parse(readFileSync(join(root, ".generated-skills.json"), "utf8"));
    const list = () => listPluginSkills(f.skills, f.data).map(skill => skill.name);
    return { ...f, root, capture, bundle, registry, list };
  }
  it("keeps unrelated recordings callable and manageable when a workspace name becomes occupied", async () => {
    const f = recorded(), a = f.bundle("first"), b = f.bundle("second");
    const workspace = join(f.data, "workspace"), file = join(workspace, "first", "SKILL.md");
    const restart = () => createGeneratedPluginSkills(f.data, join(f.skills, "active.json"), workspace);
    await f.store.publish(pluginId, a);
    await f.store.publish(pluginId, b);
    const [first, second] = f.registry();
    mkdirSync(join(workspace, "first"), { recursive: true });
    writeFileSync(file, "user skill");
    const store = restart();
    await store.reset();
    expect(f.list()).toEqual(["second"]);
    expect(loadPluginSkill("second", f.skills, f.data)).toContain("# Title");
    expect(loadPluginSkill("first", f.skills, f.data)).toBeNull();
    expect(f.registry()).toEqual([first, second]);
    await expect(store.publish(pluginId, a)).rejects.toThrow("static or workspace");
    await store.manage(second!.instanceId, "archive");
    expect(f.list()).toEqual([]);
    await store.manage(second!.instanceId, "reactivate");
    await store.activate(pluginId);
    expect(f.list()).toEqual(["second"]);
    expect(readFileSync(file, "utf8")).toBe("user skill");
    renameSync(file, file + ".bak");
    await store.activate(pluginId);
    expect(f.list()).toEqual(["first", "second"]);
    renameSync(file + ".bak", file);
    await store.manage(first!.instanceId, "archive");
    renameSync(file, file + ".bak");
    await restart().reset();
    expect(f.list()).toEqual(["second"]);
    expect(f.registry()[0]).toMatchObject({instanceId: first!.instanceId, archived: true});
  });

  it("excludes just the unreadable workspace path and preserves registrations even when all conflict", async () => {
    const f = recorded(), workspace = join(f.data, "workspace");
    await f.store.publish(pluginId, f.bundle("first"));
    await f.store.publish(pluginId, f.bundle("second"));
    const before = f.registry();
    mkdirSync(workspace);
    writeFileSync(join(workspace, "first"), "not a directory");
    const store = createGeneratedPluginSkills(f.data, join(f.skills, "active.json"), workspace);
    await store.reset();
    expect(f.list()).toEqual(["second"]);
    mkdirSync(join(workspace, "second"));
    const file = join(workspace, "second", "SKILL.md");
    writeFileSync(file, "user");
    await store.reset();
    expect(f.list()).toEqual([]);
    expect(f.registry()).toEqual(before);
    await store.manage(before[1]!.instanceId, "delete");
    expect(f.registry()).toEqual([before[0]]);
    expect(readFileSync(file, "utf8")).toBe("user");
    rmSync(join(workspace, "first"));
    writeFileSync(join(f.root, "generated-skills", "first", "SKILL.md"), "changed");
    await store.reset();
    expect(f.list()).toEqual([]);
  });

  it("still refuses corrupt registries, duplicate names and duplicate instance ids", async () => {
    const f = recorded();
    await f.store.publish(pluginId, f.bundle("first"));
    await f.store.publish(pluginId, f.bundle("second"));
    const [a,b] = f.registry();
    for (const entries of [[a,{}],[a,{...b,name:a!.name}],[a,{...b,instanceId:a!.instanceId}]]) {
      const file = join(f.root, ".generated-skills.json");
      writeFileSync(file, JSON.stringify(entries));
      await f.store.reset();
      expect(JSON.parse(readFileSync(join(f.skills,"active.json"),"utf8"))).toEqual([]);
      await expect(f.store.activate(pluginId)).rejects.toThrow();
      expect(readFileSync(file, "utf8")).toBe(JSON.stringify(entries));
    }
  });

  it("migrates legacy registrations once and keeps states when the plugin is absent", async () => {
    const f = recorded(), first = f.bundle("first");
    writeFileSync(join(f.root, ".generated-skills.json"), JSON.stringify([first]));
    await f.store.reset();
    const id = f.registry()[0]!.instanceId;
    expect(f.list()).toEqual(["first"]);
    await f.store.deactivate(pluginId);
    expect(f.list()).toEqual(["first"]);
    await f.store.manage(id, "archive");
    await f.store.publish(pluginId, first);
    await f.store.activate(pluginId);
    const restarted = createGeneratedPluginSkills(f.data, join(f.skills, "active.json"));
    await restarted.reset();
    expect(f.registry()[0]).toMatchObject({ instanceId: id, archived: true });
    expect(f.list()).toEqual([]);
    await restarted.manage(id, "reactivate");
    expect(f.list()).toEqual(["first"]);
    writeFileSync(join(f.capture, "events.jsonl"), "changed");
    expect(f.list()).toEqual([]);
    await expect(restarted.manage(id, "delete")).rejects.toThrow();
  });
  it("retains shared evidence through archive, cleans the last reference and isolates a new installation", async () => {
    const f = recorded(), first = f.bundle("first");
    await f.store.publish(pluginId, first);
    await f.store.publish(pluginId, f.bundle("second"));
    const [a,b] = f.registry();
    await f.store.manage(b!.instanceId, "archive");
    await f.store.manage(a!.instanceId, "delete");
    expect(readFileSync(join(f.capture, "events.jsonl"), "utf8")).toBe("raw");
    await f.store.manage(b!.instanceId, "reactivate");
    expect(f.list()).toEqual(["second"]);
    await f.store.publish(pluginId, f.bundle("first"));
    await expect(f.store.manage(a!.instanceId, "delete")).rejects.toThrow();
    await f.store.manage(b!.instanceId, "delete");
    await f.store.manage(f.registry()[0]!.instanceId, "delete");
    expect(f.registry()).toEqual([]);
    expect(() => readFileSync(join(f.capture, "events.jsonl"))).toThrow();
  });
  it("preserves shared exports and finishes an interrupted cleanup without touching a new directory", async () => {
    const f = recorded(), first = f.bundle("first");
    await f.store.publish(pluginId, first);
    await f.store.publish(pluginId, f.bundle("second"));
    const [a, b] = f.registry();
    const workspace = join(realpathSync.native(f.data), "workspace");
    const scope = hash("conversation");
    const target = join(workspace, ".teach-evidence", pluginId, scope, sessionId + "-export");
    mkdirSync(target, { recursive: true });
    for (const file of ["events.jsonl", "session.json"]) writeFileSync(join(target, file), readFileSync(join(f.capture, file)));
    writeFileSync(join(f.capture, "export-" + sessionId + ".json"), JSON.stringify({ workspace, scope, target }));
    writeFileSync(join(first.directory, "keep.txt"), "user file");
    await f.store.manage(a!.instanceId, "delete");
    expect(readFileSync(join(first.directory, "keep.txt"), "utf8")).toBe("user file");
    expect(existsSync(join(first.directory, "SKILL.md"))).toBe(false);
    expect(existsSync(join(target, "events.jsonl"))).toBe(true);
    renameSync(workspace, workspace + ".offline");
    await expect(f.store.manage(b!.instanceId, "delete")).rejects.toThrow();
    expect(f.list()).toEqual([]);
    expect(f.registry()[0]).toMatchObject({ deleting: true });
    const replacement = f.bundle("second");
    renameSync(workspace + ".offline", workspace);
    const restarted = createGeneratedPluginSkills(f.data, join(f.skills, "active.json"));
    await restarted.reset();
    expect(f.registry()).toEqual([]);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(f.capture)).toBe(false);
    expect(existsSync(join(replacement.directory, "SKILL.md"))).toBe(true);
    expect(existsSync(join(f.root, ".removed-skills", b!.instanceId))).toBe(true);
  });
  it("does not apply a stale confirmation when another registration has replaced its target", async () => {
    const f = recorded(), first = f.bundle("first");
    await f.store.publish(pluginId, first);
    const [previous] = f.registry();
    writeFileSync(join(f.root, ".generated-skills.json"), JSON.stringify([{ ...first, instanceId: sessionId }]));
    await expect(f.store.manage(previous!.instanceId, "delete")).rejects.toThrow("registry changed");
    expect(existsSync(join(first.directory, "SKILL.md"))).toBe(true);
    expect(f.list()).toEqual([]);
  });
  it("rejects drafts, altered provenance and paths outside the managed directory", async () => {
    const f = recorded(), first = f.bundle("first");
    await expect(f.store.publish(pluginId, { ...first, name: "different" })).rejects.toThrow();
    await expect(f.store.publish(pluginId, { ...first, checks: {} })).rejects.toThrow();
    expect(f.list()).toEqual([]);
  });
});
