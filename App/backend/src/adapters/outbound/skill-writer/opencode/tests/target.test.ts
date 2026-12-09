import "../../tests/isolated-target-home.js";
/** Target tests. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SkillManifest } from "../../types.js";
import { createOpencodeSkillTarget } from "../index.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("opencode skill target", () => {
  it("installs, replaces, and uninstalls the global Memmy bootstrap and Skill directory", async () => {
    const { rootDirectory, manifest } = createFixture();
    const target = createOpencodeSkillTarget({ rootDirectory });
    mkdirSync(join(rootDirectory, "skills", "memmy-memory", "references"), { recursive: true });
    writeFileSync(join(rootDirectory, "skills", "memmy-memory", "references", "search.md"), "old reference", "utf8");
    writeFileSync(
      join(rootDirectory, "AGENTS.md"),
      ["manual", "<!-- memmy-memory cli : start -->", "old cli", "<!-- memmy-memory cli : end -->", ""].join("\n"),
      "utf8"
    );

    await target.install(manifest);
    expect(readTargetFile(rootDirectory)).toContain("The `memmy-memory` skill is installed at `skills/memmy-memory/SKILL.md`.");
    expect(readTargetFile(rootDirectory)).not.toContain("Call memmy-memory search when context is needed.");
    const skillFile = readFileSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"), "utf8");
    expect(skillFile).toContain("# Memmy");
    expect(skillFile).toContain("Call memmy-memory search when context is needed.");
    expect(existsSync(join(rootDirectory, "skills", "memmy-memory", "references"))).toBe(false);
    await expect(target.isInstalled("opencode")).resolves.toBe(true);

    writeFileSync(
      join(rootDirectory, "AGENTS.md"),
      ["manual prefix", "<!-- memmy:start v=1 -->", "old", "<!-- memmy:end v=1 -->", "manual suffix", ""].join("\n"),
      "utf8"
    );
    await target.install(manifest);
    await target.uninstall("opencode");
    expect(readTargetFile(rootDirectory)).toBe(["manual prefix", "manual suffix", ""].join("\n"));
    expect(existsSync(join(rootDirectory, "skills", "memmy-memory"))).toBe(false);
  });

  it("initializes a missing Opencode config directory", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-opencode-missing-"));
    const rootDirectory = join(tempDir, ".config", "opencode");
    const target = createOpencodeSkillTarget({ rootDirectory });
    const manifest = createManifest("opencode");

    await expect(target.resolveRootDirectory()).resolves.toBe(rootDirectory);
    await expect(target.isInstalled("opencode")).resolves.toBe(false);
    await target.install(manifest);
    expect(existsSync(join(rootDirectory, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"))).toBe(true);
  });

  it("installs and uninstalls the native OpenCode Memmy plugin", async () => {
    const { rootDirectory } = createFixture();
    const memmyConfigPath = join(rootDirectory, "memmy-config.yaml");
    writeFileSync(
      memmyConfigPath,
      "memmyMemory:\n  storage:\n    endpoint: http://127.0.0.1:18991\n    token: opencode-token\n",
      "utf8"
    );
    writeFileSync(join(rootDirectory, "AGENTS.md"), "manual instructions\n", "utf8");
    const target = createOpencodeSkillTarget({ rootDirectory, memmyConfigPath });

    await target.installPlugin?.("opencode");

    const pluginPath = join(rootDirectory, "plugins", "memmy-memory.js");
    const pluginConfigPath = join(rootDirectory, "plugins", "memmy-memory-config.json");
    const commandPath = join(rootDirectory, "commands", "memmy-resume.md");
    const pluginSource = readFileSync(pluginPath, "utf8");
    const pluginConfig = JSON.parse(readFileSync(pluginConfigPath, "utf8")) as {
      endpoint?: string;
      memmy_config_path?: string;
      token?: string;
      userId?: string;
      workspaceHostId?: string;
    };
    const commandSource = readFileSync(commandPath, "utf8");
    const skillSource = readFileSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"), "utf8");

    expect(pluginConfig).toMatchObject({
      memmy_config_path: memmyConfigPath,
      endpoint: "http://127.0.0.1:18991",
      token: "opencode-token",
      userId: "local-user",
      workspaceHostId: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
    const bridgePath = join(rootDirectory, "plugins", "memmy-workspace-bridge.mjs");
    expect(existsSync(bridgePath)).toBe(true);
    expect(pluginSource).not.toContain('from "@opencode-ai/plugin"');
    expect(pluginSource).toContain("export default");
    expect(pluginSource).toContain('"chat.message"');
    expect(pluginSource).toContain('"experimental.text.complete"');
    expect(pluginSource).toContain('event: async ({ event }) =>');
    expect(pluginSource).toContain("dispose: async () =>");
    expect(pluginSource).toContain("memmy_memory_search: tool");
    expect(pluginSource).toContain('"Memmy request to " + url + " failed: " + formatErrorWithCause(error)');
    expect(commandSource).toContain("MEMMY_RESUME_COMMAND_ARGUMENTS:");
    expect(commandSource).toContain("$ARGUMENTS");
    expect(skillSource).toContain("# Memmy Memory");
    expect(skillSource).toContain("A Memmy Memory Hook or plugin is installed for this agent.");
    expect(skillSource).toContain("The installed integration automatically recalls relevant context and captures completed turns.");
    expect(skillSource).toContain('memmy-memory search "query text" --source opencode');
    expect(skillSource).not.toContain("memmy-memory add");
    expect(skillSource).not.toContain("Call memmy-memory search when context is needed.");
    expect(readTargetFile(rootDirectory)).toContain("manual instructions");
    expect(readTargetFile(rootDirectory)).toContain("The `memmy-memory` skill is installed");

    await target.uninstallPlugin?.("opencode");

    expect(existsSync(pluginPath)).toBe(false);
    expect(existsSync(pluginConfigPath)).toBe(false);
    expect(existsSync(bridgePath)).toBe(false);
    expect(existsSync(commandPath)).toBe(false);
    expect(existsSync(join(rootDirectory, "skills", "memmy-memory"))).toBe(false);
    expect(readTargetFile(rootDirectory)).toBe("manual instructions\n");
  });

  it("recalls context and flushes a completed OpenCode turn with tool traces", async () => {
    const { rootDirectory } = createFixture();
    const target = createOpencodeSkillTarget({
      rootDirectory,
      memmyConfigPath: join(rootDirectory, "missing-memmy-config.yaml")
    });
    await target.installPlugin?.("opencode");
    const launchFolder = join(rootDirectory, "packages", "api");
    const hooks = await loadPluginHooks(rootDirectory, launchFolder);
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = url instanceof Request ? new URL(url.url) : url instanceof URL ? url : new URL(String(url));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      requests.push({ path: targetUrl.pathname, body });
      if (targetUrl.pathname === "/api/v1/sessions/open") {
        return jsonResponse({ sessionId: "memmy-session-1" });
      }
      if (targetUrl.pathname === "/api/v1/turns/start") {
        return jsonResponse({
          turnId: "memmy-turn-1",
          sourceMemoryIds: ["trace-1"],
          injectedContext: { markdown: "User prefers concise answers." }
        });
      }
      if (targetUrl.pathname === "/api/v1/source-turns/complete") {
        return jsonResponse({ status: "stored", result: { l1MemoryIds: ["trace-new"] } });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;
    // Capture reads the finished turn back from opencode.db, so the plugin needs a real one.
    const dataHome = join(rootDirectory, "xdg-data");
    writeOpencodeTurnFixture(dataHome, {
      sessionId: "session-1",
      userMessageId: "message-user-1",
      query: "请检查 README",
      answer: "检查完成",
      directory: rootDirectory
    });
    const previousDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dataHome;

    try {
      const parts: PluginPart[] = [{
        id: "part-user-1",
        messageID: "message-user-1",
        sessionID: "session-1",
        type: "text",
        text: "请检查 README"
      }];
      await hooks["chat.message"](
        { sessionID: "session-1", messageID: "message-user-1", agent: "build" },
        { message: { id: "message-user-1" }, parts }
      );
      expect(parts[0]?.text).toContain('<memmy_memory_context source="turn_start">');
      expect(parts[0]?.text).toContain("User prefers concise answers.");
      expect(parts[0]?.text).toContain("<current_user_request>\n请检查 README");

      await hooks["tool.execute.before"](
        { tool: "read", sessionID: "session-1", callID: "call-1" },
        { args: { filePath: "README.md" } }
      );
      await hooks["tool.execute.after"](
        { tool: "read", sessionID: "session-1", callID: "call-1", args: { filePath: "README.md" } },
        { title: "README.md", output: "README contents", metadata: {} }
      );
      await hooks["experimental.text.complete"](
        { sessionID: "session-1", messageID: "message-assistant-1", partID: "part-assistant-1" },
        { text: "检查完成" }
      );
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: "session-1" } } });
      await hooks.dispose();

      expect(requests.find(request => request.path === "/api/v1/sessions/open")?.body).toMatchObject({
        workspacePath: rootDirectory, meta: { launchFolder }
      });
      expect(requests.find((request) => request.path === "/api/v1/turns/start")?.body).toMatchObject({
        query: "请检查 README",
        source: "opencode",
        turnId: "message-user-1"
      });
      const completion = requests.find((request) => request.path.endsWith("/complete"));
      expect(completion?.path).toBe("/api/v1/source-turns/complete");
      expect(completion?.body).toMatchObject({
        adapterId: "memmy-opencode-plugin",
        channel: "hook",
        sessionId: "memmy-session-1",
        query: "请检查 README",
        answer: "检查完成",
        status: "succeeded",
        toolCalls: [expect.objectContaining({ id: "toolu_read_1", name: "read", output: "README contents" })],
        sourceMemoryIds: ["trace-1"],
        sourceTurn: {
          source: "opencode",
          conversationId: "session-1",
          turnId: "message-user-1",
          completionEvidence: "assistant_completed:message-assistant-1"
        }
      });
      expect(completion?.body).not.toHaveProperty("episodeId");
    } finally {
      globalThis.fetch = originalFetch;
      if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousDataHome;
    }
  });

  it("searches with verbose results and formats snippet-only hits", async () => {
    const { rootDirectory } = createFixture();
    const target = createOpencodeSkillTarget({
      rootDirectory,
      memmyConfigPath: join(rootDirectory, "missing-memmy-config.yaml")
    });
    await target.installPlugin?.("opencode");
    const hooks = await loadPluginHooks(rootDirectory);
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = url instanceof Request ? new URL(url.url) : url instanceof URL ? url : new URL(String(url));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      requests.push({ path: targetUrl.pathname, body });
      if (targetUrl.pathname === "/api/v1/sessions/open") return jsonResponse({ sessionId: "memmy-tool-session" });
      if (targetUrl.pathname === "/api/v1/sessions/memmy-tool-session/close") return jsonResponse({ ok: true });
      if (targetUrl.pathname === "/api/v1/memory/search") {
        if (body.verbose !== true) return jsonResponse({ injectedContext: "service context only" });
        return jsonResponse({
          injectedContext: "service context",
          debug: { hits: [{ id: "memory-1", memoryLayer: "L1", title: "OpenCode memory", snippet: "Recovered from snippet" }] }
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    try {
      const result = await hooks.tool.memmy_memory_search.execute(
        { query: "memmy", layers: ["L1"] },
        { sessionID: "tool-session", agent: "build" }
      );
      expect(requests.find((request) => request.path === "/api/v1/memory/search")?.body).toMatchObject({
        query: "memmy",
        layers: ["L1"],
        source: "opencode",
        verbose: true,
        sessionId: "memmy-tool-session"
      });
      expect(result).toContain("Recovered from snippet");
      expect(result).toContain("[L1] OpenCode memory (memory-1)");
      expect(result).not.toContain("No relevant Memmy memories found.");
    } finally {
      try {
        await hooks.dispose();
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
    expect(requests.filter(request => request.path === "/api/v1/sessions/memmy-tool-session/close")).toHaveLength(1);
  });

  it("handles the OpenCode resume command and injects the selected episode", async () => {
    const { rootDirectory } = createFixture();
    const memmyConfigPath = join(rootDirectory, "memmy-config.yaml");
    writeFileSync(
      memmyConfigPath,
      [
        "memosMemory:",
        "  storage:",
        "    endpoint: http://127.0.0.1:18799",
        "memmyMemory:",
        "  storage:",
        "    endpoint: http://127.0.0.1:18960",
        ""
      ].join("\n"),
      "utf8"
    );
    const target = createOpencodeSkillTarget({
      rootDirectory,
      memmyConfigPath
    });
    await target.installPlugin?.("opencode");
    const hooks = await loadPluginHooks(rootDirectory);
    const requests: Array<{ origin: string; path: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = url instanceof Request ? new URL(url.url) : url instanceof URL ? url : new URL(String(url));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      requests.push({ origin: targetUrl.origin, path: targetUrl.pathname, body });
      if (targetUrl.pathname === "/api/v1/memory/search") {
        return jsonResponse({ debug: { hits: [{ id: "trace-1", score: 0.95 }] } });
      }
      if (targetUrl.pathname === "/api/v1/memory/trace-1") {
        return jsonResponse({
          id: "trace-1",
          updatedAt: "2026-07-09T10:00:00.000Z",
          refs: {
            episode: { id: "episode-1", title: "Resume task", status: "open", updatedAt: "2026-07-09T10:00:00.000Z" },
            rawTurn: { userText: "Implement the feature" }
          }
        });
      }
      if (targetUrl.pathname === "/api/v1/memory/episode-1") {
        return jsonResponse({
          id: "episode-1",
          title: "Resume task",
          body: "Full episode context",
          updatedAt: "2026-07-09T10:00:00.000Z",
          timeline: {
            rawTurns: [{ turnId: "old-turn", userText: "Implement the feature", assistantText: "Started" }],
            items: [{ id: "trace-1", memoryLayer: "L1", summary: "Work in progress" }]
          }
        });
      }
      if (targetUrl.pathname === "/api/v1/sessions/open") {
        return jsonResponse({ sessionId: "memmy-session-resume" });
      }
      if (targetUrl.pathname === "/api/v1/turns/start") {
        return jsonResponse({ turnId: "memmy-turn-resume", injectedContext: { markdown: "Additional context" } });
      }
      if (targetUrl.pathname.endsWith("/complete")) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    try {
      const commandParts: PluginPart[] = [{
        id: "command-part",
        messageID: "command-message",
        sessionID: "session-resume",
        type: "text",
        text: "MEMMY_RESUME_COMMAND_ARGUMENTS:\n测试 query\nMEMMY_RESUME_COMMAND_END"
      }];
      await hooks["chat.message"](
        { sessionID: "session-resume", messageID: "command-message", agent: "build" },
        { message: { id: "command-message" }, parts: commandParts }
      );
      expect(commandParts[0]?.text).toContain('Memmy resume candidates for "测试 query"');
      expect(commandParts[0]?.text).toContain("1. episode-1");
      expect(requests.find((request) => request.path === "/api/v1/memory/search")?.body.query).toBe("测试 query");
      expect(requests.find((request) => request.path === "/api/v1/memory/search")?.origin).toBe(
        "http://127.0.0.1:18960"
      );

      const selectionParts: PluginPart[] = [{
        id: "selection-part",
        messageID: "selection-message",
        sessionID: "session-resume",
        type: "text",
        text: "1"
      }];
      await hooks["chat.message"](
        { sessionID: "session-resume", messageID: "selection-message", agent: "build" },
        { message: { id: "selection-message" }, parts: selectionParts }
      );
      expect(selectionParts[0]?.text).toContain('<memmy_memory_context source="resume">');
      expect(selectionParts[0]?.text).toContain("Episode id: episode-1");
      expect(selectionParts[0]?.text).toContain("Full episode context");
      expect(selectionParts[0]?.text).toContain("Additional context");
      await hooks.dispose();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

interface PluginPart {
  id: string;
  messageID: string;
  sessionID: string;
  type: string;
  text: string;
  synthetic?: boolean;
}

interface OpencodePluginHooks {
  tool: {
    memmy_memory_search: {
      execute(args: { query: string; layers?: string[] }, context: { sessionID: string }): Promise<string>;
    };
  };
  "chat.message": (
    input: { sessionID: string; messageID: string; agent: string },
    output: { message: { id: string }; parts: PluginPart[] }
  ) => Promise<void>;
  "tool.execute.before": (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: unknown }
  ) => Promise<void>;
  "tool.execute.after": (
    input: { tool: string; sessionID: string; callID: string; args: unknown },
    output: { title: string; output: string; metadata: unknown }
  ) => Promise<void>;
  "experimental.text.complete": (
    input: { sessionID: string; messageID: string; partID: string },
    output: { text: string }
  ) => Promise<void>;
  event(input: { event: { type: string; properties: Record<string, unknown> } }): Promise<void>;
  dispose(): Promise<void>;
}

async function loadPluginHooks(rootDirectory: string, directory = rootDirectory): Promise<OpencodePluginHooks> {
  const pluginDirectory = join(rootDirectory, "plugins");
  const pluginSource = readFileSync(join(pluginDirectory, "memmy-memory.js"), "utf8");
  const runtimePath = join(pluginDirectory, `memmy-memory-runtime-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(runtimePath, pluginSource, "utf8");
  const module = await import(pathToFileURL(runtimePath).href) as {
    default: { server(input: {
      client: { app: { log(input: unknown): Promise<void> } };
      directory: string;
      worktree: string;
    }): Promise<OpencodePluginHooks> };
  };
  return module.default.server({
    client: { app: { async log() { return undefined; } } },
    directory,
    worktree: rootDirectory
  });
}

/** Writes the opencode.db rows one finished turn is read back from. */
function writeOpencodeTurnFixture(dataHome: string, input: {
  sessionId: string;
  userMessageId: string;
  query: string;
  answer: string;
  directory: string;
}): void {
  const databaseDirectory = join(dataHome, "opencode");
  mkdirSync(databaseDirectory, { recursive: true });
  const db = new DatabaseSync(join(databaseDirectory, "opencode.db"));
  try {
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_created INTEGER)");
    db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
    db.exec("CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
    db.prepare("INSERT INTO session (id, parent_id, directory, time_created) VALUES (?, NULL, ?, 1)")
      .run(input.sessionId, input.directory);
    const insertMessage = db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)");
    const insertPart = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)");
    insertMessage.run(input.userMessageId, input.sessionId, 10,
      JSON.stringify({ role: "user", agent: "build", time: { created: 1789540000000 } }));
    insertPart.run("part-user", input.userMessageId, input.sessionId, 11,
      JSON.stringify({ type: "text", text: `<memmy_memory_context source="turn_start">recalled</memmy_memory_context>\n<current_user_request>\n${input.query}\n</current_user_request>` }));
    insertMessage.run("message-assistant-tool", input.sessionId, 12,
      JSON.stringify({ role: "assistant", agent: "build", parentID: input.userMessageId, time: { created: 1789540001000, completed: 1789540002000 } }));
    insertPart.run("part-tool", "message-assistant-tool", input.sessionId, 13,
      JSON.stringify({ type: "tool", callID: "toolu_read_1", tool: "read", state: { status: "completed", input: { filePath: "README.md" }, output: "README contents" } }));
    insertMessage.run("message-assistant-1", input.sessionId, 14,
      JSON.stringify({ role: "assistant", agent: "build", parentID: input.userMessageId, finish: "stop", time: { created: 1789540003000, completed: 1789540004000 } }));
    insertPart.run("part-assistant", "message-assistant-1", input.sessionId, 15,
      JSON.stringify({ type: "text", text: input.answer }));
  } finally {
    db.close();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("opencode project skill bootstrap", () => {
  it("writes the project block next to the memory block and keeps user content", async () => {
    const { rootDirectory, manifest } = createFixture();
    const target = createOpencodeSkillTarget({ rootDirectory });
    writeFileSync(join(rootDirectory, "AGENTS.md"), "自己写的一段说明\n", "utf8");

    await target.install(manifest);
    await target.writeProjectSkillBootstrap!();

    const content = readTargetFile(rootDirectory);
    expect(content).toContain("自己写的一段说明");
    expect(content).toContain("<!-- memmy:start v=1 -->");
    expect(content).toContain("<!-- memmy-project:start v=1 -->");
    expect(content.indexOf("<!-- memmy:start v=1 -->")).toBeLessThan(content.indexOf("<!-- memmy-project:start v=1 -->"));
    await expect(target.isProjectSkillBootstrapCurrent!()).resolves.toBe(true);
  });

  it("replaces the project block instead of adding a second one", async () => {
    const { rootDirectory } = createFixture();
    const target = createOpencodeSkillTarget({ rootDirectory });
    const filePath = join(rootDirectory, "AGENTS.md");
    writeFileSync(
      filePath,
      ["说明", "<!-- memmy-project:start v=1 -->", "旧内容", "<!-- memmy-project:end v=1 -->", "结尾", ""].join("\n"),
      "utf8"
    );

    await expect(target.isProjectSkillBootstrapCurrent!()).resolves.toBe(false);
    await target.writeProjectSkillBootstrap!();
    await target.writeProjectSkillBootstrap!();

    const content = readTargetFile(rootDirectory);
    expect(content.match(/memmy-project:start/gu)).toHaveLength(1);
    expect(content).not.toContain("旧内容");
    expect(content).toContain("说明");
    expect(content).toContain("结尾");
    await expect(target.isProjectSkillBootstrapCurrent!()).resolves.toBe(true);
  });

  it("removes only the project block and creates the file when it is missing", async () => {
    const { rootDirectory } = createFixture();
    const target = createOpencodeSkillTarget({ rootDirectory });
    rmSync(join(rootDirectory, "AGENTS.md"), { force: true });

    await target.writeProjectSkillBootstrap!();
    expect(readTargetFile(rootDirectory)).toContain("<!-- memmy-project:start v=1 -->");

    writeFileSync(
      join(rootDirectory, "AGENTS.md"),
      ["说明", "<!-- memmy:start v=1 -->", "# Memmy Memory", "<!-- memmy:end v=1 -->", "", "<!-- memmy-project:start v=1 -->", "块", "<!-- memmy-project:end v=1 -->", "结尾", ""].join("\n"),
      "utf8"
    );
    await target.removeProjectSkillBootstrap!();

    const content = readTargetFile(rootDirectory);
    expect(content).not.toContain("memmy-project:");
    expect(content).toContain("# Memmy Memory");
    expect(content).toContain("说明");
    expect(content).toContain("结尾");
  });
});

function createFixture(): { rootDirectory: string; manifest: SkillManifest } {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-opencode-skill-"));
  return {
    rootDirectory: tempDir,
    manifest: createManifest("opencode")
  };
}

function createManifest(targetId: string): SkillManifest {
  return {
    targetId,
    content: ["# Memmy", "Call memmy-memory search when context is needed."].join("\n"),
    marker: "<!-- memmy:start v=1 -->"
  };
}

function readTargetFile(rootDirectory: string): string {
  return readFileSync(join(rootDirectory, "AGENTS.md"), "utf8");
}


describe("legacy instruction cleanup through direct target entrypoints", () => {
  it.each(["skill", "plugin"] as const)("removes every recognized block through %s removal", async (kind) => {
    const { rootDirectory } = createFixture();
    const target = createOpencodeSkillTarget({ rootDirectory, memmyConfigPath: join(rootDirectory, "memmy.json") });
    const files = ["AGENTS.md"];
    for (const fileName of files) {
      const filePath = join(rootDirectory, fileName);
      mkdirSync(join(filePath, ".."), { recursive: true });
      const old = "<!-- memmy-memory cli : start -->\nold CLI\n<!-- memmy-memory cli : end -->\n";
      const current = "<!-- memmy:start v=1 -->\ncurrent instructions\n<!-- memmy:end v=1 -->\n";
      writeFileSync(filePath, `User before.\n${old}${old.replaceAll("\n", "\r\n")}${current}${current.replaceAll("\n", "\r\n")}User after.\n`);
    }
    const remove = () => kind === "plugin" ? target.uninstallPlugin!(target.targetId) : target.uninstall(target.targetId);
    await remove();
    await remove();
    for (const fileName of files) {
      expect(readFileSync(join(rootDirectory, fileName), "utf8")).toBe("User before.\nUser after.\n");
    }
    expect(await target.isInstalled(target.targetId)).toBe(false);
    expect(await target.isLegacySkillInstalled?.()).toBe(false);
  });
});
