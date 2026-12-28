/** Target module. */
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { withCodexInstallationLock, withCodexFileRollback } from "@memmy/agent-source-core";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { resolveCodexHomeDirectory } from "../../agent-paths.js";
import { createNodeHookCommand } from "../hook-command.js";
import { isInstalledMemmyHookCurrent, memmyHookRevisionField } from "../hook-revision.js";
import { readMemmyMemoryServiceConfig } from "../memmy-runtime-config.js";
import {
  PROJECT_HOOK_CONFIG_FILE_NAME,
  PROJECT_HOOK_RUNTIME_FILE_NAME,
  PROJECT_HOOK_SCRIPT_FILE_NAME,
  installProjectHookBundle,
  isInstalledProjectHookCurrent,
  isProjectHookBundleInstalled,
  removeProjectHookBundle,
  renderMemmyProjectHookConfig
} from "../project-hook/install.js";
import {
  pathExists,
  removeMemmyResumeSkillDirectory,
  removeMemmyProjectSkillDirectory,
  removeMemmySkillDirectory,
  replaceMemmyResumeSkillDirectory,
  replaceMemmyProjectSkillDirectory,
  replaceMemmySkillDirectory
} from "../skill-directory.js";
import { renderMemmyPluginSkillManifest } from "../templates/memmy-plugin.js";
import {
  MEMMY_PROJECT_BOOTSTRAP_START_MARKER,
  MEMMY_PROJECT_SKILL_DIRECTORY_NAME,
  renderMemmyProjectSkillFile,
  removeMemmyProjectBootstrapBlock,
  renderMemmyProjectBootstrapBlock,
  upsertMemmyProjectBootstrapBlock
} from "../templates/memmy-project-skill.js";
import { renderMemmyResumeHookScript } from "../templates/memmy-resume-hook.js";
import { renderMemmyResumeSkillFile, renderMemmySkillDirectoryFiles, renderMemmySkillBootstrapManifest } from "../templates/memmy-skill-directory.js";
import type { SkillManifest, SkillTarget } from "../types.js";
import { prepareCodexHookTrust, type TrustMemmyCodexHooks } from "./hook-trust.js";
import { loadMemmyWorkspaceBridgeRuntimeAsset } from "../workspace-bridge/runtime-loader.js";

const CODEX_TARGET_ID = "codex";
const CODEX_DISPLAY_NAME = "Codex";
const TARGET_FILE_NAME = "AGENTS.md";
const HOOKS_FILE_NAME = "hooks.json";
const HOOK_DIRECTORY_NAME = "hooks";
const HOOK_SCRIPT_FILE_NAME = "memmy-resume-hook.mjs";
const LEGACY_HOOK_SCRIPT_FILE_NAME = "memmy-memory-resume-hook.mjs";
const HOOK_CONFIG_FILE_NAME = "memmy-memory-config.json";
const WORKSPACE_BRIDGE_FILE_NAME = "memmy-workspace-bridge.mjs";
// 项目钩子只登记自己会用到的事件；Codex 的用户级钩子要写入信任状态才会执行。
const PROJECT_HOOKS_FILE_EVENTS = [
  { event: "UserPromptSubmit", statusMessage: "Loading Memmy project context" },
  { event: "Stop", statusMessage: "Syncing linked Memmy project turns" },
  { event: "SessionStart", statusMessage: "Loading Memmy project context" },
  { event: "PostCompact", statusMessage: "Restoring Memmy project context" }
] as const;
// 信任状态按 Codex 自己的事件名记录，与 hooks.json 里的键只差大小写的驼峰写法。
const PROJECT_HOOK_TRUST_EVENTS = ["userPromptSubmit", "stop", "sessionStart", "postCompact"] as const;
const HOOK_TIMEOUT_SECONDS = 60;
const SESSION_END_TIMEOUT_SECONDS = 3;
const START_MARKER = "<!-- memmy:start v=1 -->";
const END_MARKER = "<!-- memmy:end v=1 -->";
const LEGACY_CLI_START_MARKER = "<!-- memmy-memory cli : start -->";
const LEGACY_CLI_END_MARKER = "<!-- memmy-memory cli : end -->";

