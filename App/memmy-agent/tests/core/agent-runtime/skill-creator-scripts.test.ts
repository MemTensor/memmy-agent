import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

let tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-skill-"));
  tempDirs.push(dir);
  return dir;
}

function pythonCommand(): string {
  const candidates = [process.env.PYTHON, "python3", "python"].filter(Boolean) as string[];
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (!result.error && result.status === 0) return candidate;
  }
  throw new Error("No Python interpreter found for skill-creator validation tests");
}

function writeSkill(root: string, name: string, frontmatter: string[], body = "# Skill\n\nFollow the workflow.\n"): string {
  const skillDir = path.join(root, name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), ["---", ...frontmatter, "---", "", body].join("\n"), "utf8");
  return skillDir;
}

function runValidator(skillDir: string): { status: number | null; stdout: string; stderr: string } {
  const script = path.resolve("src/skills/skill-creator/scripts/quick-validate.py");
  const result = spawnSync(pythonCommand(), [script, skillDir], { encoding: "utf8" });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe("skill creator quick validator", () => {
  it("validates the existing skill creator skill through the documented Python entrypoint", () => {
    const result = runValidator(path.resolve("src/skills/skill-creator"));

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Skill is valid!");
  });

  it("accepts valid memmy metadata", () => {
    const root = tempRoot();
    const skillDir = writeSkill(root, "memmy-metadata", [
      "name: memmy-metadata",
      "description: Validate canonical memmy metadata.",
      `metadata: ${JSON.stringify({ memmy: { always: true, manualOnly: false, requires: { bins: ["gh"], env: ["GITHUB_TOKEN"] } } })}`,
    ]);

    const result = runValidator(skillDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Skill is valid!");
  });

  it("accepts a manual-only Skill", () => {
    const root = tempRoot();
    const skillDir = writeSkill(root, "button-guide", [
      "name: button-guide",
      "description: Load only for an explicit button task.",
      `metadata: ${JSON.stringify({ memmy: { manualOnly: true } })}`,
    ]);

    const result = runValidator(skillDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Skill is valid!");
  });

  it("rejects a manual-only Skill that also requests startup loading", () => {
    const root = tempRoot();
    const skillDir = writeSkill(root, "conflicting-guide", [
      "name: conflicting-guide",
      "description: Reject conflicting load modes.",
      `metadata: ${JSON.stringify({ memmy: { manualOnly: true, always: true } })}`,
    ]);

    const result = runValidator(skillDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("cannot both be true");
  });

  it("accepts composer menu metadata and rejects malformed values", () => {
    const root = tempRoot();
    const valid = writeSkill(root, "weekly-report", [
      "name: weekly-report",
      "description: Turn this week's work into a report.",
      `metadata: ${JSON.stringify({ memmy: { displayName: "整理周报", shortDescription: "把本周工作整理成周报。", userInvocable: true } })}`,
    ]);
    expect(runValidator(valid).status).toBe(0);

    const badFlag = writeSkill(root, "bad-flag", [
      "name: bad-flag",
      "description: Reject a string flag.",
      `metadata: ${JSON.stringify({ memmy: { userInvocable: "no" } })}`,
    ]);
    const badFlagResult = runValidator(badFlag);
    expect(badFlagResult.status).not.toBe(0);
    expect(badFlagResult.stdout).toContain("userInvocable must be a boolean");

    const blankName = writeSkill(root, "blank-name", [
      "name: blank-name",
      "description: Reject a blank display name.",
      `metadata: ${JSON.stringify({ memmy: { displayName: " " } })}`,
    ]);
    const blankNameResult = runValidator(blankName);
    expect(blankNameResult.status).not.toBe(0);
    expect(blankNameResult.stdout).toContain("displayName must be a non-empty string");
  });

  it("rejects placeholder skill descriptions", () => {
    const root = tempRoot();
    const placeholder = writeSkill(root, "placeholder-skill", [
      "name: placeholder-skill",
      'description: "[TODO: fill me in]"',
    ]);

    const result = runValidator(placeholder);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("TODO placeholder");
  });

  it("rejects non-memmy metadata namespaces", () => {
    const root = tempRoot();
    const legacy = writeSkill(root, "legacy-metadata", [
      "name: legacy-metadata",
      "description: Reject legacy metadata namespaces.",
      `metadata: ${JSON.stringify({ openclaw: { always: true }, memmy_agent: { always: true } })}`,
    ]);

    const result = runValidator(legacy);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Unsupported metadata namespace");
  });

  it("rejects root files outside allowed resource directories", () => {
    const root = tempRoot();
    const badRoot = writeSkill(root, "bad-root-skill", [
      "name: bad-root-skill",
      "description: Reject unexpected root files.",
    ]);
    fs.writeFileSync(path.join(badRoot, "README.md"), "extra\n", "utf8");

    const result = runValidator(badRoot);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Unexpected file or directory in skill root");
  });
});
