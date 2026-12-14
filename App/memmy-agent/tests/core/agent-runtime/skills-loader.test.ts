import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkillsLoader } from "../../../src/core/agent-runtime/skills.js";

const roots: string[] = [];
const oldPath = process.env.PATH;
const oldEnv = process.env.MEMMY_AGENT_SKILLS_TEST_ENV_VAR;

function tmpDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-skills-"));
  roots.push(root);
  return root;
}

function makeWorkspace(): { root: string; workspace: string; builtin: string } {
  const root = tmpDir();
  const workspace = path.join(root, "ws");
  const builtin = path.join(root, "builtin");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(builtin, { recursive: true });
  return { root, workspace, builtin };
}

function writeSkill(
  base: string,
  name: string,
  {
    metadataJson = undefined,
    body = "# Skill\n",
  }: {
    metadataJson?: Record<string, any>;
    body?: string;
  } = {},
): string {
  const skillDir = path.join(base, name);
  fs.mkdirSync(skillDir, { recursive: true });
  const lines = ["---"];
  if (metadataJson !== undefined) lines.push(`metadata: ${JSON.stringify({ memmy: metadataJson })}`);
  lines.push("---", "", body);
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillPath, lines.join("\n"), "utf8");
  return skillPath;
}

function addFakeBin(name: string): void {
  const binDir = path.join(tmpDir(), "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, process.platform === "win32" ? `${name}.cmd` : name);
  fs.writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", "utf8");
  if (process.platform !== "win32") fs.chmodSync(file, 0o755);
  process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
}

afterEach(() => {
  process.env.PATH = oldPath;
  if (oldEnv == null) delete process.env.MEMMY_AGENT_SKILLS_TEST_ENV_VAR;
  else process.env.MEMMY_AGENT_SKILLS_TEST_ENV_VAR = oldEnv;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("SkillsLoader listSkills", () => {
  it("discovers the single-file builtin ui-craft skill with browser visual QA", () => {
    const loader = new SkillsLoader(tmpDir(), null, null, { includeAgents: false });
    const entry = loader.listSkills(false).find((skill) => skill.name === "ui-craft");
    const content = loader.loadSkill("ui-craft");

    expect(entry).toMatchObject({ name: "ui-craft", source: "builtin" });
    expect(content).toContain("browser_navigate");
    expect(content).toContain("browser_snapshot");
    expect(content).toContain("browser_console_messages");
    expect(content).toContain("browser_network_requests");
    expect(content).toContain("browser_take_screenshot");
    expect(content).toContain("browser_resize");
    expect(content).toContain("independent static HTML");
    expect(content).toContain("permitted local `.html`/`.htm` path");
    expect(content).toContain("foreground with `yield_time_ms`");
    expect(content).toContain("terminate its Exec session after validation");
    expect(content).toContain("one-sentence visual thesis");
    expect(content).toContain("Run the anti-template review");
    expect(content).toContain("Completion gate");
    expect(fs.readdirSync(path.dirname(entry!.path))).toEqual(["SKILL.md"]);
  });

  it("ships memmy-project as a builtin skill so Memmy's own agent can find shared tasks", () => {
    const loader = new SkillsLoader(tmpDir(), null, null, { includeAgents: false });
    const entry = loader.listSkills(false).find((skill) => skill.name === "memmy-project");
    const content = loader.loadSkill("memmy-project");
    const summary = loader.buildSkillsSummary();

    expect(entry).toMatchObject({ name: "memmy-project", source: "builtin" });
    // 摘要里只有名称与描述，正文按需加载：名称必须出现在清单里，命令细节留在正文。
    expect(summary).toContain("memmy-project");
    expect(summary).not.toContain("memmy-project session search");
    expect(content).toContain("memmy-project session search");
    expect(content).toContain("memmy-project session add");
    expect(content).toContain("你运行在 Memmy 内部");
  });

  it("keeps the product memory skill removed while preserving user skills named memory", () => {
    const workspace = tmpDir();
    const loader = new SkillsLoader(workspace, null, null, { includeAgents: false });

    expect(loader.listSkills(false).map((entry) => entry.name)).not.toContain(
      "memory",
    );

    const userSkill = writeSkill(path.join(workspace, "skills"), "memory", {
      body: "# User Memory Helper",
    });
    const userLoader = new SkillsLoader(workspace, null, null, { includeAgents: false });

    expect(userLoader.listSkills(false)).toEqual(
      expect.arrayContaining([
        { name: "memory", path: userSkill, source: "workspace" },
      ]),
    );
    expect(userLoader.loadSkill("memory")).toContain("# User Memory Helper");
  });

  it("removes the builtin my skill while preserving a workspace skill with the same name", () => {
    const workspace = tmpDir();
    const builtinOnly = new SkillsLoader(workspace, null, null, { includeAgents: false });

    expect(builtinOnly.listSkills(false).map((entry) => entry.name)).not.toContain(
      "my",
    );
    expect(builtinOnly.getAlwaysSkills()).not.toContain("my");
    expect(builtinOnly.loadSkill("my")).toBeNull();

    const userSkill = writeSkill(path.join(workspace, "skills"), "my", {
      body: "# User My Helper",
    });
    const workspaceLoader = new SkillsLoader(workspace, null, null, { includeAgents: false });

    expect(workspaceLoader.listSkills(false)).toEqual(
      expect.arrayContaining([
        { name: "my", path: userSkill, source: "workspace" },
      ]),
    );
    expect(workspaceLoader.loadSkill("my")).toContain("# User My Helper");
  });

  it("returns empty when the workspace skills directory is missing", () => {
    const { workspace, builtin } = makeWorkspace();

    expect(new SkillsLoader(workspace, builtin).listSkills(false)).toEqual([]);
  });

  it("returns empty when the workspace skills directory exists but is empty", () => {
    const { workspace, builtin } = makeWorkspace();
    fs.mkdirSync(path.join(workspace, "skills"), { recursive: true });

    expect(new SkillsLoader(workspace, builtin).listSkills(false)).toEqual([]);
  });

  it("returns workspace entries with shape and source", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillsRoot = path.join(workspace, "skills");
    const skillPath = writeSkill(skillsRoot, "alpha", { body: "# Alpha" });

    expect(new SkillsLoader(workspace, builtin).listSkills(false)).toEqual([
      { name: "alpha", path: skillPath, source: "workspace" },
    ]);
  });

  it("skips non-directories and directories without SKILL.md", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillsRoot = path.join(workspace, "skills");
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.writeFileSync(path.join(skillsRoot, "not_a_dir.txt"), "x", "utf8");
    fs.mkdirSync(path.join(skillsRoot, "no_skill_md"));
    const skillPath = writeSkill(skillsRoot, "ok", { body: "# Ok" });

    const entries = new SkillsLoader(workspace, builtin).listSkills(false);

    expect(entries.map((entry) => entry.name)).toEqual(["ok"]);
    expect(entries[0].path).toBe(skillPath);
  });

  it("lets workspace skills shadow builtin skills with the same name", () => {
    const { workspace, builtin } = makeWorkspace();
    const wsPath = writeSkill(path.join(workspace, "skills"), "dup", { body: "# Workspace wins" });
    writeSkill(builtin, "dup", { body: "# Builtin" });

    const entries = new SkillsLoader(workspace, builtin).listSkills(false);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source: "workspace", path: wsPath });
  });

  it("merges workspace and builtin skills", () => {
    const { workspace, builtin } = makeWorkspace();
    const wsPath = writeSkill(path.join(workspace, "skills"), "ws_only", { body: "# W" });
    const biPath = writeSkill(builtin, "bi_only", { body: "# B" });

    expect(new SkillsLoader(workspace, builtin).listSkills(false)).toEqual([
      { name: "bi_only", path: biPath, source: "builtin" },
      { name: "ws_only", path: wsPath, source: "workspace" },
    ]);
  });

  it("omits builtin skills when the builtin directory is missing", () => {
    const { workspace, root } = makeWorkspace();
    const wsPath = writeSkill(path.join(workspace, "skills"), "solo", { body: "# S" });
    const missingBuiltin = path.join(root, "no_such_builtin");

    expect(new SkillsLoader(workspace, missingBuiltin).listSkills(false)).toEqual([
      { name: "solo", path: wsPath, source: "workspace" },
    ]);
  });

  it("excludes skills with unmet binary requirements when filtering", () => {
    const { workspace, builtin } = makeWorkspace();
    writeSkill(path.join(workspace, "skills"), "needs_bin", {
      metadataJson: { requires: { bins: ["memmy_test_fake_binary"] } },
    });

    expect(new SkillsLoader(workspace, builtin).listSkills(true)).toEqual([]);
  });

  it("includes skills whose binary requirements are met", () => {
    const { workspace, builtin } = makeWorkspace();
    addFakeBin("memmy_test_fake_binary");
    const skillPath = writeSkill(path.join(workspace, "skills"), "has_bin", {
      metadataJson: { requires: { bins: ["memmy_test_fake_binary"] } },
    });

    expect(new SkillsLoader(workspace, builtin).listSkills(true)).toEqual([
      { name: "has_bin", path: skillPath, source: "workspace" },
    ]);
  });

  it("keeps unmet requirements when filtering is disabled", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillPath = writeSkill(path.join(workspace, "skills"), "blocked", {
      metadataJson: { requires: { bins: ["memmy_test_fake_binary"] } },
    });

    expect(new SkillsLoader(workspace, builtin).listSkills(false)).toEqual([
      { name: "blocked", path: skillPath, source: "workspace" },
    ]);
  });

  it("excludes skills with unmet env requirements", () => {
    const { workspace, builtin } = makeWorkspace();
    delete process.env.MEMMY_AGENT_SKILLS_TEST_ENV_VAR;
    writeSkill(path.join(workspace, "skills"), "needs_env", {
      metadataJson: { requires: { env: ["MEMMY_AGENT_SKILLS_TEST_ENV_VAR"] } },
    });

    expect(new SkillsLoader(workspace, builtin).listSkills(true)).toEqual([]);
  });

  it("ignores non-memmy metadata namespaces for requirements", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillsRoot = path.join(workspace, "skills");
    const skillDir = path.join(skillsRoot, "legacy_namespace");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(
      skillPath,
      `---\nmetadata: ${JSON.stringify({
        openclaw: { requires: { bins: ["missing_openclaw_bin"] } },
        memmy_agent: { requires: { bins: ["missing_memmy_agent_bin"] } },
        memmyAgent: { requires: { bins: ["missing_memmy_agent_camel_bin"] } },
      })}\n---\n\n# Legacy namespace`,
      "utf8",
    );
    const loader = new SkillsLoader(workspace, builtin);

    expect(loader.listSkills(true)).toEqual([
      { name: "legacy_namespace", path: skillPath, source: "workspace" },
    ]);
  });
});

