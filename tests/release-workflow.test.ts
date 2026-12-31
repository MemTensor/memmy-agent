import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

const repoRoot = resolve(import.meta.dirname, "..");
const legacyWorkflowPath = resolve(repoRoot, ".github/workflows/github-release.yml");
const draftWorkflowPath = resolve(repoRoot, ".github/workflows/github-draft-release-v2.yml");
const releaseCompareScriptPath = resolve(repoRoot, "scripts/build-release-compare.mjs");
const ossIntegrityScriptPath = resolve(repoRoot, "scripts/internal/shared/oss-object-integrity.mjs");
const draftSource = readFileSync(draftWorkflowPath, "utf8");
const releaseCompareSource = readFileSync(releaseCompareScriptPath, "utf8");
const ossIntegritySource = readFileSync(ossIntegrityScriptPath, "utf8");
const draftWorkflow = YAML.parse(draftSource);
const draftJob = draftWorkflow.jobs.release;
const draftSteps = draftJob.steps as Array<Record<string, unknown>>;
const draftScript = (name: string) =>
  String(draftSteps.find((step) => step.name === name)?.run ?? "");
const heredocBodies = (script: string, marker: string) => {
  const lines = script.split(/\r?\n/);
  const bodies: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes(`<<'${marker}'`)) continue;

    const body: string[] = [];
    let cursor = index + 1;
    for (; cursor < lines.length; cursor += 1) {
      if (lines[cursor] === marker) break;
      body.push(lines[cursor]);
    }

    expect(cursor, `unterminated heredoc ${marker}`).toBeLessThan(lines.length);
    bodies.push(body.join("\n"));
    index = cursor;
  }

  return bodies;
};
const packagingConfigs = [
  "electron-builder.yml",
  "electron-builder.unsigned.yml",
  "electron-builder.win.yml",
  "electron-builder.win.unsigned.yml",
];
const memmyVersionedManifests = [
  "App/memmy-agent/package.json",
  "App/shell/desktop/package.json",
];

function readJson(relativePath: string): {
  version?: string;
  packages?: Record<string, { version?: string }>;
} {
  return JSON.parse(readFileSync(resolve(repoRoot, relativePath), "utf8"));
}

