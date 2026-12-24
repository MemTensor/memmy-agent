import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ContextBuilder } from "../../../src/core/agent-runtime/context.js";
import { SkillsLoader } from "../../../src/core/agent-runtime/skills.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-discovery-")); roots.push(root);
  const pluginSkillsRoot = path.join(root, "skills"), pluginDataRoot = path.join(root, "data");
  const directory = path.join(pluginDataRoot, "fixture.capture", "exports");
  fs.mkdirSync(directory, { recursive: true }); fs.mkdirSync(pluginSkillsRoot);
  const content = "---\nname: captured-example\ndescription: Run the demonstrated workflow\n---\nCall the owning plugin with the validated plan.";
  fs.writeFileSync(path.join(directory, "SKILL.md"), content);
  const index = path.join(pluginSkillsRoot, "active.json");
  const entry = { pluginId: "fixture.capture", name: "captured-example", directory,
    files: { "SKILL.md": createHash("sha256").update(content).digest("hex") } };
  fs.writeFileSync(index, JSON.stringify([entry]));
  const workspace = path.join(root, "workspace"), builtin = path.join(root, "builtin");
  const options = { pluginSkillsRoot, pluginDataRoot };
  return { root, directory, index, entry, workspace, builtin, options };
}
describe("plugin skills in conversation discovery", () => {
  it("marks generated skills unavailable when a required tool disappears", () => {
    const f = fixture(), content = "---\nname: captured-example\ndescription: A recorded task\nmetadata:\n  memmy:\n    requires:\n      tools: [write_file]\n---\nWrite the requested output.";
    fs.writeFileSync(path.join(f.directory, "SKILL.md"), content);
    f.entry.files["SKILL.md"] = createHash("sha256").update(content).digest("hex"); fs.writeFileSync(f.index, JSON.stringify([f.entry]));
    const loader = new SkillsLoader(f.workspace, f.builtin, null, f.options);
    loader.availableTools = () => [];
    expect(loader.listSkills(true)).toEqual([]); expect(loader.buildSkillsSummary()).toContain("Tool: write_file");
    loader.availableTools = () => ["write_file"]; expect(loader.listSkills(true)).toHaveLength(1);
  });
  it("discovers next-turn contributions and withdraws them immediately on disable or tampering", () => {
    const f = fixture(), loader = new SkillsLoader(f.workspace, f.builtin, null, f.options);
    expect(loader.findExplicitSkillNames("Please run $captured-example")).toEqual(["captured-example"]);
    expect(loader.buildSkillsSummary()).toContain("Run the demonstrated workflow");
    expect(loader.loadSkillsForContext(["captured-example"])).toContain("owning plugin");
    fs.writeFileSync(f.index, "[]");
    expect(loader.listSkills()).toEqual([]); expect(loader.loadSkill("captured-example")).toBeNull();
    fs.writeFileSync(f.index, JSON.stringify([f.entry]));
    expect(loader.listSkills()).toHaveLength(1);
    fs.appendFileSync(path.join(f.directory, "SKILL.md"), "modified");
    expect(loader.listSkills()).toEqual([]); expect(loader.loadSkill("captured-example")).toBeNull();
  });
  it("preserves workspace precedence, disabled skills and explicit-root isolation", () => {
    const f = fixture();
    const disabled = new SkillsLoader(f.workspace, f.builtin, ["captured-example"], f.options);
    expect(disabled.listSkills()).toEqual([]); expect(disabled.loadSkill("captured-example")).toBeNull();
    const isolated = new SkillsLoader([f.workspace, f.builtin], null, null, f.options);
    expect(isolated.listSkills()).toEqual([]); expect(isolated.loadSkill("captured-example")).toBeNull();
    const override = path.join(f.workspace, "skills", "captured-example"); fs.mkdirSync(override, { recursive: true });
    fs.writeFileSync(path.join(override, "SKILL.md"), "# Workspace override");
    const loader = new SkillsLoader(f.workspace, f.builtin, null, f.options);
    expect(loader.listSkills()).toMatchObject([{ name: "captured-example", source: "workspace" }]);
    expect(loader.loadSkill("captured-example")).toBe("# Workspace override");
  });
});