describe("SkillsLoader Computer History platform availability", () => {
  it.each(["win32", "linux"] as const)("hides builtin Computer History from all skill entry points on %s", (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const { workspace, builtin } = makeWorkspace();
    writeSkill(builtin, "computer-history", { metadataJson: { always: true }, body: "# Computer History" });
    writeSkill(builtin, "browser-helper", { body: "# Browser Helper" });
    writeSkill(builtin, "general-helper", { body: "# General Helper" });
    const loader = new SkillsLoader(workspace, builtin);

    expect(loader.listSkills(false).map((skill) => skill.name)).toEqual(["browser-helper", "general-helper"]);
    expect(loader.listSkills(true).map((skill) => skill.name)).toEqual(["browser-helper", "general-helper"]);
    expect(loader.loadSkill("computer-history")).toBeNull();
    expect(loader.getAlwaysSkills()).not.toContain("computer-history");
    expect(loader.findExplicitSkillNames("please use $computer-history")).toEqual([]);
    expect(loader.buildSkillsSummary()).not.toContain("computer-history");
    expect(loader.loadSkillsForContext(["computer-history"])).not.toContain("# Computer History");
    expect(loader.loadSkill("general-helper")).toContain("# General Helper");
  });

  it("retains all builtin Computer History entry points on macOS", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const { workspace, builtin } = makeWorkspace();
    const skillPath = writeSkill(builtin, "computer-history", { metadataJson: { always: true }, body: "# Computer History" });
    const loader = new SkillsLoader(workspace, builtin);

    expect(loader.listSkills(true)).toEqual([{ name: "computer-history", path: skillPath, source: "builtin" }]);
    expect(loader.loadSkill("computer-history")).toContain("# Computer History");
    expect(loader.getAlwaysSkills()).toContain("computer-history");
    expect(loader.findExplicitSkillNames("please use $computer-history")).toEqual(["computer-history"]);
    expect(loader.buildSkillsSummary()).toContain("computer-history");
    expect(loader.loadSkillsForContext(["computer-history"])).toContain("# Computer History");
  });

  it.each(["win32", "linux", "darwin"] as const)("preserves same-named workspace skills on %s", (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const { workspace, builtin } = makeWorkspace();
    writeSkill(builtin, "computer-history", { body: "# Builtin Computer History" });
    const skillPath = writeSkill(path.join(workspace, "skills"), "computer-history", { body: "# Custom Workspace Helper" });
    const loader = new SkillsLoader(workspace, builtin);

    expect(loader.listSkills(true)).toEqual([{ name: "computer-history", path: skillPath, source: "workspace" }]);
    expect(loader.loadSkill("computer-history")).toContain("# Custom Workspace Helper");
    expect(loader.loadSkillsForContext(["computer-history"])).not.toContain("# Builtin Computer History");
  });
});