function createReleaseHistoryFixture(options: { tags: string[]; noteTags?: string[] }) {
  const directory = mkdtempSync(resolve(tmpdir(), "memmy-release-order-"));
  const checkout = resolve(directory, "checkout");
  const origin = resolve(directory, "origin.git");
  const output = resolve(directory, "github-output");
  const bin = resolve(directory, "bin");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    LC_ALL: "C",
  };
  const git = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: checkout, env, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  try {
    mkdirSync(checkout);
    git(["init", "--initial-branch=main", "--template="]);
    git(["config", "user.name", "Release Order Fixture"]);
    git(["config", "user.email", "release-order@example.invalid"]);
    writeFileSync(resolve(checkout, "fixture.txt"), "Owned release history fixture\n");
    if (options.noteTags?.length) {
      const notes = resolve(checkout, ".github/release-notes");
      mkdirSync(notes, { recursive: true });
      for (const tag of options.noteTags) {
        writeFileSync(resolve(notes, `${tag}.md`), `# ${tag}\n\nOwned notes for ${tag}.\n`);
      }
    }
    git(["add", "."]);
    git(["commit", "-m", "owned release history"]);
    const targetSha = git(["rev-parse", "HEAD"]);
    for (const [index, tag] of options.tags.entries()) {
      git(index % 2 ? ["tag", "-a", tag, "-m", `Owned ${tag}`] : ["tag", tag]);
    }
    git(["clone", "--bare", checkout, origin]);
    git(["remote", "add", "origin", origin]);
    // The actual workflow fetch must populate the checkout from this local origin.
    for (const tag of options.tags) git(["tag", "-d", tag]);
    git(["config", `url.${pathToFileURL(origin).href}.insteadOf`, "https://github.com/ReleaseFixture/memmy-agent.git"]);
    mkdirSync(bin);
    writeFileSync(resolve(bin, "gh"), `#!/bin/sh
if [ "$*" != "release view $TAG --repo $GITHUB_REPOSITORY" ]; then exit 93; fi
printf '%s\\n' "$*" >> "$FIXTURE_GH_LOG"
test "$FIXTURE_RELEASE_EXISTS" = 1
`, { mode: 0o755 });
    return { directory, checkout, output, bin, env, git, targetSha };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function withReleaseHistory<T>(options: { tags: string[]; noteTags?: string[] },
  run: (fixture: ReturnType<typeof createReleaseHistoryFixture>) => T): T {
  const fixture = createReleaseHistoryFixture(options);
  try { return run(fixture); }
  finally { rmSync(fixture.directory, { recursive: true, force: true }); }
}

function runReleaseHistoryStep(fixture: ReturnType<typeof createReleaseHistoryFixture>, name: string,
  tag: string, overrides: Record<string, string> = {}) {
  const script = draftScript(name);
  expect(script, name).not.toBe("");
  writeFileSync(fixture.output, "");
  const result = spawnSync("bash", ["-c", script], {
    cwd: fixture.checkout,
    encoding: "utf8",
    env: {
      ...fixture.env,
      PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "ReleaseFixture/memmy-agent",
      GITHUB_OUTPUT: fixture.output,
      TAG: tag,
      TARGET_SHA: fixture.targetSha,
      MANUAL_TARGET_SHA_SUPPLIED: "true",
      FIXTURE_GH_LOG: resolve(fixture.directory, "gh-calls"),
      FIXTURE_RELEASE_EXISTS: "0",
      ...overrides,
    },
  });
  expect(result.error).toBeUndefined();
  return { ...result, output: readFileSync(fixture.output, "utf8") };
}

describe("release identifier policy in actual workflow programs", () => {
  it.each([
    { label: "allows 401 to 5 and selects the actual 401 tag", tags: ["v1.2.4", "v1.2.401"], current: "v1.2.5", previous: "v1.2.401" },
    { label: "rejects 5 to 401", tags: ["v1.2.4", "v1.2.5"], current: "v1.2.401", previous: undefined },
    { label: "rejects 5 when a future 6 tag already exists", tags: ["v1.2.401", "v1.2.6"], current: "v1.2.5", previous: undefined },
    { label: "selects 5 before a new 6", tags: ["v1.2.4", "v1.2.5"], current: "v1.2.6", previous: "v1.2.5" },
    { label: "ignores prereleases and invalid leading-zero stable tags", tags: ["v1.2.4", "v1.2.6-rc.1", "v01.9.9", "v9.0.0-beta.1"], current: "v1.2.5", previous: "v1.2.4" },
    { label: "supports the first stable release", tags: [], current: "v1.2.5", previous: "" },
  ])("$label", ({ tags, current, previous }) => {
    withReleaseHistory({ tags }, (fixture) => {
      const result = runReleaseHistoryStep(fixture, "Resolve previous stable release tag", current);
      if (previous === undefined) {
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain("Release version is not newer");
        expect(result.output).not.toContain("previous_tag=");
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(result.output).toBe(`previous_tag=${previous}\n`);
        if (previous) expect(fixture.git(["rev-parse", `${previous}^{commit}`])).toBe(fixture.targetSha);
      }
    });
  });

  it.each([
    { kind: "lightweight", tags: ["v1.2.4", "v1.2.401", "v1.2.5"] },
    { kind: "annotated", tags: ["v1.2.3", "v1.2.4", "v1.2.401", "v1.2.5"] },
  ])("recovers an equal $kind tag only when its target matches and the Release is missing", ({ tags }) => {
    withReleaseHistory({ tags }, (fixture) => {
      const existing = runReleaseHistoryStep(fixture, "Check for an existing tag or release", "v1.2.5");
      expect(existing.status, existing.stderr).toBe(0);
      expect(existing.output).toContain("tag_preexists=true\n");
      expect(existing.output).toContain(`existing_tag_sha=${fixture.targetSha}\n`);
      const previous = runReleaseHistoryStep(fixture, "Resolve previous stable release tag", "v1.2.5");
      expect(previous.status, previous.stderr).toBe(0);
      expect(previous.output).toBe("previous_tag=v1.2.401\n");
      expect(readFileSync(resolve(fixture.directory, "gh-calls"), "utf8"))
        .toBe("release view v1.2.5 --repo ReleaseFixture/memmy-agent\n");
    });
  });

  it("rejects an already existing 6 Release without proceeding to selection", () => {
    withReleaseHistory({ tags: ["v1.2.6"] }, (fixture) => {
      const result = runReleaseHistoryStep(fixture, "Check for an existing tag or release", "v1.2.6", { FIXTURE_RELEASE_EXISTS: "1" });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Release already exists");
    });
  });

  it("rejects an existing tag bound to another actual commit", () => {
    withReleaseHistory({ tags: ["v1.2.5"] }, (fixture) => {
      writeFileSync(resolve(fixture.checkout, "fixture.txt"), "Different target\n");
      fixture.git(["add", "."]);
      fixture.git(["commit", "-m", "different target"]);
      const result = runReleaseHistoryStep(fixture, "Check for an existing tag or release", "v1.2.5", {
        TARGET_SHA: fixture.git(["rev-parse", "HEAD"]),
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Release tag points to a different commit");
    });
  });

  it("selects recent style examples by executing the actual release-notes Node heredoc", () => {
    withReleaseHistory({ tags: [], noteTags: ["v1.2.401", "v1.2.402", "v1.2.5", "v1.2.6", "v1.3.0", "v9.0.0-rc.1"] }, (fixture) => {
      const programs = heredocBodies(draftScript("Build release notes"), "NODE");
      expect(programs).toHaveLength(1);
      const result = spawnSync(process.execPath, ["-e", programs[0]!], {
        cwd: fixture.checkout,
        encoding: "utf8",
        env: { ...fixture.env, TARGET_SHA: fixture.targetSha, TAG: "v1.3.0" },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const examples = JSON.parse(result.stdout).github_release_notes as Array<{ tag: string; body: string }>;
      expect(examples.map((example) => example.tag)).toEqual(["v1.2.402", "v1.2.5", "v1.2.6"]);
      for (const example of examples) expect(example.body).toContain(`Owned notes for ${example.tag}.`);
    });
  });
});

describe("Development branch version push", () => {
  const workflow = YAML.parse(readFileSync(resolve(repoRoot, ".github/workflows/version-branch.yml"), "utf8"));
  const job = workflow.jobs.sync;
  const select = job.steps.find((step: { id?: string }) => step.id === "target");
  const sync = job.steps.find((step: { run?: string }) => step.run?.includes("npm run version:sync"));
  const push = job.steps.find((step: { id?: string }) => step.id === "push");

  it("only requests contents write access on branch creation or manual retry", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["create", "workflow_dispatch"]);
    expect(job.if).toContain("github.repository == 'MemTensor/memmy-agent'");
    expect(job.if).toContain("github.ref_type == 'branch'");
    expect(job.permissions).toEqual({ contents: "write" });
    expect(JSON.stringify(job.steps)).not.toContain("create-pull-request");
    expect(job.steps[0].with["persist-credentials"]).toBe(false);
    expect(push.env).toEqual({ VERSION: "${{ steps.target.outputs.version }}", GH_TOKEN: "${{ github.token }}" });
    expect(sync.if).toBe("steps.target.outputs.version != ''");
    expect(push.if).toBe(sync.if);
    expect(job.steps.indexOf(push)).toBeGreaterThan(job.steps.indexOf(sync));
    expect(push.run).not.toContain("--force");
    expect(sync.run).toContain("npm run version:check");
  });

  it("only pushes version metadata to the selected branch and rejects stale checkouts", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "memmy-branch-version-"));
    const cwd = resolve(directory, "checkout");
    const origin = resolve(directory, "origin.git");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    try {
      const versionFiles = [
        "package.json",
        "package-lock.json",
        ...memmyVersionedManifests,
        "App/memmy-agent/package-lock.json",
        "App/backend/src/project-version.ts",
        "App/native-computer-use/packages/OpenComputerUseKit/Sources/OpenComputerUseKit/OpenComputerUseVersion.swift",
        "App/native-computer-use/apps/OpenComputerUseLinux/version.go",
        "App/native-computer-use/apps/OpenComputerUseWindows/version.go",
      ];
      for (const file of ["scripts/main-sync/core.mjs", "scripts/sync-project-version.mjs", ...versionFiles]) {
        cpSync(resolve(repoRoot, file), resolve(cwd, file));
      }
      const run = (script: string, variables: Record<string, string>, expectedStatus = 0) => {
        const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
          cwd, env: { ...env, ...variables }, encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(expectedStatus);
        return result.stdout;
      };
      const output = resolve(directory, "output");
      const target = (branch: string, release = "v1.3.1") => {
        writeFileSync(output, "");
        run(select.run, { GITHUB_REF_NAME: branch, RELEASE_TAG: release, GITHUB_OUTPUT: output });
        return readFileSync(output, "utf8").trim();
      };
      const manifest = resolve(cwd, "package.json");
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      writeFileSync(manifest, JSON.stringify({ ...pkg, version: "1.3.2" }, null, 2) + "\n");
      for (const branch of ["main", "release/v1.3.3", "v1.3.3_dev", "v01.3.3", "v1.3.2", "v1.3.1"]) {
        expect(target(branch), branch).toBe("");
      }
      expect(target("v1.3.3", "v1.3.10")).toBe("");
      expect(target("v1.3.3", "v1.3.3")).toBe("");
      expect(target("v1.3.3")).toBe("version=1.3.3");

      run("npm run version:sync", {});
      git("init", "-q", "--initial-branch=v1.3.3");
      git("config", "user.name", "Version fixture");
      git("config", "user.email", "fixture@example.invalid");
      git("add", ".");
      git("commit", "-qm", "initial");
      git("init", "-q", "--bare", origin);
      git("remote", "add", "origin", origin);
      git("push", "-q", "origin", "HEAD:refs/heads/main");
      git("commit", "--allow-empty", "-qm", "concurrent change");
      git("push", "-q", "origin", "HEAD:refs/heads/v1.3.3");
      const tip = git("rev-parse", "HEAD");
      git("switch", "-q", "--detach", "HEAD^");
      run(sync.run, { VERSION: "1.3.3" });
      for (const file of ["package.json", ...memmyVersionedManifests, "package-lock.json", "App/memmy-agent/package-lock.json"]) {
        expect(JSON.parse(readFileSync(resolve(cwd, file), "utf8")).version).toBe("1.3.3");
      }
      const variables = { GITHUB_REF: "refs/heads/v1.3.3", VERSION: "1.3.3" };
      run(push.run, { ...variables, GITHUB_REF: "refs/heads/main" }, 1);
      expect(run(push.run, variables, 1)).toContain("branch advanced");
      expect(git("--git-dir", origin, "rev-parse", variables.GITHUB_REF)).toBe(tip);
      git("switch", "-q", "v1.3.3");
      writeFileSync(resolve(cwd, "unrelated.txt"), "unrelated");
      git("add", "unrelated.txt");
      run(push.run, variables);
      expect(git("rev-parse", "HEAD^")).toBe(tip);
      expect(git("log", "-1", "--format=%s")).toBe("chore: bump version to 1.3.3");
      expect(git("diff", "--name-only", "HEAD^", "HEAD").split("\n")).toEqual(versionFiles.sort());
      expect(git("ls-remote", "--heads", "origin").split("\n")).toEqual([
        `${git("rev-parse", "HEAD^^")}\trefs/heads/main`,
        `${git("rev-parse", "HEAD")}\trefs/heads/v1.3.3`,
      ]);
      expect(target("v1.3.3")).toBe("");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("Memmy release workflow metadata", () => {
  it("keeps Memmy metadata aligned while preserving the independent Memory version", () => {
    const version = readJson("package.json").version;
    const memoryVersion = readJson("Memory/package.json").version;

    for (const manifest of memmyVersionedManifests) {
      expect(readJson(manifest).version, manifest).toBe(version);
    }
    expect(readJson("Memory/src/cli/npm/package.json").version).toBe(memoryVersion);

    const rootLock = readJson("package-lock.json");
    expect(rootLock.version).toBe(version);
    expect(rootLock.packages?.[""].version).toBe(version);
    expect(rootLock.packages?.Memory.version).toBe(memoryVersion);
    expect(rootLock.packages?.["App/shell/desktop"].version).toBe(version);

    const agentLock = readJson("App/memmy-agent/package-lock.json");
    expect(agentLock.version).toBe(version);
    expect(agentLock.packages?.[""].version).toBe(version);
  });

  it("removes the legacy workflow that published releases automatically", () => {
    expect(existsSync(legacyWorkflowPath)).toBe(false);
  });

  it("checks each manual override title while allowing Doc Agent to generate new release notes", () => {
    const directory = resolve(repoRoot, ".github/release-notes");
    const files = readdirSync(directory).filter((name) => /^v\d+\.\d+\.\d+\.md$/.test(name));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const notes = readFileSync(resolve(directory, file), "utf8");
      expect(notes.split(/\r?\n/, 1)[0], file).toBe(`# Memmy ${file.slice(0, -3)}`);
    }
  });

  it("allows versioned manual release notes to be tracked", () => {
    const result = spawnSync(
      "git",
      ["check-ignore", "--quiet", "--no-index", ".github/release-notes/v1.2.3.md"],
      { cwd: repoRoot },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
  });

  it("keeps repository and dependency env files outside packaged desktop artifacts", () => {
    for (const config of packagingConfigs) {
      const packagingSource = readFileSync(
        resolve(repoRoot, `App/shell/desktop/${config}`),
        "utf8",
      );
      expect(packagingSource).not.toMatch(/from:\s+\.\.\/\.\.\/\.\.\/\.env(?:\s|$)/);
      expect(packagingSource).not.toMatch(/to:\s+\.env(?:\s|$)/);
      expect(packagingSource).toContain('- "!**/.env"');
      expect(packagingSource).toContain('- "!**/.env.*"');
    }

    const macSource = readFileSync(resolve(repoRoot, "scripts/internal/mac/build-dmg.sh"), "utf8");
    const winSource = readFileSync(resolve(repoRoot, "scripts/internal/win/build-nsis.sh"), "utf8");
    for (const source of [macSource, winSource]) {
      expect(source).toContain("write-desktop-edition-manifest.mjs");
      expect(source).toContain("prune-runtime-env-files.mjs");
      expect(source).toContain("verify-package-version.mjs");
    }
  });
});

describe("Draft sync ID workflow wiring", () => {
  it("passes the completed Draft ID to the signal without changing its source binding", () => {
    const producer = draftSteps.find((step) => step.name === "Create draft release and upload every asset")!;
    const signal = draftSteps.find((step) => step.name === "Verify completed draft for synchronization")!;
    expect(producer.id).toBe("draft");
    expect(signal.env).toMatchObject({
      SYNC_RELEASE_ID: "${{ steps.draft.outputs.release_id }}",
      SYNC_TAG: "${{ steps.release.outputs.tag }}",
      SYNC_SOURCE_SHA: "${{ steps.release.outputs.target_sha }}",
      SYNC_CONTROLLER_SHA: "${{ github.workflow_sha }}",
      SYNC_ASSET_DIR: "release-assets",
    });
    expect(signal.run).not.toContain("release delete");
    expect(draftSteps.find((step) => step.name === "Publish CodingAgent synchronization request")?.if)
      .toBe("${{ steps.sync-source.outputs.sync_ready == 'true' }}");
    const direct = draftSteps.find((step) => step.name === "Create or reuse main synchronization PRs");
    expect(direct?.if).toBe("${{ steps.sync-source.outputs.sync_ready == 'true' }}");
    expect(direct?.run).toContain("scripts/main-sync/create-prs.mjs");
    expect(direct?.env).toMatchObject({
      GH_TOKEN: "${{ github.token }}",
      MAIN_SYNC_REQUEST_PATH: "${{ runner.temp }}/memmy-main-sync-request/main-sync-request.json",
    });
  });

  it("keeps read-only contract CI triggered by changes to the ID producer and consumer", () => {
    const validation = YAML.parse(readFileSync(resolve(repoRoot, ".github/workflows/release-workflow-validation.yml"), "utf8"));
    const required = ["scripts/main-sync/**", "tests/main-sync*", ".github/workflows/main-sync.yml", ".github/main-sync.json"];
    expect(validation.on.pull_request.paths).toEqual(expect.arrayContaining(required));
    expect(validation.on.push.paths).toEqual(expect.arrayContaining(required));
    expect(validation.permissions).toEqual({ contents: "read" });
    expect(validation.on.pull_request_target).toBeUndefined();
  });
});

describe("GitHub Draft Release v2 workflow", () => {
  it("runs release contracts in read-only PR CI without release credentials or packaging", () => {
    const validation = YAML.parse(readFileSync(resolve(repoRoot, ".github/workflows/release-workflow-validation.yml"), "utf8"));
    expect(validation.on.pull_request.paths).toEqual(expect.arrayContaining([
      ".github/workflows/github-draft-release-v2.yml",
      ".github/workflows/release-workflow-validation.yml",
      "tests/release-workflow.test.ts",
    ]));
    expect(validation.on.push.branches).toEqual(["main"]);
    expect(validation.permissions).toEqual({ contents: "read" });
    expect(validation.env).toBeUndefined();
    const job = validation.jobs.contracts;
    expect(job.environment).toBeUndefined();
    expect(job.env).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    const steps = job.steps as Array<Record<string, unknown>>;
    expect(steps.find((step) => step.uses === "actions/checkout@v4")?.with).toEqual({ "persist-credentials": false });
    expect(steps.filter((step) => step.run).map((step) => step.run))
      .toEqual(["npm ci --ignore-scripts", "npm run test:release-workflow"]);
    for (const step of steps) {
      expect(step.if).toBeUndefined();
      expect(step.env).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
    expect(JSON.stringify(validation)).not.toContain("secrets.");
  });

  it("builds an uncapped, NUL-safe comparison from the trusted local Git graph", () => {
    const tempDir = mkdtempSync(resolve(tmpdir(), "memmy-release-compare-"));
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: tempDir, encoding: "utf8" });

    expect(git(["init", "--initial-branch=main"]).status).toBe(0);
    expect(git(["config", "user.name", "Release Test"]).status).toBe(0);
    expect(git(["config", "user.email", "release-test@example.invalid"]).status).toBe(0);
    writeFileSync(resolve(tempDir, "base file.txt"), "base\n");
    expect(git(["add", "."]).status).toBe(0);
    expect(git(["commit", "-m", "base"]).status).toBe(0);
    const baseSha = git(["rev-parse", "HEAD"]).stdout.trim();

    for (let index = 0; index < 301; index += 1) {
      writeFileSync(resolve(tempDir, `bulk-${String(index).padStart(3, "0")}.txt`), `${index}\n`);
    }
    expect(git(["add", "."]).status).toBe(0);
    expect(git(["commit", "-m", "add more than 300 files"]).status).toBe(0);
    expect(git(["mv", "base file.txt", "renamed file.txt"]).status).toBe(0);
    writeFileSync(resolve(tempDir, "bulk-000.txt"), "updated\n");
    expect(git(["add", "."]).status).toBe(0);
    expect(git(["commit", "-m", "rename and update"]).status).toBe(0);
    const targetSha = git(["rev-parse", "HEAD"]).stdout.trim();
    const outputPath = resolve(tempDir, "compare.json");

    const result = spawnSync(
      "node",
      [
        releaseCompareScriptPath,
        "--base",
        baseSha,
        "--target",
        targetSha,
        "--repository",
        "MemTensor/memmy-agent",
        "--output",
        outputPath,
      ],
      { cwd: tempDir, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);

    const comparison = JSON.parse(readFileSync(outputPath, "utf8"));
    expect(comparison.total_commits).toBe(2);
    expect(comparison.commits).toHaveLength(2);
    expect(comparison.files).toHaveLength(302);
    expect(comparison.files).toContainEqual(
      expect.objectContaining({
        filename: "renamed file.txt",
        previous_filename: "base file.txt",
        status: "renamed",
      }),
    );
    expect(comparison.snapshot).toEqual({
      source: "local-git",
      complete: true,
      baseSha,
      targetSha,
      commitCount: 2,
      changedFileCount: 302,
    });

    expect(releaseCompareSource).toContain('"--reverse"');
    expect(releaseCompareSource).toContain('"--name-status", "-z"');
    expect(releaseCompareSource).toContain('"--numstat", "-z"');
    expect(releaseCompareSource).toContain('"merge-base", "--is-ancestor"');
  });

  it("keeps every shell block syntactically valid", () => {
    const tempDir = mkdtempSync(resolve(tmpdir(), "memmy-release-workflow-"));

    for (const [index, step] of draftSteps.entries()) {
      const script = String(step.run ?? "");
      if (!script) continue;

      const scriptPath = resolve(tempDir, `step-${index}.sh`);
      writeFileSync(scriptPath, script);
      const result = spawnSync("bash", ["-n", scriptPath], {
        cwd: repoRoot,
        encoding: "utf8",
      });

      expect(result.status, `${String(step.name)}\n${result.stderr}`).toBe(0);
    }
  });

  it("keeps embedded Node heredocs syntactically valid", () => {
    const tempDir = mkdtempSync(resolve(tmpdir(), "memmy-release-workflow-node-"));
    const nodeHeredocs = draftSteps.flatMap((step) =>
      heredocBodies(String(step.run ?? ""), "NODE").map((body, index) => ({
        body,
        name: `${String(step.name)} heredoc ${index + 1}`,
      })),
    );

    expect(nodeHeredocs.length).toBeGreaterThan(0);

    for (const [index, heredoc] of nodeHeredocs.entries()) {
      const scriptPath = resolve(tempDir, `node-heredoc-${index}.cjs`);
      writeFileSync(scriptPath, heredoc.body);
      const result = spawnSync("node", ["--check", scriptPath], {
        cwd: repoRoot,
        encoding: "utf8",
      });

      expect(result.status, `${heredoc.name}\n${result.stderr}`).toBe(0);
    }
  });

  it("creates Draft Releases only from merged release/vX.Y.Z PRs and keeps manual fallback", () => {
    expect(draftWorkflow.on.pull_request_target).toEqual({
      types: ["closed"],
      branches: ["main"],
    });
    expect(draftWorkflow.on.pull_request).toBeUndefined();
    expect(draftWorkflow.on.workflow_dispatch.inputs.version.required).toBe(true);
    expect(draftWorkflow.on.workflow_dispatch.inputs.target_sha.required).toBe(false);
    expect(draftWorkflow.on.workflow_dispatch.inputs.preflight_level.default).toBe("smoke");
    expect(draftWorkflow.on.workflow_dispatch.inputs.preflight_level.options).toEqual([
      "smoke",
      "full",
    ]);
    expect(draftWorkflow.on.workflow_dispatch.inputs.create_draft.default).toBe(false);
    const normalizedJobCondition = String(draftJob.if).replace(/\s+/g, " ").trim();
    expect(normalizedJobCondition).toBe(
      "github.event_name == 'workflow_dispatch' || " +
      "(github.event.pull_request.merged == true && " +
      "github.event.pull_request.head.repo.full_name == github.repository && " +
      "startsWith(github.event.pull_request.head.ref, 'release/v'))",
    );

    const resolve = draftScript("Resolve and validate release");
    expect(resolve).toContain('if [[ "$EVENT_NAME" == "pull_request_target" ]]');
    expect(resolve).toContain(
      "^release/v((0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*))$",
    );
    expect(resolve).toContain("Release branch must match release/vX.Y.Z");
    expect(resolve).not.toContain("vX.Y.Z or release/vX.Y.Z");
    expect(resolve).toContain('version="${BASH_REMATCH[1]}"');
    expect(resolve).toContain('target_sha="$PR_MERGE_SHA"');
    expect(resolve).toContain('preflight_level="full"');
    expect(resolve).toContain('create_draft="true"');
    expect(resolve).toContain('version="$MANUAL_VERSION"');
    expect(resolve).toContain('if [[ "$CREATE_DRAFT_INPUT" == "true" ]]');
    expect(resolve).toContain('if [[ -n "$MANUAL_TARGET_SHA" ]]');
    expect(resolve).toContain('manual_target_sha_supplied="true"');
    expect(resolve).toContain("manual_target_sha_supplied=$manual_target_sha_supplied");
    expect(resolve).toContain("preflight_level=$preflight_level");
    expect(resolve).toContain("create_draft=$create_draft");
    expect(resolve).toContain("git/ref/heads/main");
  });

  it("uses trusted base code and checks out the merged main commit", () => {
    const checkout = draftSteps.find((step) => step.name === "Check out trusted base history");
    expect(checkout?.uses).toBe("actions/checkout@v4");
    expect(checkout?.with).toEqual({
      "fetch-depth": 0,
      "persist-credentials": false,
    });
    expect(checkout?.with).not.toHaveProperty("ref");
    expect(JSON.stringify(checkout)).not.toContain("github.event.pull_request");
    expect(draftSource).not.toContain("refs/pull/");
    expect(draftSource).not.toContain("allow-unsafe-pr-checkout");

    const verify = draftScript("Verify target is on main");
    expect(verify).toContain("git fetch --no-tags origin main");
    expect(verify).toContain('git cat-file -e "$TARGET_SHA^{commit}"');
    expect(verify).toContain('git merge-base --is-ancestor "$TARGET_SHA" origin/main');
    expect(verify).toContain("Release target missing");
    expect(verify).toContain("Release target is not on main");
    expect(verify).toContain('git checkout --detach "$TARGET_SHA"');
    expect(verify).toContain('test "$(git rev-parse HEAD)" = "$TARGET_SHA"');
  });

  it("requires the requested version to match every release manifest", () => {
    const verify = draftScript("Verify repository version metadata");
    expect(draftSteps.find((step) => step.name === "Verify repository version metadata")?.if).toBe(
      "${{ steps.release.outputs.preflight_level == 'full' }}",
    );
    expect(verify).toContain("require('./package.json').version");
    expect(verify).toContain('= "$VERSION"');
    expect(verify).toContain("npm run version:check");
    expect(verify).toContain("Root version mismatch");
    expect(verify).toContain("Release version metadata mismatch");
  });

  it("smoke-checks the Doc Agent draft endpoint before release branches are merged", () => {
    const preflight = draftSteps.find(
      (step) => step.name === "Preflight Doc Agent draft endpoint",
    );
    expect(preflight).toBeDefined();
    expect(preflight?.if).toBeUndefined();
    const script = draftScript("Preflight Doc Agent draft endpoint");

    expect(script).toContain("DOC_AGENT_RELEASE_NOTES_DRAFT_URL");
    expect(script).toContain("DOC_AGENT_RELEASE_NOTES_DRAFT_TOKEN");
    expect(script).toContain("Doc Agent draft URL is missing");
    expect(script).toContain("Doc Agent draft token is missing");
    expect(script).toContain("/internal/(memmy-)?release-notes/draft");
    expect(script).toContain("--data-binary '[]'");
    expect(script).toContain("400|422");
    expect(script).toContain("Doc Agent smoke contract mismatch");
    expect(script).toContain("Doc Agent draft token rejected");
    expect(script).toContain("Doc Agent draft endpoint disabled or wrong path");
    expect(script).toContain("Doc Agent draft endpoint unavailable");
    expect(script).toContain("Doc Agent smoke response contract mismatch");
    expect(script).toContain("LLM generation: not invoked by smoke");
  });

  it("reuses a pre-existing tag only when it points at the target commit", () => {
    expect(
      draftSteps.find((step) => step.name === "Check for an existing tag or release")?.if,
    ).toBe("${{ steps.release.outputs.preflight_level == 'full' }}");
    const duplicateCheck = draftScript("Check for an existing tag or release");
    expect(duplicateCheck).toContain("git ls-remote --tags");
    expect(duplicateCheck).toContain('"refs/tags/$TAG^{}"');
    expect(duplicateCheck).toContain("tag_preexists=true");
    expect(duplicateCheck).toContain("tag_preexists=false");
    expect(duplicateCheck).toContain("Release tag points to a different commit");
    expect(duplicateCheck).toContain("create the missing Draft Release without moving the tag");
    expect(duplicateCheck).toContain("Manual recovery target requires an existing tag");
    expect(duplicateCheck).toContain("A target_sha was supplied");
    expect(duplicateCheck).toContain("tag-exists/release-missing recovery");
    expect(duplicateCheck).toContain('gh release view "$TAG"');
    expect(duplicateCheck).toContain("Release already exists");
    expect(duplicateCheck).not.toContain("--force");
    expect(draftSource).toContain("gh release create");
    expect(draftSource).toContain("--draft");
    expect(draftSource).not.toContain("--draft=false");
    expect(draftSource).not.toContain("Publish release as latest");
  });

  it("verifies each required OSS artifact using Normal MD5 or Multipart CRC64", () => {
    expect(draftSteps.find((step) => step.name === "Download and verify OSS artifacts")?.if).toBe(
      "${{ steps.release.outputs.preflight_level == 'full' }}",
    );
    const download = draftScript("Download and verify OSS artifacts");
    expect(download).toContain("curl --fail --location --retry 5 --retry-all-errors");
    expect(download).toContain("verify-oss-object-integrity.mjs");
    expect(download).toContain("OSS_VERIFICATION.json");
    expect(download).toContain("Installer asset is missing");
    expect(download).toContain("Installer download failed");
    expect(download).toContain("Installer checksum verification failed");
    expect(download).toContain('[[ ! -s "release-assets/$artifact" ]]');
    expect(download).toContain("Installer download is empty");
    expect(download).toContain("MD5SUMS.txt");
    expect(download).toContain("SHA256SUMS.txt");
    expect(ossIntegritySource).toContain('metadata.objectType === "Normal"');
    expect(ossIntegritySource).toContain('metadata.objectType === "Multipart"');
    expect(ossIntegritySource).toContain("Content-MD5 mismatch");
    expect(ossIntegritySource).toContain("CRC64/XZ mismatch");
    expect(draftSource).toContain("ossIntegrity: $ossIntegrity[0]");
  });

  it.each([
    { version: "1.2.901", intel: true },
    { version: "1.3.0", intel: false },
  ])("uses the controller's $version installer list for OSS, checksums and release links", ({ version, intel }) => {
    const tag = "v" + version;
    withReleaseHistory({ tags: [], noteTags: [tag] }, (fixture) => {
      const targets = ["win32-x64", "darwin-arm64", ...(intel ? ["darwin-x64"] : [])];
      const expected = targets.flatMap((platform) => ["cn", "intl"].map((edition) =>
        `Memmy-${version}-${platform}-${edition}-signed.${platform === "win32-x64" ? "exe" : "dmg"}`));
      const scripts = resolve(fixture.checkout, "scripts");
      cpSync(resolve(repoRoot, "scripts/main-sync"), resolve(scripts, "main-sync"), { recursive: true });
      fixture.git(["add", "scripts"]);
      fixture.git(["commit", "-m", "Current release controller"]);
      const controllerSha = fixture.git(["rev-parse", "HEAD"]);
      fixture.git(["checkout", "--detach", fixture.targetSha]);
      expect(existsSync(resolve(scripts, "main-sync/cli.mjs"))).toBe(false);
      for (const file of ["verify-oss-object-integrity.mjs", "internal/shared/oss-object-integrity.mjs", "internal/shared/oss-crc64.mjs"]) {
        cpSync(resolve(repoRoot, "scripts", file), resolve(scripts, file));
      }
      writeFileSync(resolve(fixture.bin, "curl"), `#!${process.execPath}
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const args = process.argv.slice(2);
const name = new URL(args.at(-1)).pathname.split("/").pop();
if (!JSON.parse(process.env.OSS_NAMES).includes(name)) process.exit(22);
const contents = Buffer.from("signed fixture " + name);
if (args.includes("--dump-header")) {
  const md5 = createHash("md5").update(contents).digest("base64");
  fs.writeFileSync(args[args.indexOf("--dump-header") + 1], [
    "HTTP/1.1 200 OK", "Content-Length: " + contents.length, "Content-MD5: " + md5, "x-oss-object-type: Normal", ""
  ].join("\\n"));
} else {
  fs.writeFileSync(args[args.indexOf("--output") + 1], contents);
}
`, { mode: 0o755 });
      const env = { VERSION: version, PREVIOUS_TAG: "v1.2.8", GITHUB_WORKFLOW_SHA: controllerSha,
        RUNNER_TEMP: fixture.directory, OSS_NAMES: JSON.stringify(expected) };
      const assets = resolve(fixture.checkout, "release-assets");
      mkdirSync(assets);
      writeFileSync(resolve(assets, "Memmy-stale-installer.dmg"), "left over from an earlier download");
      const download = runReleaseHistoryStep(fixture, "Download and verify OSS artifacts", tag, env);
      expect(download.status, download.stderr).toBe(0);
      const read = (file: string) => readFileSync(resolve(assets, file), "utf8");
      const verification = JSON.parse(read("OSS_VERIFICATION.json")) as Array<{ artifact: string }>;
      expect(verification.map((entry) => entry.artifact)).toEqual(expected);
      for (const file of ["MD5SUMS.txt", "SHA256SUMS.txt"]) {
        expect(read(file).trim().split("\n").map((line) => line.trim().split(/\s+/).at(-1))).toEqual(expected);
      }
      const notes = runReleaseHistoryStep(fixture, "Build release notes", tag, env);
      expect(notes.status, notes.stderr).toBe(0);
      const markdown = read("RELEASE_NOTES.md");
      const links = [...markdown.matchAll(/\]\(https:\/\/github\.com\/ReleaseFixture\/memmy-agent\/releases\/download\/([^/]+)\/([^)]*)\)/g)];
      expect(links.map(([, linkTag, file]) => [linkTag, file])).toEqual(expected.map((file) => [tag, file]));
      expect(markdown.includes("macOS Intel")).toBe(intel);
      for (const platform of ["Windows x64", "macOS Apple Silicon"]) {
        for (const edition of ["China", "International"]) expect(markdown).toContain(`${platform} (${edition})`);
      }
    });
  });

  it("does not expect a nonexistent head_commit in GitHub Compare metadata", () => {
    const realCompareMetadataShape = {
      base_commit: { sha: "base-sha" },
      merge_base_commit: { sha: "base-sha" },
      status: "ahead",
      ahead_by: 2,
      behind_by: 0,
      total_commits: 2,
      commits: [{ sha: "first-commit" }],
      files: [],
    };
    expect(realCompareMetadataShape).not.toHaveProperty("head_commit");

    const snapshot = draftScript("Build complete release change snapshot");
    expect(snapshot).not.toContain("api_head=");
    expect(snapshot).not.toContain(
      "'.head_commit.sha // empty' release-assets/COMPARE_METADATA.json",
    );
    expect(snapshot).toContain('"repos/${GITHUB_REPOSITORY}/commits/${TARGET_SHA}"');
    expect(snapshot).toContain("TARGET_COMMIT_METADATA.json");
    expect(snapshot).toContain("Release target metadata failed");
    expect(snapshot).toContain("api_target");
    expect(snapshot).toContain('"$api_target" != "$TARGET_SHA"');
    expect(snapshot).toContain(
      "'.head_commit.sha // empty' release-assets/COMPARE.json",
    );
  });

  it("records independently auditable commits, PRs, files, versions, and assets", () => {
    for (const stepName of [
      "Build complete release change snapshot",
      "Build release notes",
      "Build auditable release evidence",
    ]) {
      expect(draftSteps.find((step) => step.name === stepName)?.if).toBe(
        "${{ steps.release.outputs.preflight_level == 'full' }}",
      );
    }

    expect(
      draftSteps.find((step) => step.name === "Create draft release and upload every asset")?.if,
    ).toBe("${{ steps.release.outputs.create_draft == 'true' }}");
    expect(draftSteps.find((step) => step.name === "Record the manual publish boundary")?.if).toBe(
      "${{ steps.release.outputs.create_draft == 'true' }}",
    );

    expect(draftScript("Resolve previous stable release tag")).toContain(
      'git fetch --force origin "refs/tags/v*:refs/tags/v*"',
    );
    expect(draftScript("Resolve previous stable release tag")).toContain(
      "Release version is not newer",
    );
    const releaseNotes = draftScript("Build release notes");
    expect(releaseNotes).toContain("DOC_AGENT_RELEASE_NOTES_DRAFT_URL");
    expect(releaseNotes).toContain("DOC_AGENT_RELEASE_NOTES_DRAFT_TOKEN");
    expect(releaseNotes).toContain("DOC_AGENT_RELEASE_NOTES_REQUEST.json");
    expect(releaseNotes).toContain("MEMMY_RELEASE_STYLE_EXAMPLES.json");
    expect(releaseNotes).toContain("candidate_count: 3");
    expect(releaseNotes).toContain(".release_notes_md // .release_notes_markdown");
    expect(releaseNotes).toContain("Doc Agent draft configuration missing");
    expect(releaseNotes).toContain("Doc Agent draft generation failed");
    expect(releaseNotes).toContain("do not fall back silently");
    expect(releaseNotes).toContain("Doc Agent returned invalid release notes");
    expect(releaseNotes).toContain("Doc Agent quality report missing");
    expect(releaseNotes).toContain("Doc Agent candidate selection missing");
    expect(releaseNotes).toContain("Doc Agent release notes need review");
    expect(releaseNotes).toContain("requested_candidate_count");
    expect(releaseNotes).toContain("Release notes generation produced an empty body");
    expect(releaseNotes).toContain("RELEASE_NOTES_SOURCE.json");
    expect(releaseNotes).toContain("QUALITY_REPORT.json");
    expect(releaseNotes).not.toContain("releases/generate-notes");
    expect(releaseNotes).not.toContain("github-generated");
    const snapshot = draftScript("Build complete release change snapshot");
    expect(snapshot).toContain("git merge-base --is-ancestor");
    expect(snapshot).toContain("scripts/build-release-compare.mjs");
    expect(snapshot).toContain("COMPARE_METADATA.json");
    expect(snapshot).toContain("api_merge_base");
    expect(snapshot).toContain("api_total");
    expect(snapshot).not.toContain("gh api --paginate");
    expect(snapshot).toContain("pulls?per_page=100");
    expect(snapshot).toContain("curl --silent --show-error --location");
    expect(snapshot).toContain("--retry-all-errors");
    expect(snapshot).toContain("Authorization: Bearer");
    expect(snapshot).toContain("http_status");
    expect(snapshot).toContain("?per_page=100");
    expect(snapshot).toContain("remoteMetadataValidated");
    const evidence = draftScript("Build auditable release evidence");
    expect(evidence).toContain("Complete release snapshot is missing");
    expect(evidence).toContain("Release snapshot is incomplete");
    expect(evidence).toContain("Release compare target mismatch");
    expect(evidence).toContain("memmy.release.evidence.v2");
    expect(evidence).toContain("changedFiles");
    expect(evidence).toContain("versionFiles");
    expect(evidence).toContain("releaseNotesSha256");
    expect(evidence).toContain("releaseNotesSource");
    expect(evidence).toContain("releaseNotesNeedsReview");
    expect(evidence).toContain("artifacts");
    expect(releaseNotes).toContain(
      "doc-agent: source-id=memmy-official-changelog-v2",
    );
    const uploadAudit = draftSteps.find((step) => step.name === "Upload release audit artifact");
    expect(uploadAudit?.uses).toBe("actions/upload-artifact@v4");
    expect(JSON.stringify(uploadAudit)).toContain("RELEASE_NOTES.md");
    expect(JSON.stringify(uploadAudit)).toContain("RELEASE_NOTES_SOURCE.json");
    expect(JSON.stringify(uploadAudit)).toContain("QUALITY_REPORT.json");
    expect(JSON.stringify(uploadAudit)).toContain("COMPARE_METADATA.json");
    expect(JSON.stringify(uploadAudit)).toContain("TARGET_COMMIT_METADATA.json");
    expect(JSON.stringify(uploadAudit)).toContain("COMPARE.json");
    expect(JSON.stringify(uploadAudit)).toContain("PULL_REQUESTS.json");
    expect(draftScript("Create draft release and upload every asset")).toContain(
      "RELEASE_EVIDENCE.json",
    );
    expect(draftScript("Create draft release and upload every asset")).toContain(
      "RELEASE_NOTES_SOURCE.json",
    );
  });

  it("retries and validates per-commit GitHub PR metadata before building the snapshot", () => {
    const snapshot = draftScript("Build complete release change snapshot");
    expect(snapshot).toContain("PR_" + "$" + "{commit_sha}.json");
    expect(snapshot).toContain("for attempt in 1 2 3");
    expect(snapshot).toContain("pulls?per_page=100");
    expect(snapshot).toContain("jq -e 'type == \"array\"'");
    expect(snapshot).toContain("Could not fetch valid associated PRs for commit");
    expect(snapshot).toContain("sleep \"$((attempt * 2))\"");
  });
  it("cleans up a half-created Draft Release if asset upload fails", () => {
    const create = draftScript("Create draft release and upload every asset");
    expect(create).toContain("cleanup_draft_release()");
    expect(create).toContain("TAG_PREEXISTS");
    expect(create).toContain('draft_created=1');
    expect(create).toContain("preserving the pre-existing tag");
    expect(create).toContain('gh release delete "$TAG" --cleanup-tag --yes');
    expect(create).toContain('gh release delete "$TAG" --yes');
    expect(create).toContain("Draft Release creation failed");
    expect(create).toContain("Draft asset upload failed");
    expect(create).toContain("Automatic recovery");
    expect(create.indexOf("gh release create")).toBeLessThan(create.indexOf("draft_created=1"));
    expect(create.indexOf("draft_created=1")).toBeLessThan(create.indexOf("gh release upload"));
    expect(create).toContain("trap - EXIT");
  });

  it("uses the release environment, minimal permissions, and global non-cancelling concurrency", () => {
    expect(draftWorkflow.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
    });
    expect(draftJob.environment).toBe("release");
    expect(draftWorkflow.concurrency).toBeUndefined();
    expect(draftJob.concurrency).toEqual({
      group: "draft-release-v2",
      "cancel-in-progress": false,
      queue: "max",
    });
  });

  it("records the manual Publish boundary in the workflow summary", () => {
    const boundary = draftScript("Record the manual publish boundary");
    expect(boundary).toContain("This workflow intentionally stops before Publish.");
    expect(boundary).toContain("A human must audit");
    expect(boundary).toContain("|| printf");
  });

  it("keeps fork manual testing side-effect free unless create_draft is explicit", () => {
    const preflight = draftScript("Record preflight result");
    expect(draftSteps.find((step) => step.name === "Record preflight result")?.if).toBe(
      "${{ steps.release.outputs.create_draft != 'true' }}",
    );
    expect(preflight).toContain("No tag, Release, assets, or external publication was created.");
    expect(preflight).toContain("Smoke validates the target commit and Doc Agent draft endpoint configuration.");
    expect(preflight).toContain("It intentionally skips release version metadata");
    expect(preflight).toContain("Run full preflight before creating a Draft Release.");
    expect(preflight).toContain("Set create_draft=true only when intentionally creating a Draft Release.");
  });
});