export interface CreateCodexSkillTargetDeps {
  /** Root directory. */
  rootDirectory?: string;
  /** Memmy config path. */
  memmyConfigPath?: string;
  /** Persists trust for the installed user-level Memmy hooks. */
  trustHooks?: TrustMemmyCodexHooks;
}

/** Creates create codex skill target. */
export function createCodexSkillTarget(deps: CreateCodexSkillTargetDeps = {}): SkillTarget {
  const rootDirectory = deps.rootDirectory ?? resolveCodexHomeDirectory();
  const memmyConfigPath = deps.memmyConfigPath ?? join(homedir(), ".memmy", "config.yaml");

  const target: SkillTarget = {
    targetId: CODEX_TARGET_ID,
    displayName: CODEX_DISPLAY_NAME,
    pluginUninstallIncludesSkills: true,

    async resolveRootDirectory() {
      return resolveExistingDirectory(rootDirectory);
    },

    async install(manifest) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        throw new Error("Codex is not installed or its directory is unavailable");
      }

      const filePath = join(root, TARGET_FILE_NAME);
      const existing = removeLegacyMarkerBlock(await readTextFile(filePath));
      await writeFileAtomically(filePath, upsertMarkerBlock(existing, renderMemmySkillBootstrapManifest(manifest)));
      await replaceMemmySkillDirectory(root, manifest);
      await replaceMemmyProjectSkillDirectory(root, CODEX_TARGET_ID);
      await replaceMemmyResumeSkillDirectory(root, CODEX_TARGET_ID);
    },

    async uninstall(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return;
      }

      const filePath = join(root, TARGET_FILE_NAME);
      const existing = await readTextFile(filePath);
      await writeFileAtomically(filePath, removeMarkerBlock(removeLegacyMarkerBlock(existing)));
      await removeMemmyResumeSkillDirectory(root);
      await removeMemmySkillDirectory(root);
      await removeMemmyProjectSkillDirectory(root);
    },

    async isLegacySkillInstalled() {
      return (await readTextFile(join(rootDirectory, TARGET_FILE_NAME))).includes(LEGACY_CLI_START_MARKER);
    },

    async isInstalled(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return false;
      }

      return (await readTextFile(join(root, TARGET_FILE_NAME))).includes(START_MARKER);
    },

    async isInstalledHookCurrent() {
      const root = await this.resolveRootDirectory();
      if (!root) return false;
      const hookDirectory = join(root, HOOK_DIRECTORY_NAME);
      return isInstalledMemmyHookCurrent({
        source: CODEX_TARGET_ID,
        mode: "codex",
        hookScriptPath: join(hookDirectory, HOOK_SCRIPT_FILE_NAME),
        bridgePath: join(hookDirectory, WORKSPACE_BRIDGE_FILE_NAME),
        configPath: join(hookDirectory, HOOK_CONFIG_FILE_NAME)
      });
    },

    async isPluginInstalled() {
      if (await pathExists(join(rootDirectory, HOOK_DIRECTORY_NAME, HOOK_SCRIPT_FILE_NAME))
        || await pathExists(join(rootDirectory, HOOK_DIRECTORY_NAME, LEGACY_HOOK_SCRIPT_FILE_NAME))) return true;
      const config = await readJsonConfig(join(rootDirectory, HOOKS_FILE_NAME));
      const hooks = isRecord(config.hooks) ? config.hooks : {};
      return Object.values(hooks).some((entries) => Array.isArray(entries) &&
        entries.some((entry) => isRecord(entry) && Array.isArray(entry.hooks) && entry.hooks.some(isMemmyResumeHook)));
    },

    async writeProjectSkillBootstrap() {
      const root = await this.resolveRootDirectory();
      if (!root) {
        throw new Error("Codex is not installed or its directory is unavailable");
      }

      const filePath = join(root, TARGET_FILE_NAME);
      await writeFileAtomically(filePath, upsertMemmyProjectBootstrapBlock(await readTextFile(filePath)));
    },

    async removeProjectSkillBootstrap() {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return;
      }

      const filePath = join(root, TARGET_FILE_NAME);
      const existing = await readTextFile(filePath);
      if (!existing.includes(MEMMY_PROJECT_BOOTSTRAP_START_MARKER)) {
        return;
      }
      await writeFileAtomically(filePath, removeMemmyProjectBootstrapBlock(existing));
    },

    async isProjectSkillBootstrapCurrent() {
      const root = await this.resolveRootDirectory();
      if (!root) return false;
      return (await readTextFile(join(root, TARGET_FILE_NAME))).includes(renderMemmyProjectBootstrapBlock());
    },

    async isMemoryHookInstalled() {
      const root = await this.resolveRootDirectory();
      if (!root) return false;
      const hookDirectory = join(root, HOOK_DIRECTORY_NAME);
      const [script, bridge] = await Promise.all([
        readTextFile(join(hookDirectory, HOOK_SCRIPT_FILE_NAME)),
        readTextFile(join(hookDirectory, WORKSPACE_BRIDGE_FILE_NAME))
      ]);
      return Boolean(script.trim() && bridge.trim());
    },

    async installProjectHook() {
      const root = await this.resolveRootDirectory();
      if (!root) {
        throw new Error("Codex is not installed or its directory is unavailable");
      }

      const hookDirectory = join(root, HOOK_DIRECTORY_NAME);
      const hooksFilePath = join(root, HOOKS_FILE_NAME);
      const hookCommand = createNodeHookCommand(join(hookDirectory, PROJECT_HOOK_SCRIPT_FILE_NAME));
      const config = renderMemmyProjectHookConfig({
        memmyConfigPath,
        codexHome: root
      });
      const trustHooks = deps.trustHooks ?? prepareCodexHookTrust(root);
      // 与记忆钩子同样的回滚：脚本、运行时、配置与 hooks.json 一起回到安装前的样子。
      await withCodexFileRollback(
        [
          join(hookDirectory, PROJECT_HOOK_SCRIPT_FILE_NAME),
          join(hookDirectory, PROJECT_HOOK_RUNTIME_FILE_NAME),
          join(hookDirectory, PROJECT_HOOK_CONFIG_FILE_NAME),
          hooksFilePath
        ],
        async (transaction) => {
          await installProjectHookBundle(hookDirectory, { source: CODEX_TARGET_ID, mode: "codex", config }, transaction.writeFile);
          await upsertCodexProjectHookConfig(hooksFilePath, hookCommand, transaction.writeFile);
          await trustHooks({
            codexHomeDirectory: root,
            hooksFilePath,
            hookCommand,
            events: PROJECT_HOOK_TRUST_EVENTS
          });
        }
      );
    },

    async uninstallProjectHook() {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return;
      }

      await removeCodexProjectHookConfig(join(root, HOOKS_FILE_NAME));
      await removeProjectHookBundle(join(root, HOOK_DIRECTORY_NAME));
    },

    async isProjectHookInstalled() {
      const root = await this.resolveRootDirectory();
      if (!root) return false;
      return await isProjectHookBundleInstalled(join(root, HOOK_DIRECTORY_NAME));
    },

    async isProjectHookCurrent() {
      const root = await this.resolveRootDirectory();
      if (!root) return false;
      const hookDirectory = join(root, HOOK_DIRECTORY_NAME);
      const current = await isInstalledProjectHookCurrent(hookDirectory, {
        source: CODEX_TARGET_ID,
        mode: "codex",
        config: renderMemmyProjectHookConfig({ memmyConfigPath, codexHome: root })
      });
      if (!current) return false;
      return await hasCodexProjectHookConfig(join(root, HOOKS_FILE_NAME));
    },

    async installPlugin(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        throw new Error("Codex is not installed or its directory is unavailable");
      }

      const trustHooks = deps.trustHooks ?? prepareCodexHookTrust(root);
      const hookDirectory = join(root, HOOK_DIRECTORY_NAME);
      const hookScriptPath = join(hookDirectory, HOOK_SCRIPT_FILE_NAME);
      const hookConfigPath = join(hookDirectory, HOOK_CONFIG_FILE_NAME);
      const hookConfig = {
        memmy_config_path: memmyConfigPath,
        ...(await readMemmyMemoryServiceConfig(memmyConfigPath))
      };
      const hooksFilePath = join(root, HOOKS_FILE_NAME);
      const bridgePath = join(hookDirectory, WORKSPACE_BRIDGE_FILE_NAME);
      const hookCommand = createNodeHookCommand(hookScriptPath);
      await withCodexFileRollback(
        [hookConfigPath, hookScriptPath, bridgePath, hooksFilePath, join(root, TARGET_FILE_NAME),
          join(root, "skills", "memmy-memory"), join(root, "skills", "memmy-resume"),
          join(root, "skills", MEMMY_PROJECT_SKILL_DIRECTORY_NAME),
          join(hookDirectory, LEGACY_HOOK_SCRIPT_FILE_NAME)],
        async (transaction) => {
          await mkdir(hookDirectory, { recursive: true });
          await transaction.writeFile(hookConfigPath, `${JSON.stringify(hookConfig, null, 2)}\n`);
          await transaction.writeFile(hookScriptPath, renderMemmyResumeHookScript({ source: CODEX_TARGET_ID, mode: "codex" }));
          await transaction.writeFile(bridgePath, await loadMemmyWorkspaceBridgeRuntimeAsset());
          await upsertCodexHookConfig(hooksFilePath, hookCommand, transaction.writeFile);
          await transaction.removeFile(join(hookDirectory, LEGACY_HOOK_SCRIPT_FILE_NAME));
          const manifest = renderMemmyPluginSkillManifest(_targetId);
          const filePath = join(root, TARGET_FILE_NAME);
          await transaction.writeFile(
            filePath,
            upsertMarkerBlock(removeLegacyMarkerBlock(await readTextFile(filePath)), renderMemmySkillBootstrapManifest(manifest))
          );
          await transaction.replaceDirectory(join(root, "skills", "memmy-memory"), renderMemmySkillDirectoryFiles(manifest));
          await transaction.replaceDirectory(join(root, "skills", "memmy-resume"), [{ relativePath: "SKILL.md", content: renderMemmyResumeSkillFile(CODEX_TARGET_ID) }]);
          await transaction.replaceDirectory(join(root, "skills", MEMMY_PROJECT_SKILL_DIRECTORY_NAME), [{ relativePath: "SKILL.md", content: renderMemmyProjectSkillFile({ source: CODEX_TARGET_ID }) }]);
          // Trust only after all installation files have been written successfully.
          await trustHooks({ codexHomeDirectory: root, hooksFilePath, hookCommand });
          await transaction.writeFile(
            hookConfigPath,
            `${JSON.stringify({ ...hookConfig, ...(await memmyHookRevisionField(CODEX_TARGET_ID, "codex")) }, null, 2)}\n`
          );
        }
      );
    },

    async uninstallPlugin(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return;
      }

      await removeCodexHookConfig(join(root, HOOKS_FILE_NAME));
      await rm(join(root, HOOK_DIRECTORY_NAME, HOOK_SCRIPT_FILE_NAME), { force: true });
      await rm(join(root, HOOK_DIRECTORY_NAME, LEGACY_HOOK_SCRIPT_FILE_NAME), { force: true });
      await rm(join(root, HOOK_DIRECTORY_NAME, HOOK_CONFIG_FILE_NAME), { force: true });
      await rm(join(root, HOOK_DIRECTORY_NAME, WORKSPACE_BRIDGE_FILE_NAME), { force: true });
      const filePath = join(root, TARGET_FILE_NAME);
      await writeFileAtomically(filePath, removeMarkerBlock(removeLegacyMarkerBlock(await readTextFile(filePath))));
      await removeMemmyResumeSkillDirectory(root);
      await removeMemmySkillDirectory(root);
      await removeMemmyProjectSkillDirectory(root);
    }
  };
  return {
    ...target,
    installProjectHook: () => withCodexInstallationLock(rootDirectory, () => target.installProjectHook!()),
    uninstallProjectHook: () => withCodexInstallationLock(rootDirectory, () => target.uninstallProjectHook!()),
    install: (manifest) => withCodexInstallationLock(rootDirectory, () => target.install(manifest)),
    uninstall: (id) => withCodexInstallationLock(rootDirectory, () => target.uninstall(id)),
    installPlugin: (id) => withCodexInstallationLock(rootDirectory, () => target.installPlugin!(id)),
    uninstallPlugin: (id) => withCodexInstallationLock(rootDirectory, () => target.uninstallPlugin!(id))
  };
}