describe("SkillsLoader disabled skills", () => {
  it("hides Office skills from the builtin surface but keeps same-named workspace skills", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const { workspace, builtin } = makeWorkspace();
    for (const name of ["docx", "pdf", "pptx", "xlsx"]) {
      writeSkill(builtin, name, { metadataJson: { always: true }, body: `# builtin ${name}` });
    }
    writeSkill(builtin, "computer-history", { body: "# Computer History" });
    const loader = new SkillsLoader(workspace, builtin);

    for (const name of ["docx", "pdf", "pptx", "xlsx"]) {
      expect(loader.listSkills(false).map((entry) => entry.name)).not.toContain(name);
      expect(loader.loadSkill(name)).toBeNull();
      expect(loader.getAlwaysSkills()).not.toContain(name);
      expect(loader.findExplicitSkillNames(`please use $${name}`)).not.toContain(name);
    }
    expect(loader.listSkills(false).map((entry) => entry.name)).toContain("computer-history");
    expect(loader.buildSkillsSummary()).toContain("computer-history");
    expect(loader.loadSkillsForContext(["docx", "computer-history"])).not.toContain("# builtin docx");
    expect(loader.loadSkillsForContext(["docx", "computer-history"])).toContain("# Computer History");

    const workspaceDocx = writeSkill(path.join(workspace, "skills"), "docx", {
      body: "# workspace docx",
    });
    const workspaceLoader = new SkillsLoader(workspace, builtin);
    expect(workspaceLoader.listSkills(false)).toEqual(
      expect.arrayContaining([{ name: "docx", path: workspaceDocx, source: "workspace" }]),
    );
    expect(workspaceLoader.loadSkill("docx")).toContain("# workspace docx");
  });

  it("only suppresses Office skills from the configured builtin root", () => {
    const { workspace, builtin, root } = makeWorkspace();
    const custom = path.join(root, "custom-skills");
    const customPptx = writeSkill(custom, "pptx", { body: "# custom pptx" });
    const loader = new SkillsLoader([path.join(workspace, "skills"), builtin, custom]);

    expect(loader.loadSkill("pptx")).toContain("# custom pptx");
    expect(loader.roots).toContain(custom);
    expect(fs.readFileSync(customPptx, "utf8")).toContain("# custom pptx");
  });

  it("excludes disabled skills from listSkills", () => {
    const { workspace, builtin } = makeWorkspace();
    writeSkill(path.join(workspace, "skills"), "alpha", { body: "# Alpha" });
    const betaPath = writeSkill(path.join(workspace, "skills"), "beta", { body: "# Beta" });

    const entries = new SkillsLoader(workspace, builtin, new Set(["alpha"])).listSkills(false);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: "beta", path: betaPath });
  });

  it("does not change results when disabled skills is empty", () => {
    const { workspace, builtin } = makeWorkspace();
    writeSkill(path.join(workspace, "skills"), "alpha", { body: "# Alpha" });
    writeSkill(path.join(workspace, "skills"), "beta", { body: "# Beta" });

    expect(new SkillsLoader(workspace, builtin, new Set()).listSkills(false)).toHaveLength(2);
  });

  it("excludes disabled skills from buildSkillsSummary", () => {
    const { workspace, builtin } = makeWorkspace();
    writeSkill(path.join(workspace, "skills"), "alpha", { body: "# Alpha" });
    writeSkill(path.join(workspace, "skills"), "beta", { body: "# Beta" });

    const summary = new SkillsLoader(workspace, builtin, new Set(["alpha"])).buildSkillsSummary();

    expect(summary).not.toContain("alpha");
    expect(summary).toContain("beta");
  });

  it("excludes disabled skills from getAlwaysSkills", () => {
    const { workspace, builtin } = makeWorkspace();
    writeSkill(path.join(workspace, "skills"), "alpha", { metadataJson: { always: true }, body: "# Alpha" });
    writeSkill(path.join(workspace, "skills"), "beta", { metadataJson: { always: true }, body: "# Beta" });

    const always = new SkillsLoader(workspace, builtin, new Set(["alpha"])).getAlwaysSkills();

    expect(always).not.toContain("alpha");
    expect(always).toContain("beta");
  });

  it("does not read always from non-memmy metadata namespaces", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillDir = path.join(workspace, "skills", "legacy_always");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nmetadata: ${JSON.stringify({ openclaw: { always: true }, memmy_agent: { always: true }, memmyAgent: { always: true } })}\n---\n\n# Legacy always`,
      "utf8",
    );

    expect(new SkillsLoader(workspace, builtin).getAlwaysSkills()).toEqual([]);
  });
});

