import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import which from "which";
import YAML from "yaml";
import { isComputerHistorySupported } from "../../tools/computer-history/platform.js";
import { listPluginSkills, loadPluginSkill } from "./plugin-skills.js";

export const BUILTIN_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
export const SKILL_FRONTMATTER_RE = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/;
// Office skills remain available in the source tree, but are not part of the
// default packaged/runtime skill surface. A workspace skill with the same name
// is intentionally not filtered so users can opt in explicitly.
export const DEFAULT_DISABLED_BUILTIN_SKILLS = new Set(["docx", "pdf", "pptx", "xlsx"]);

function isBuiltinComputerHistoryUnavailable(name: string): boolean {
  return name === "computer-history" && !isComputerHistorySupported();
}

export type SkillEntry = { name: string; path: string; source: string };

/** A skill the person can pick from the composer, described in their terms. */
export type UserInvocableSkill = { name: string; title: string; description: string; source: string };

// Only names the explicit `$name` reference can reach are offered to people.
const INVOCABLE_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_TITLE_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 300;

function singleLine(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

type SkillSnapshot = {
  entries: SkillEntry[];
  load: (name: string) => string | null;
  metadata: (name: string) => Record<string, any> | null;
};

export class SkillsLoader {
  workspace: string;
  workspaceSkills: string;
  agentsSkills: string | null;
  builtinSkills: string | null;
  disabledSkills: Set<string>;
  roots: string[];
  availableTools: (() => string[]) | null = null;
  private pluginRoots: { skills?: string; data?: string } | null;

  constructor(
    workspaceOrRoots: string | string[],
    builtinSkillsDir: string | null = null,
    disabledSkills: Set<string> | string[] | null = null,
    options: { pluginSkillsRoot?: string; pluginDataRoot?: string; includePlugins?: boolean; agentsSkillsRoot?: string; includeAgents?: boolean } = {},
  ) {
    if (Array.isArray(workspaceOrRoots)) {
      this.workspace = "";
      this.roots = workspaceOrRoots.map((root) => path.resolve(root));
      this.workspaceSkills = this.roots[0] ?? "";
      this.agentsSkills = null;
      this.builtinSkills = this.roots[1] ?? null;
    } else {
      this.workspace = path.resolve(workspaceOrRoots);
      this.workspaceSkills = path.join(this.workspace, "skills");
      // A custom builtin root is an explicit isolated loader unless the shared root is supplied.
      const includeAgents = options.includeAgents ?? (builtinSkillsDir === null || options.agentsSkillsRoot !== undefined);
      this.agentsSkills = includeAgents
        ? path.resolve(options.agentsSkillsRoot ?? path.join(homedir(), ".agents", "skills")) : null;
      this.builtinSkills = builtinSkillsDir ? path.resolve(builtinSkillsDir) : BUILTIN_SKILLS_DIR;
      this.roots = [this.workspaceSkills, this.agentsSkills, this.builtinSkills].filter(Boolean) as string[];
    }
    this.disabledSkills = new Set(disabledSkills ?? []);
    this.pluginRoots = (options.includePlugins ?? !Array.isArray(workspaceOrRoots))
      ? { skills: options.pluginSkillsRoot, data: options.pluginDataRoot } : null;
  }

  private skillEntriesFromDir(base: string, source: string, skipNames: Set<string> | null = null): SkillEntry[] {
    if (!base || !fs.existsSync(base)) return [];
    const entries: SkillEntry[] = [];
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = path.join(base, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      if (skipNames?.has(entry.name)) continue;
      entries.push({ name: entry.name, path: skillFile, source });
    }
    return entries;
  }

  // One synchronous build owns this snapshot. Never put it on the loader:
  // an invocation or the next prompt must recheck the active index and files.
  snapshot(): SkillSnapshot {
    const skills = this.skillEntriesFromDir(this.workspaceSkills, "workspace");
    const knownNames = new Set(skills.map((entry) => entry.name));
    if (this.agentsSkills) {
      const agents = this.skillEntriesFromDir(this.agentsSkills, "agents", knownNames);
      skills.push(...agents);
      for (const entry of agents) knownNames.add(entry.name);
    }
    if (this.builtinSkills && fs.existsSync(this.builtinSkills)) {
      const builtins = this.skillEntriesFromDir(this.builtinSkills, "builtin", knownNames);
      skills.push(...builtins);
      for (const entry of builtins) knownNames.add(entry.name);
    }
    const contents = new Map<string, string>();
    if (this.pluginRoots) {
      const plugins = listPluginSkills(this.pluginRoots.skills, this.pluginRoots.data, (name, text) => {
        if (!knownNames.has(name) && !this.disabledSkills.has(name) && !contents.has(name)) contents.set(name, text);
      });
      skills.push(...plugins.filter(entry => !knownNames.has(entry.name)));
    }
    const entries = skills.filter((skill) => {
      if (skill.source === "builtin" && DEFAULT_DISABLED_BUILTIN_SKILLS.has(skill.name)) return false;
      if (skill.source === "builtin" && isBuiltinComputerHistoryUnavailable(skill.name)) return false;
      return !this.disabledSkills.has(skill.name);
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const byName = new Map(entries.map(entry => [entry.name, entry]));
    const load = (name: string) => {
      const entry = byName.get(name);
      if (!entry) return null;
      if (entry.source !== "plugin" && !contents.has(name)) contents.set(name, fs.readFileSync(entry.path, "utf8"));
      return contents.get(name) ?? null;
    };
    const parsed = new Map<string, Record<string, any> | null>();
    const metadata = (name: string) => {
      if (!parsed.has(name)) parsed.set(name, this.parseSkillMetadata(load(name)));
      return parsed.get(name) ?? null;
    };
    return { entries, load, metadata };
  }

  listSkills(filterUnavailable = true, snapshot = this.snapshot()): SkillEntry[] {
    if (!filterUnavailable) return snapshot.entries;
    return snapshot.entries.filter(entry => this.checkRequirements(this.parseMemmyMetadata(snapshot.metadata(entry.name)?.metadata)));
  }

  loadSkill(name: string): string | null {
    for (const root of this.roots) {
      if (root === this.builtinSkills && DEFAULT_DISABLED_BUILTIN_SKILLS.has(name)) continue;
      if (root === this.builtinSkills && isBuiltinComputerHistoryUnavailable(name)) continue;
      const skillFile = path.join(root, name, "SKILL.md");
      if (fs.existsSync(skillFile)) return fs.readFileSync(skillFile, "utf8");
    }
    return this.disabledSkills.has(name) || !this.pluginRoots ? null : loadPluginSkill(name, this.pluginRoots.skills, this.pluginRoots.data);
  }

  loadSkillsForContext(skillNames: string[], snapshot?: SkillSnapshot): string {
    const parts: string[] = [];
    for (const name of skillNames) {
      const markdown = snapshot ? snapshot.load(name) : this.loadSkill(name);
      if (markdown) parts.push(`### Skill: ${name}\n\n${this.stripFrontmatter(markdown)}`);
    }
    return parts.join("\n\n---\n\n");
  }

  buildSkillsSummary(exclude: Set<string> | string[] | null = null, snapshot = this.snapshot()): string {
    const excluded = exclude == null ? new Set<string>() : new Set(exclude);
    const lines: string[] = [];
    for (const entry of snapshot.entries) {
      if (excluded.has(entry.name)) continue;
      const fields = snapshot.metadata(entry.name);
      const meta = this.parseMemmyMetadata(fields?.metadata);
      if (meta.manualOnly) continue;
      const available = this.checkRequirements(meta);
      const desc = this.description(entry.name, fields);
      if (available) lines.push(`- **${entry.name}** - ${desc}  \`${entry.path}\``);
      else {
        const missing = this.getMissingRequirements(meta);
        lines.push(`- **${entry.name}** - ${desc}${missing ? ` (unavailable: ${missing})` : " (unavailable)"}  \`${entry.path}\``);
      }
    }
    return lines.join("\n");
  }

  getMissingRequirements(skillMeta: Record<string, any>): string {
    const requires = skillMeta.requires ?? {};
    const bins = Array.isArray(requires.bins) ? requires.bins : [];
    const env = Array.isArray(requires.env) ? requires.env : [];
    const tools = Array.isArray(requires.tools) ? requires.tools : [];
    const available = this.availableTools?.();
    return [
      ...bins.filter((cmd: string) => !commandExists(cmd)).map((cmd: string) => `CLI: ${cmd}`),
      ...env.filter((name: string) => !process.env[name]).map((name: string) => `ENV: ${name}`),
      ...(available ? tools.filter((name: string) => !available.includes(name)).map((name: string) => `Tool: ${name}`) : []),
    ].join(", ");
  }

  getSkillDescription(name: string): string {
    return this.description(name, this.getSkillMetadata(name));
  }

  private description(name: string, meta: Record<string, any> | null): string {
    return typeof meta?.description === "string" && meta.description ? meta.description : name;
  }

  stripFrontmatter(content: string): string {
    if (!content.startsWith("---")) return content;
    const match = content.match(SKILL_FRONTMATTER_RE);
    return match ? content.slice(match[0].length).trim() : content;
  }

  parseMemmyMetadata(raw: unknown): Record<string, any> {
    let data: any = raw;
    if (typeof raw === "string") {
      try {
        data = JSON.parse(raw);
      } catch {
        return {};
      }
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    const payload = data.memmy ?? {};
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  }

  checkRequirements(skillMeta: Record<string, any>): boolean {
    return this.getMissingRequirements(skillMeta) === "";
  }

  getSkillMeta(name: string): Record<string, any> {
    const rawMeta = this.getSkillMetadata(name) ?? {};
    return this.parseMemmyMetadata(rawMeta.metadata);
  }

  getAlwaysSkills(snapshot = this.snapshot()): string[] {
    return this.listSkills(true, snapshot)
      .filter((entry) => {
        const meta = snapshot.metadata(entry.name) ?? {};
        const memmy = this.parseMemmyMetadata(meta.metadata);
        return !memmy.manualOnly && Boolean(memmy.always || meta.always);
      })
      .map((entry) => entry.name);
  }

  /**
   * Lists the skills a person may start directly, with a readable title.
   *
   * Manual-only skills are left out because a GUI flow starts them with its
   * own context; `userInvocable: false` marks skills that only guide the agent.
   * The title prefers `metadata.memmy.displayName`, then the first heading of
   * the body, so a skill written in the person's language reads that way.
   */
  listUserInvocableSkills(): UserInvocableSkill[] {
    const result: UserInvocableSkill[] = [];
    const snapshot = this.snapshot();
    for (const entry of this.listSkills(true, snapshot)) {
      if (!INVOCABLE_SKILL_NAME_RE.test(entry.name)) continue;
      const content = snapshot.load(entry.name) ?? "";
      const frontmatter = snapshot.metadata(entry.name) ?? {};
      const memmy = this.parseMemmyMetadata(frontmatter.metadata);
      if (memmy.manualOnly === true || memmy.userInvocable === false || frontmatter["user-invocable"] === false) continue;
      const heading = this.stripFrontmatter(content).match(/^#[ \t]+(.+)$/m)?.[1];
      result.push({
        name: entry.name,
        title: singleLine(memmy.displayName, MAX_SKILL_TITLE_LENGTH)
          ?? singleLine(heading, MAX_SKILL_TITLE_LENGTH)
          ?? entry.name,
        description: singleLine(memmy.shortDescription, MAX_SKILL_DESCRIPTION_LENGTH)
          ?? singleLine(frontmatter.description, MAX_SKILL_DESCRIPTION_LENGTH)
          ?? "",
        source: entry.source,
      });
    }
    return result;
  }

  findExplicitSkillNames(text: string, snapshot = this.snapshot()): string[] {
    const available = new Set(this.listSkills(true, snapshot).map((entry) => entry.name));
    const matches = new Set<string>();
    for (const match of text.matchAll(/\$([a-z0-9][a-z0-9-]{0,63})(?![a-z0-9-])/gu)) {
      const name = match[1];
      if (name && available.has(name)) matches.add(name);
    }
    return [...matches];
  }

  getSkillMetadata(name: string): Record<string, any> | null {
    return this.parseSkillMetadata(this.loadSkill(name));
  }

  private parseSkillMetadata(content: string | null): Record<string, any> | null {
    if (!content?.startsWith("---")) return null;
    const match = content.match(SKILL_FRONTMATTER_RE);
    if (!match) return null;
    try {
      const parsed = YAML.parse(match[1]);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [String(key), value]));
    } catch {
      return null;
    }
  }
}

function commandExists(command: string): boolean {
  return Boolean(which.sync(command, { nothrow: true }));
}
