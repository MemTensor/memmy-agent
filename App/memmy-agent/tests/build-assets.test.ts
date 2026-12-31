import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { describe, expect, it, onTestFinished } from "vitest";

const packageRoot = path.resolve(import.meta.dirname, "..");
const copyScript = "scripts/copy-build-assets.mjs";

function copyAssets(workspace: string) {
  execFileSync(process.execPath, [path.join(packageRoot, copyScript)], { cwd: workspace, stdio: "pipe" });
}

function stageSourceAssets(): string {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-package-assets-"));
  onTestFinished(() => fs.rmSync(workspace, { recursive: true, force: true }));
  for (const directory of ["templates", "skills", "tools"]) {
    fs.cpSync(path.join(packageRoot, "src", directory), path.join(workspace, "src", directory), {
      recursive: true,
    });
  }
  return workspace;
}

describe("build runtime assets", () => {
  it("runs the asset copy step after the TypeScript build", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    const steps: string[] = pkg.scripts.build.split("&&").map((step: string) => step.trim());
    const compile = steps.indexOf("tsc -p tsconfig.build.json");
    expect(compile).toBeGreaterThanOrEqual(0);
    expect(steps.slice(compile + 1)).toContain(`node ${copyScript}`);
  });

  it("excludes Office skills and removes stale renderer payload without deleting source", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-slim-assets-"));
    const write = (relativePath: string, content: string) => {
      const file = path.join(fixture, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    try {
      for (const skill of ["docx", "pdf", "pptx", "xlsx"]) {
        write(`src/skills/${skill}/SKILL.md`, `preserved ${skill} source`);
        write(`src/skills/${skill}/scripts/render.mjs`, "preserved script");
        write(`dist/skills/${skill}/old-asset.bin`, "stale asset");
      }
      write("src/skills/pptx/schemas/SCHEMA-MANIFEST.json", "{}");
      write("src/skills/computer-history/SKILL.md", "retained history");
      write("src/skills/skill-creator/SKILL.md", "retained skill creator");
      write("src/templates/agent/example.md", "retained template");
      write("src/tools/computer-history/mac/main.swift", "standalone entrypoint");
      write("dist/tools/computer-history/mac/human-recorder.swift", "stale recorder");
      write("src/tools/computer-history/win/win11-observer.ps1", "retained Windows helper");
      write("src/tools/computer-history/win/app-icon.ps1", "retained Windows icon helper");
      write("dist/extra-dependencies/office-rendering/linux-x64/bin/soffice", "stale renderer");
      write("dist/extra-dependencies/docx-rendering/bin/soffice", "stale legacy renderer");

      copyAssets(fixture);

      const mac = path.join(fixture, "dist/tools/computer-history/mac");
      const shared = path.resolve(packageRoot, "../native-computer-use/apps/OpenComputerUse/Sources/MemmyComputerHistoryKit/HistoryRecorder.swift");
      expect(fs.readFileSync(path.join(mac, "human-recorder.swift")).equals(fs.readFileSync(shared))).toBe(true);
      expect(fs.readFileSync(path.join(mac, "main.swift"), "utf8")).toBe("standalone entrypoint");

      for (const skill of ["docx", "pdf", "pptx", "xlsx"]) {
        expect(fs.existsSync(path.join(fixture, "dist/skills", skill))).toBe(false);
        expect(fs.readFileSync(path.join(fixture, "src/skills", skill, "SKILL.md"), "utf8"))
          .toBe(`preserved ${skill} source`);
        expect(fs.readFileSync(path.join(fixture, "src/skills", skill, "scripts/render.mjs"), "utf8"))
          .toBe("preserved script");
      }
      for (const renderer of ["office-rendering", "docx-rendering"]) {
        expect(fs.existsSync(path.join(fixture, "dist/extra-dependencies", renderer))).toBe(false);
      }
      for (const retained of [
        "skills/computer-history/SKILL.md", "skills/skill-creator/SKILL.md",
        "templates/agent/example.md",
        "tools/computer-history/win/win11-observer.ps1",
        "tools/computer-history/win/app-icon.ps1",
      ]) expect(fs.existsSync(path.join(fixture, "dist", retained))).toBe(true);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("copies templates and builtin skill resources into dist", () => {
    const root = stageSourceAssets();
    const staleFiles = [
      "dist/skills/memory/SKILL.md",
      "dist/skills/my/SKILL.md",
      "dist/core/agent-runtime/tools/self.js",
      "dist/core/agent-runtime/tools/self.js.map",
      "dist/core/agent-runtime/tools/self.d.ts",
      "dist/core/agent-runtime/tools/runtime-state.js",
      "dist/core/agent-runtime/tools/runtime-state.js.map",
      "dist/core/agent-runtime/tools/runtime-state.d.ts",
      "dist/integrations/channels/wecom.js",
      "dist/integrations/channels/webui-assist-run.d.ts",
      "dist/integrations/channels/dingtalk-registration.js.map",
      "dist/integrations/channels/retired/dingtalk-connector.js",
      "dist/integrations/channels/retired-delivery/im-gateway.js",
      "dist/integrations/office/office-integrations-runtime.js",
      "dist/integrations/office/native-copy.d.ts",
    ];
    for (const relativePath of staleFiles) {
      const staleFile = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(staleFile), { recursive: true });
      fs.writeFileSync(staleFile, "stale build output", "utf8");
    }
    const currentModules = ["integrations/channels/index", "integrations/channels/providers/dingtalk/channel", "integrations/office/runtime"];
    for (const module of currentModules) {
      const source = path.join(root, "src", module + ".ts");
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, "export {};");
      const output = path.join(root, "dist", module + ".js");
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, "export {};");
    }

    copyAssets(root);

    expect(
      fs.existsSync(path.join(root, "dist/templates/agent/file-memory.md")),
    ).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/skills/memory"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(root, "dist/skills/my"))).toBe(false);
    for (const relativePath of staleFiles.slice(2)) {
      expect(fs.existsSync(path.join(root, relativePath))).toBe(false);
    }
    for (const module of currentModules) {
      expect(fs.existsSync(path.join(root, "dist", module + ".js"))).toBe(true);
    }
    expect(fs.existsSync(path.join(root, "dist/templates/agent/subagent-announce.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/templates/agent/verification-contract.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/templates/memory/MEMORY.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/skills/goal/SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(root, "dist/skills/skill-creator/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/skills/skill-creator/scripts/quick-validate.py"))).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/skills/ui-craft/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/skills/ui-craft/references"))).toBe(false);

    const renderingRoot = path.join(root, "dist/extra-dependencies/office-rendering");
    expect(fs.existsSync(renderingRoot)).toBe(false);
    expect(fs.existsSync(path.join(root, "dist/extra-dependencies/docx-rendering"))).toBe(false);
    for (const skill of ["docx", "pdf", "pptx", "xlsx"]) {
      expect(fs.existsSync(path.join(root, "dist/skills", skill))).toBe(false);
      expect(fs.existsSync(path.join(root, "src/skills", skill, "SKILL.md"))).toBe(true);
    }

    const tmuxScript = path.join(root, "dist/skills/tmux/scripts/find-sessions.sh");
    expect(fs.existsSync(tmuxScript)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(tmuxScript).mode & 0o111).not.toBe(0);
  }, 60_000);
});

describe("document skill CLIs", () => {
  it("preserves Office source CLIs without distributing their skills by default", () => {
    const root = stageSourceAssets();
    const skills = ["docx", "pptx", "xlsx"];
    const sources = skills.map((skill) => fs.readFileSync(path.join(root, "src/skills", skill, "SKILL.md"), "utf8"));
    copyAssets(root);
    expect(fs.existsSync(path.join(root, "dist/skills/skill-creator/SKILL.md"))).toBe(true);
    for (const [index, skill] of skills.entries()) {
      expect(fs.existsSync(path.join(root, "dist/skills", skill))).toBe(false);
      expect(fs.readFileSync(path.join(root, "src/skills", skill, "SKILL.md"), "utf8")).toBe(sources[index]);
    }
  }, 60_000);
});
