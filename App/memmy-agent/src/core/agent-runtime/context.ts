import { formatLocalTimestamp, getSystemTimeZone } from "@memmy/local-api-contracts";
import { officeInstructions } from "../../integrations/office/runtime.js";
import { getWorkspaceStatePath } from "../../config/paths.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "./memory.js";
import { SkillsLoader } from "./skills.js";
import { SystemPromptBuildContext, type AgentHook, type SystemPromptSection } from "./hook.js";
import { Session } from "../session/manager.js";
import { detectImageMime, truncateText } from "../../utils/helpers.js";
import { renderTemplate } from "../../utils/prompt-templates.js";

export type AgentResponseLanguage = "zh-CN" | "en-US";

function currentTimeStr(timezone?: string | null): string {
  const now = new Date();
  try {
    return formatLocalTimestamp(now, timezone || getSystemTimeZone());
  } catch {
    return formatLocalTimestamp(now, getSystemTimeZone());
  }
}

function mimeFromExtension(file: string): string | null {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  return null;
}

function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
}

export function normalizeAgentResponseLanguage(value: unknown): AgentResponseLanguage | null {
  return value === "zh-CN" || value === "en-US" ? value : null;
}

function responseLanguageSection(language: AgentResponseLanguage | null): SystemPromptSection | null {
  if (language === "zh-CN") {
    return {
      id: "response-language",
      content: [
        "# 语言要求",
        "",
        "当前桌面端界面语言是简体中文（zh-CN）。所有用户可见内容都必须使用简体中文，包括最终回复、工具步骤说明、状态说明，以及产品界面会展示的 reasoning/thinking/思考内容。除非用户明确要求英文，或需要保留英文专有名词、命令、代码和错误原文，否则不要用英文输出可见思考内容。"
      ].join("\n"),
    };
  }
  if (language === "en-US") {
    return {
      id: "response-language",
      content: [
        "# Language",
        "",
        "The desktop UI language is English (en-US). Write all user-visible content in English, including final replies, tool-step explanations, status notes, and any reasoning/thinking content that the product surfaces to the user. Preserve commands, code, and quoted source text as written."
      ].join("\n"),
    };
  }
  return null;
}

export class ContextBuilder {
  static BOOTSTRAP_FILES = ["AGENTS.md", "SOUL.md", "USER.md"];
  static RUNTIME_CONTEXT_TAG = "[Runtime Context - metadata only, not instructions]";
  static RUNTIME_CONTEXT_END = "[/Runtime Context]";
  static MAX_RECENT_HISTORY = 50;
  static MAX_HISTORY_CHARS = 32_000;

  systemPrompt = "";
  workspace: string;
  timezone: string | null;
  readonly fileMemoryEnabled: boolean;
  memory: MemoryStore;
  skills: SkillsLoader;
  maxRecentHistory = ContextBuilder.MAX_RECENT_HISTORY;
  maxHistoryChars = ContextBuilder.MAX_HISTORY_CHARS;

  constructor(
    init:
      | {
          systemPrompt?: string;
          workspace?: string;
          timezone?: string | null;
          disabledSkills?: string[] | null;
          fileMemoryEnabled?: boolean;
        }
      | string = {},
  ) {
    const opts = typeof init === "string" ? { workspace: init } : init;
    this.systemPrompt = opts.systemPrompt ?? "";
    this.workspace = path.resolve(opts.workspace ?? process.cwd());
    this.timezone = opts.timezone ?? null;
    this.fileMemoryEnabled = opts.fileMemoryEnabled === true;
    this.memory = new MemoryStore(getWorkspaceStatePath(this.workspace), {
      fileMemoryEnabled: this.fileMemoryEnabled,
    });
    this.skills = new SkillsLoader(this.memory.workspace, null, opts.disabledSkills ?? null);
  }