function recorded(count: number, always = false) {
  const f = fixture();
  const owner = path.join(f.options.pluginDataRoot, "teach-mode");
  const registry = path.join(owner, ".generated-skills.json");
  const sessionId = "11111111-1111-4111-a111-111111111111";
  const folder = path.join("event-sessions", sessionId);
  const evidence = "event-sessions/" + sessionId + "/events.jsonl";
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const source = { schema: "memmy.recorded-skill/v1", sessionId, pluginId: "teach-mode",
    eventsSha256: hash("events"), draftSha256: hash("draft") };
  fs.mkdirSync(path.join(owner, folder), {recursive: true});
  fs.writeFileSync(path.join(owner, folder, "session.json"), JSON.stringify({...source, id: sessionId}));
  fs.writeFileSync(path.join(owner, evidence), "events");
  const rows = Array.from({length: count}, (_,i) => {
    const name = "captured-" + String(i).padStart(3, "0");
    const directory = path.join(fs.realpathSync.native(owner), "generated-skills", name);
    fs.mkdirSync(path.join(directory, "references"), {recursive: true});
    const files: Record<string,string> = {};
    const text = "---\nname: " + name + "\ndescription: Run " + name + "\nalways: " + (always && i === 0) + "\n---\nBody " + name;
    for (const [key,value] of Object.entries({
      "SKILL.md": text, "references/source.json": JSON.stringify(source),
      "references/events.jsonl": "subset", "references/teaching-gaps.json": "{}"
    })) {
      fs.writeFileSync(path.join(directory,key), value);
      files[key] = hash(value);
    }
    const instanceId = "00000000-0000-4000-8000-" + String(i).padStart(12,"0");
    return {instanceId, name, directory, files, checks: {[evidence]: source.eventsSha256}};
  });
  fs.writeFileSync(registry,JSON.stringify(rows));
  fs.writeFileSync(f.index,JSON.stringify(rows.map(row=>({...row, pluginId:"teach-mode"}))));
  const context = new ContextBuilder({workspace:f.workspace, systemPrompt:"test"});
  context.skills = new SkillsLoader(f.workspace, f.builtin, null, f.options);
  return {...f, context, rows, registry};
}

// Do not retain the contents of repeated reads or parse results in a mock's call history.
function measure<T>(f: ReturnType<typeof recorded>, build: () => T) {
  const stats = { index:0, reads:0, parses:0, bytes:0, bundles:0 };
  const raw = fs.readFileSync(f.registry,"utf8");
  const read = fs.readFileSync, parse = JSON.parse;
  fs.readFileSync = ((...args: Parameters<typeof read>) => {
    const file = String(args[0]);
    if (file === f.index) stats.index++;
    if (file.endsWith(".generated-skills.json")) {
      stats.reads++;
      stats.bytes += Buffer.byteLength(raw);
    }
    if (file.includes("generated-skills") && file.endsWith("SKILL.md")) stats.bundles++;
    return read(...args);
  }) as typeof read;
  JSON.parse = (text, reviver) => {
    if (raw !== "[]" && text === raw) stats.parses++;
    return parse(text,reviver);
  };
  try {
    const start = performance.now();
    const value = build();
    return {stats, value, ms: Math.round((performance.now()-start)*100)/100};
  } finally {
    fs.readFileSync = read;
    JSON.parse = parse;
  }
}

describe("recording discovery within one prompt", () => {
  it.each([0,1,64])("reads each owner registry once for %i recordings", (count) => {
    const f = recorded(count);
    const {stats,value,ms} = measure(f,()=>f.context.buildSystemPromptSections());
    console.info("recording prompt",JSON.stringify({count,...stats,ms}));
    const text = value.find(s=>s.id==="skills-summary")?.content ?? "";
    expect(text.match(/\*\*captured-\d+\*\*/g) ?? []).toEqual(f.rows.map(row=>"**"+row.name+"**"));
    for(const row of f.rows) expect(text).toContain("Run "+row.name);
    expect(stats).toEqual({index:1,reads:Number(count>0),parses:Number(count>0),
      bytes:count ? fs.statSync(f.registry).size : 0, bundles:count});
  },30000);

  it("shares verified content with explicit and always sections and rechecks a stale index on the next call", () => {
    const f = recorded(3,true);
    const build = () => f.context.buildMessages({currentMessage:"run $captured-001"})[0]!.content;
    const {stats, value} = measure(f, build);
    expect(stats).toMatchObject({index:1,reads:1,parses:1,bundles:3});
    expect(value).toContain("Body captured-000");
    expect(value).toContain("Body captured-001");
    expect(value).toContain("Run captured-002");
    expect(value).not.toContain("Run captured-000");
    fs.writeFileSync(f.registry,JSON.stringify(f.rows.map((row,i)=>({...row,archived:i===0,deleting:i===1}))));
    expect(f.context.skills.loadSkill("captured-000")).toBeNull();
    expect(f.context.skills.loadSkill("captured-001")).toBeNull();
    expect(build()).not.toMatch(/captured-00[01]/);
    fs.appendFileSync(path.join(f.rows[2]!.directory,"SKILL.md"),"changed");
    expect(build()).not.toContain("captured-002");
  });

  it("isolates owners, workspace overrides, disabled skills, and failed reads between builds", () => {
    const a = recorded(2), b = recorded(2);
    const dir = path.join(a.workspace,"skills","captured-000");
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,"SKILL.md"),"# Workspace");
    a.context.skills.disabledSkills.add("captured-001");
    expect(a.context.buildSystemPrompt(["captured-000"])).toContain("# Workspace");
    expect(a.context.buildSystemPrompt()).not.toContain("captured-001");
    fs.writeFileSync(b.registry,"{");
    const bad = measure(b,()=>b.context.buildSystemPrompt());
    expect(bad.stats.reads).toBe(1);
    expect(bad.value).not.toContain("captured-");
    fs.writeFileSync(b.registry, JSON.stringify(b.rows));
    expect(b.context.buildSystemPrompt(["captured-000"])).toContain("Body captured-000");
    expect(b.context.buildSystemPrompt()).toContain("Run captured-001");
    fs.writeFileSync(b.registry, JSON.stringify([b.rows[0],b.rows[0]]));
    expect(b.context.skills.loadSkill("captured-000")).toBeNull();
  });
});