describe("SkillsLoader manual-only skills", () => {
  it("keeps manual-only skills out of the startup summary and always-loaded set", () => {
    const { workspace, builtin } = makeWorkspace();
    writeSkill(builtin, "button-guide", {
      metadataJson: { manualOnly: true, always: true },
      body: "# Button Guide"
    });
    const loader = new SkillsLoader(workspace, builtin);

    expect(loader.buildSkillsSummary()).not.toContain("button-guide");
    expect(loader.getAlwaysSkills()).not.toContain("button-guide");
    expect(loader.listSkills(true).map((entry) => entry.name)).toContain("button-guide");
  });

  it("finds a manual-only skill only from an explicit dollar reference", () => {
    const { workspace, builtin } = makeWorkspace();
    writeSkill(builtin, "button-guide", {
      metadataJson: { manualOnly: true },
      body: "# Button Guide"
    });
    const loader = new SkillsLoader(workspace, builtin);

    expect(loader.findExplicitSkillNames("ordinary startup")).toEqual([]);
    expect(loader.findExplicitSkillNames("run $button-guide now")).toEqual(["button-guide"]);
  });
});

describe("SkillsLoader user-invocable skills", () => {
  function writeRaw(base: string, name: string, frontmatter: string[], body: string): void {
    fs.mkdirSync(path.join(base, name), { recursive: true });
    fs.writeFileSync(path.join(base, name, "SKILL.md"), ["---", ...frontmatter, "---", "", body].join("\n"), "utf8");
  }

  it("discovers shared .agents skills for both the menu and explicit execution", () => {
    const { root, workspace, builtin } = makeWorkspace();
    const agents = path.join(root, ".agents", "skills");
    writeRaw(agents, "dingtalk-shared", [
      "name: dingtalk-shared",
      "description: Use when the user asks for DWS or DingTalk operations."
    ], "# 钉钉操作\n\nUse the local dws command.");
    writeRaw(builtin, "dingtalk-shared", ["name: dingtalk-shared", "description: Old builtin."], "# Builtin");
    const loader = new SkillsLoader(workspace, builtin, null, { agentsSkillsRoot: agents, includePlugins: false });

    expect(loader.listSkills(false).find((entry) => entry.name === "dingtalk-shared"))
      .toEqual({ name: "dingtalk-shared", path: path.join(agents, "dingtalk-shared", "SKILL.md"), source: "agents" });
    expect(loader.listUserInvocableSkills()).toContainEqual({
      name: "dingtalk-shared", title: "钉钉操作",
      description: "Use when the user asks for DWS or DingTalk operations.", source: "agents"
    });
    expect(loader.findExplicitSkillNames("$dingtalk-shared")).toEqual(["dingtalk-shared"]);
    expect(loader.loadSkillsForContext(["dingtalk-shared"])).toContain("Use the local dws command.");
  });

  it("offers readable titles and leaves out agent-only and manual-only skills", () => {
    const { workspace, builtin } = makeWorkspace();
    const skills = path.join(workspace, "skills");
    writeRaw(skills, "weekly-report", ["name: weekly-report", "description: 把本周工作整理成周报。"], "# 整理周报\n\nSteps.");
    writeRaw(skills, "named", [
      "name: named",
      "description: Long trigger text written for the model.",
      `metadata: ${JSON.stringify({ memmy: { displayName: "导出报表", shortDescription: "把表格导出成 PDF。" } })}`,
    ], "# Named Skill");
    writeRaw(skills, "plain", ["name: plain", "description: |\n  Multi\n  line text"], "No heading here.");
    writeRaw(skills, "agent-guide", ["name: agent-guide", "description: Agent only.", `metadata: ${JSON.stringify({ memmy: { userInvocable: false } })}`], "# Guide");
    writeRaw(skills, "claude-style", ["name: claude-style", "description: Hidden.", "user-invocable: false"], "# Hidden");
    writeRaw(builtin, "button-guide", ["name: button-guide", "description: Button only.", `metadata: ${JSON.stringify({ memmy: { manualOnly: true } })}`], "# Button");
    writeRaw(skills, "Bad_Name", ["name: Bad_Name", "description: Unreachable by $name."], "# Bad");
    writeRaw(skills, "needs-bin", ["name: needs-bin", "description: Missing binary.", `metadata: ${JSON.stringify({ memmy: { requires: { bins: ["memmy-test-nonexistent-bin-xyz"] } } })}`], "# Needs");

    const loader = new SkillsLoader(workspace, builtin, null, { includePlugins: false });

    expect(loader.listUserInvocableSkills()).toEqual([
      { name: "named", title: "导出报表", description: "把表格导出成 PDF。", source: "workspace" },
      { name: "plain", title: "plain", description: "Multi line text", source: "workspace" },
      { name: "weekly-report", title: "整理周报", description: "把本周工作整理成周报。", source: "workspace" },
    ]);
  });

  it("keeps the agent-only builtin skills out of the composer menu", () => {
    const { workspace } = makeWorkspace();
    const names = new SkillsLoader(workspace, null, null, { includePlugins: false })
      .listUserInvocableSkills().map((skill) => skill.name);

    expect(names).toEqual(expect.arrayContaining(["cron", "skill-creator", "weather"]));
    for (const hidden of ["agent-memory-onboarding", "computer-use", "tmux", "update-setup"]) {
      expect(names).not.toContain(hidden);
    }
  });
});