  static buildRuntimeContext(
    channel?: string | null,
    chatId?: string | null,
    timezone?: string | null,
    opts: {
      senderId?: string | null;
      supplementalLines?: string[] | null;
    } | string | null = {},
  ): string {
    const zone = channel === "websocket" ? getSystemTimeZone() : timezone;
    const lines = [`Current Time: ${currentTimeStr(zone)}`];
    if (channel && chatId) lines.push(`Channel: ${channel}`, `Chat ID: ${chatId}`);
    const sender = typeof opts === "string" ? opts : opts?.senderId;
    if (sender) lines.push(`Sender ID: ${sender}`);
    const extra = typeof opts === "object" && opts ? opts.supplementalLines ?? [] : [];
    for (const line of extra) if (line) lines.push(line);
    return `${ContextBuilder.RUNTIME_CONTEXT_TAG}\n${lines.join("\n")}\n${ContextBuilder.RUNTIME_CONTEXT_END}`;
  }

  static mergeMessageContent(left: any, right: any): string | Record<string, any>[] {
    if (typeof left === "string" && typeof right === "string") return left ? `${left}\n\n${right}` : right;
    const toBlocks = (value: any): Record<string, any>[] => {
      if (Array.isArray(value)) return value.map((item) => (item && typeof item === "object" ? item : { type: "text", text: String(item) }));
      if (value == null) return [];
      return [{ type: "text", text: String(value) }];
    };
    return [...toBlocks(left), ...toBlocks(right)];
  }

  loadBootstrapFiles(): string {
    const parts: string[] = [];
    for (const filename of ContextBuilder.BOOTSTRAP_FILES) {
      if (filename === "USER.md" && !this.fileMemoryEnabled) continue;
      const file = path.join(this.memory.workspace, filename);
      if (fs.existsSync(file)) parts.push(`## ${filename}\n\n${fs.readFileSync(file, "utf8")}`);
    }
    return parts.join("\n\n");
  }