async function readTextFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "";
    }

    throw error;
  }
}

async function readJsonConfig(filePath: string): Promise<Record<string, unknown>> {
  const content = await readTextFile(filePath);
  if (!content.trim()) {
    return {};
  }

  const parsed = JSON.parse(content) as unknown;
  return isRecord(parsed) ? { ...parsed } : {};
}

async function resolveExistingDirectory(directory: string): Promise<string | null> {
  try {
    const stats = await stat(directory);
    return stats.isDirectory() ? directory : null;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

function upsertMarkerBlock(existing: string, manifest: SkillManifest): string {
  const block = renderMarkerBlock(manifest);
  const pattern = createMarkerBlockPattern(manifest.marker);
  if (pattern.test(existing)) {
    return existing.replace(pattern, block);
  }

  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  return `${existing}${separator}${block}`;
}

function removeMarkerBlock(existing: string): string {
  return existing.replace(new RegExp(createMarkerBlockPattern(START_MARKER), "gm"), "");
}

function removeLegacyMarkerBlock(existing: string): string {
  return existing.replace(new RegExp(createMarkerBlockPattern(LEGACY_CLI_START_MARKER, LEGACY_CLI_END_MARKER), "gm"), "");
}

async function upsertCodexHookConfig(filePath: string, hookCommand: string, write = writeFileAtomically): Promise<void> {
  const config = await readJsonConfig(filePath);
  const hooks = toMutableRecord(config.hooks);
  hooks.UserPromptSubmit = [
    ...removeCodexResumeHookEntries(hooks.UserPromptSubmit),
    {
      hooks: [
        {
          type: "command",
          command: hookCommand,
          timeout: HOOK_TIMEOUT_SECONDS,
          statusMessage: "Searching Memmy resume candidates"
        }
      ]
    }
  ];
  hooks.Stop = [
    ...removeCodexResumeHookEntries(hooks.Stop),
    {
      hooks: [
        {
          type: "command",
          command: hookCommand,
          timeout: HOOK_TIMEOUT_SECONDS,
          statusMessage: "Saving Memmy turn"
        }
      ]
    }
  ];
  hooks.SessionStart = codexHookEntries(hooks.SessionStart, hookCommand, "Loading Memmy world model");
  hooks.PostCompact = codexHookEntries(hooks.PostCompact, hookCommand, "Updating Memmy world model");
  hooks.SessionEnd = codexHookEntries(hooks.SessionEnd, hookCommand, "Closing Memmy memory session", SESSION_END_TIMEOUT_SECONDS);
  config.hooks = hooks;
  await write(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

async function removeCodexHookConfig(filePath: string): Promise<void> {
  const existing = await readTextFile(filePath);
  if (!existing.trim()) {
    return;
  }

  const config = await readJsonConfig(filePath);
  const hooks = toMutableRecord(config.hooks);
  const userPromptSubmitEntries = removeCodexResumeHookEntries(hooks.UserPromptSubmit);
  if (userPromptSubmitEntries.length > 0) {
    hooks.UserPromptSubmit = userPromptSubmitEntries;
  } else {
    delete hooks.UserPromptSubmit;
  }
  const stopEntries = removeCodexResumeHookEntries(hooks.Stop);
  if (stopEntries.length > 0) {
    hooks.Stop = stopEntries;
  } else {
    delete hooks.Stop;
  }
  for (const event of ["SessionStart", "PostCompact", "SessionEnd"] as const) {
    const entries = removeCodexResumeHookEntries(hooks[event]);
    if (entries.length > 0) hooks[event] = entries;
    else delete hooks[event];
  }

  if (Object.keys(hooks).length > 0) {
    config.hooks = hooks;
  } else {
    delete config.hooks;
  }

  await writeFileAtomically(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

function codexHookEntries(value: unknown, hookCommand: string, statusMessage: string, timeout = HOOK_TIMEOUT_SECONDS): Record<string, unknown>[] {
  return [
    ...removeCodexResumeHookEntries(value),
    { hooks: [{ type: "command", command: hookCommand, timeout, statusMessage }] },
  ];
}

function removeCodexResumeHookEntries(value: unknown): Record<string, unknown>[] {
  return removeCodexHookEntries(value, isMemmyResumeHook);
}

/**
 * 两个钩子共用 `hooks.json`，各自只删自己的条目：记忆钩子按 `memmy-resume-hook.mjs` 认，
 * 项目钩子按 `memmy-project-hook.mjs` 认，文件名不同，互不误删。
 */
function removeCodexHookEntries(
  value: unknown,
  isOwn: (value: unknown) => boolean
): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const entries: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    const hookItems = Array.isArray(item.hooks) ? item.hooks : [];
    const filteredHooks = hookItems.filter((hook) => !isOwn(hook));
    if (filteredHooks.length > 0 || hookItems.length === 0) {
      entries.push(hookItems.length === 0 ? { ...item } : { ...item, hooks: filteredHooks });
    }
  }
  return entries;
}

function isMemmyResumeHook(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.command === "string" &&
    (value.command.includes(HOOK_SCRIPT_FILE_NAME) || value.command.includes(LEGACY_HOOK_SCRIPT_FILE_NAME));
}

function isMemmyProjectHook(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.command === "string" &&
    value.command.includes(PROJECT_HOOK_SCRIPT_FILE_NAME);
}

async function upsertCodexProjectHookConfig(filePath: string, hookCommand: string, write = writeFileAtomically): Promise<void> {
  const config = await readJsonConfig(filePath);
  const hooks = toMutableRecord(config.hooks);
  for (const { event, statusMessage } of PROJECT_HOOKS_FILE_EVENTS) {
    hooks[event] = [
      ...removeCodexProjectHookEntries(hooks[event]),
      { hooks: [{ type: "command", command: hookCommand, timeout: HOOK_TIMEOUT_SECONDS, statusMessage }] }
    ];
  }
  config.hooks = hooks;
  await write(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

async function removeCodexProjectHookConfig(filePath: string): Promise<void> {
  const existing = await readTextFile(filePath);
  if (!existing.trim()) {
    return;
  }

  const config = await readJsonConfig(filePath);
  const hooks = toMutableRecord(config.hooks);
  for (const { event } of PROJECT_HOOKS_FILE_EVENTS) {
    const entries = removeCodexProjectHookEntries(hooks[event]);
    if (entries.length > 0) hooks[event] = entries;
    else delete hooks[event];
  }

  if (Object.keys(hooks).length > 0) {
    config.hooks = hooks;
  } else {
    delete config.hooks;
  }
  await writeFileAtomically(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

/** `hooks.json` 里是否还写着项目钩子的条目：文件对得上但条目被删掉也算没装好。 */
async function hasCodexProjectHookConfig(filePath: string): Promise<boolean> {
  const config = await readJsonConfig(filePath);
  const hooks = toMutableRecord(config.hooks);
  return PROJECT_HOOKS_FILE_EVENTS.every(({ event }) => {
    const entries = Array.isArray(hooks[event]) ? hooks[event] as unknown[] : [];
    return entries.some((item) => {
      const hookItems = isRecord(item) && Array.isArray(item.hooks) ? item.hooks : [];
      return hookItems.some(isMemmyProjectHook);
    });
  });
}

function removeCodexProjectHookEntries(value: unknown): Record<string, unknown>[] {
  return removeCodexHookEntries(value, isMemmyProjectHook);
}

function renderMarkerBlock(manifest: SkillManifest): string {
  return `${manifest.marker}\n${manifest.content.trimEnd()}\n${END_MARKER}\n`;
}

function createMarkerBlockPattern(startMarker: string, endMarker = END_MARKER): RegExp {
  return new RegExp(`${escapeRegExp(startMarker)}\\r?\\n[\\s\\S]*?${escapeRegExp(endMarker)}(?:\\r?\\n)?`, "m");
}

async function writeFileAtomically(filePath: string, content: string | Buffer, mode?: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tempPath, content, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true });
  }
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toMutableRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