describe("SkillsLoader YAML metadata", () => {
  it("parses folded descriptions in buildSkillsSummary", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillDir = path.join(workspace, "skills", "pdf");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: pdf",
        "description: >",
        "  Use this skill when visual quality and design identity matter for a PDF.",
        "  CREATE (generate from scratch): \"make a PDF\".",
        "---",
        "",
        "# PDF Skill",
      ].join("\n"),
      "utf8",
    );

    const summary = new SkillsLoader(workspace, builtin).buildSkillsSummary();

    expect(summary).toContain("pdf");
    expect(summary).toContain("visual quality");
  });

  it("parses literal descriptions in getSkillMetadata", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillDir = path.join(workspace, "skills", "multi");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: multi\ndescription: |\n  Line one of description.\n  Line two of description.\n---\n\n# Multi\n",
      "utf8",
    );

    const meta = new SkillsLoader(workspace, builtin).getSkillMetadata("multi");

    expect(meta?.description).toContain("Line one");
    expect(meta?.description).toContain("Line two");
  });

  it("keeps YAML-native types in skill metadata", () => {
    const { workspace, builtin } = makeWorkspace();
    const skillDir = path.join(workspace, "skills", "typed");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: typed",
        `metadata: ${JSON.stringify({ memmy: { requires: { bins: ["gh"] }, always: true } })}`,
        "always: true",
        "---",
        "",
        "# Typed",
      ].join("\n"),
      "utf8",
    );

    const meta = new SkillsLoader(workspace, builtin).getSkillMetadata("typed");

    expect(meta?.always).toBe(true);
    expect(typeof meta?.metadata).toBe("object");
  });
});