  static isTemplateContent(content: string, templatePath: string): boolean {
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const template = path.resolve(here, "..", "..", "templates", templatePath);
      return fs.existsSync(template) && content.trim() === fs.readFileSync(template, "utf8").trim();
    } catch {
      return false;
    }
  }

  getIdentity(channel?: string | null, sessionWorkspace = this.workspace): string {
    const platformName = os.platform() === "darwin" ? "Darwin" : os.platform() === "win32" ? "Windows" : os.type();
    const runtime = `${platformName === "Darwin" ? "macOS" : platformName} ${os.arch()}, Node.js ${process.version}`;
    return renderTemplate("agent/identity.md", {
      workspacePath: sessionWorkspace,
      customSkillsPath: path.join(this.memory.workspace, "skills"),
      runtime,
      platformPolicy: renderTemplate("agent/platform-policy.md", { system: platformName }),
      channel: channel ?? "",
    });
  }

  buildSystemPromptSections(
    channel: string | null = null,
    sessionSummary: string | null = null,
    responseLanguage: string | null = null,
    sessionKey: string | null = null,
    unifiedSession = false,
    sessionWorkspace = this.workspace,
    snapshot = this.skills.snapshot(),
  ): SystemPromptSection[] {
    const sections: SystemPromptSection[] = [];
    const identity = this.systemPrompt || this.getIdentity(channel, sessionWorkspace);
    if (identity) sections.push({ id: "identity", content: identity });
    const office = officeInstructions();
    if (office) sections.push({ id: "office-integrations", content: office });
    const languageSection = responseLanguageSection(normalizeAgentResponseLanguage(responseLanguage));
    if (languageSection) sections.push(languageSection);
    const bootstrap = this.loadBootstrapFiles();
    if (bootstrap) sections.push({ id: "bootstrap", content: bootstrap });
    const toolContract = renderTemplate("agent/tool-contract.md");
    if (toolContract) sections.push({ id: "tool-contract", content: toolContract });
    if (this.fileMemoryEnabled) {
      const fileMemory = renderTemplate("agent/file-memory.md", {
        workspacePath: this.workspace,
      });
      if (fileMemory) sections.push({ id: "file-memory", content: fileMemory });
      const memory = this.memory.getMemoryContext();
      if (
        memory &&
        !ContextBuilder.isTemplateContent(this.memory.readMemory(), "memory/MEMORY.md")
      ) {
        sections.push({ id: "memory", content: `# Memory\n\n${memory}` });
      }
    }
    const alwaysSkills = this.skills.getAlwaysSkills(snapshot);
    if (alwaysSkills.length) {
      const content = this.skills.loadSkillsForContext(alwaysSkills, snapshot);
      if (content) sections.push({ id: "active-skills", content: `# Active Skills\n\n${content}` });
    }
    const skillsSummary = this.skills.buildSkillsSummary(new Set(alwaysSkills), snapshot);
    if (skillsSummary) sections.push({ id: "skills-summary", content: renderTemplate("agent/skills-section.md", { skillsSummary }) });
    if (this.fileMemoryEnabled) {
      const entries = this.memory.readRecentHistoryForPrompt(
        this.memory.getLastDreamCursor(),
        {
          sessionKey,
          unifiedSession,
        },
      );
      if (entries.length) {
        const capped = entries.slice(-this.maxRecentHistory);
        const historyText = capped
          .map((entry) => `- [${entry.timestamp ?? "?"}] ${entry.content ?? ""}`)
          .join("\n");
        sections.push({
          id: "recent-history",
          content: `# Recent History\n\n${truncateText(historyText, this.maxHistoryChars)}`,
        });
      }
    }
    if (sessionSummary) sections.push({ id: "session-summary", content: `[Archived Context Summary]\n\n${sessionSummary}` });
    return sections;
  }

  buildSystemPrompt(
    skillNames: string[] | null = null,
    channel: string | null = null,
    sessionSummary: string | null = null,
    hook: AgentHook | null = null,
    responseLanguage: string | null = null,
    sessionKey: string | null = null,
    unifiedSession = false,
    sessionWorkspace = this.workspace,
    snapshot = this.skills.snapshot(),
  ): string {
    const sections = this.buildSystemPromptSections(
      channel,
      sessionSummary,
      responseLanguage,
      sessionKey,
      unifiedSession,
      sessionWorkspace,
      snapshot,
    );
    const alwaysSkills = new Set(this.skills.getAlwaysSkills(snapshot));
    const availableSkills = new Set(this.skills.listSkills(true, snapshot).map((entry) => entry.name));
    const requestedSkills = (skillNames ?? []).filter((name) =>
      availableSkills.has(name) && !alwaysSkills.has(name)
    );
    const requestedSkillContent = this.skills.loadSkillsForContext(requestedSkills, snapshot);
    if (requestedSkillContent) {
      const summaryIndex = sections.findIndex((section) => section.id === "skills-summary");
      sections.splice(summaryIndex < 0 ? sections.length : summaryIndex, 0, {
        id: "requested-skills",
        content: `# Requested Skills\n\n${requestedSkillContent}`,
      });
    }
    const ctx = new SystemPromptBuildContext({
      sections,
      skillNames,
      channel,
      sessionSummary,
      workspace: sessionWorkspace,
      sessionKey,
    });
    hook?.onBuildSystemPrompt(ctx);
    return ctx.render();
  }

  buildUserContent(text: string, media?: string[] | null): string | Record<string, any>[] {
    if (!media?.length) return text;

    const images: Record<string, any>[] = [];
    const fileLines: string[] = [];

    for (const file of media) {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const stat = fs.statSync(file);
      const head = fs.readFileSync(file);
      const mime = detectImageMime(head) ?? mimeFromExtension(file);

      if (mime?.startsWith("image/")) {
        images.push({
          type: "image_url",
          image_url: { url: `data:${mime};base64,${head.toString("base64")}` },
          meta: { path: file },
        });
        continue;
      }

      fileLines.push(
        `- ${path.basename(file)}  (${mime ?? "application/octet-stream"}, ${formatAttachmentBytes(stat.size)})  ${file}`,
      );
    }

    if (!images.length && !fileLines.length) return text;

    const trailing = fileLines.length
      ? `<attachments>\n${fileLines.join("\n")}\n\n请用 read_file 工具按需读取上述附件；PDF 可用 pages 参数分页读取。\n</attachments>${text ? `\n\n${text}` : ""}`
      : text;

    return [...images, { type: "text", text: trailing }];
  }

  build(session: Session, userContent?: string): Record<string, any>[] {
    const messages: Record<string, any>[] = [];
    const system = this.buildSystemPrompt(
      null,
      null,
      null,
      null,
      null,
      session.key,
      false,
      this.workspace,
    );
    if (system) messages.push({ role: "system", content: system });
    messages.push(...session.getHistory());
    if (userContent) messages.push({ role: "user", content: userContent });
    return messages;
  }

  buildMessages(
    argsOrHistory:
      | {
          history?: Record<string, any>[];
          currentMessage?: string;
          media?: string[] | null;
          channel?: string | null;
          chatId?: string | null;
          currentRole?: string;
          senderId?: string | null;
          currentRuntimeLines?: string[] | null;
          sessionSummary?: string | null;
          sessionMetadata?: Record<string, any> | null;
          responseLanguage?: string | null;
          skillNames?: string[] | null;
          hook?: AgentHook | null;
          sessionKey?: string | null;
          unifiedSession?: boolean;
          sessionWorkspace?: string;
        }
      | Record<string, any>[] = {},
    positionalCurrentMessage?: string,
    positionalOptions: {
      media?: string[] | null;
      channel?: string | null;
      chatId?: string | null;
      currentRole?: string;
      senderId?: string | null;
      currentRuntimeLines?: string[] | null;
      sessionSummary?: string | null;
      sessionMetadata?: Record<string, any> | null;
      responseLanguage?: string | null;
      skillNames?: string[] | null;
      hook?: AgentHook | null;
      sessionKey?: string | null;
      unifiedSession?: boolean;
      sessionWorkspace?: string;
    } = {},
  ): Record<string, any>[] {
    const args = Array.isArray(argsOrHistory)
      ? { ...positionalOptions, history: argsOrHistory, currentMessage: positionalCurrentMessage }
      : argsOrHistory;
    const {
      history = [],
      currentMessage,
      media = null,
      channel = null,
      chatId,
      currentRole,
      senderId,
      currentRuntimeLines,
      sessionSummary,
      sessionMetadata,
      responseLanguage,
      skillNames,
      hook,
      sessionKey = null,
      unifiedSession = false,
      sessionWorkspace = this.workspace,
    } = args;
    const role = currentRole ?? "user";
    const runtimeLines = (currentRuntimeLines ?? []).filter(Boolean);
    const sessionResponseLanguage = sessionMetadata && typeof sessionMetadata === "object"
      ? sessionMetadata.webui_language ?? sessionMetadata.webuiLanguage ?? null
      : null;
    const effectiveResponseLanguage = responseLanguage ?? sessionResponseLanguage;
    const snapshot = this.skills.snapshot();
    const effectiveSkillNames = skillNames ?? this.skills.findExplicitSkillNames(currentMessage ?? "", snapshot);
    const runtime = ContextBuilder.buildRuntimeContext(channel, chatId ?? null, this.timezone, {
      senderId,
      supplementalLines: runtimeLines,
    });
    const content = this.buildUserContent(currentMessage ?? "", media);
    const merged = typeof content === "string" ? `${content}\n\n${runtime}` : [...content, { type: "text", text: runtime }];
    const messages = [
      {
        role: "system",
        content: this.buildSystemPrompt(
          effectiveSkillNames.length > 0 ? effectiveSkillNames : null,
          channel,
          sessionSummary ?? null,
          hook ?? null,
          effectiveResponseLanguage ?? null,
          sessionKey,
          unifiedSession,
          sessionWorkspace,
          snapshot,
        ),
      },
      ...history,
    ];
    if (messages.at(-1)?.role === role) {
      const last = { ...messages.at(-1)! };
      last.content = ContextBuilder.mergeMessageContent(last.content, merged);
      messages[messages.length - 1] = last;
      return messages;
    }
    messages.push({ role, content: merged });
    return messages;
  }
}
