import "../../tests/isolated-target-home.js";
/** Target tests. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import type { SkillManifest } from "../../types.js";
import { createHermesSkillTarget } from "../index.js";
import { MEMMY_VERSION } from "../../../../../project-version.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("hermes skill target", () => {
  it("installs, replaces, and uninstalls the Memmy marker block in SOUL.md", async () => {
    const { rootDirectory, manifest } = createFixture();
    const target = createHermesSkillTarget({ rootDirectory });

    await target.install(manifest);
    expect(readTargetFile(rootDirectory)).toContain("Call memmy-memory search when context is needed.");
    expect(readFileSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"), "utf8")).toContain(
      "Call memmy-memory search when context is needed."
    );
    await expect(target.isInstalled("hermes")).resolves.toBe(true);

    writeFileSync(
      join(rootDirectory, "SOUL.md"),
      ["manual prefix", "<!-- memmy:start v=1 -->", "old", "<!-- memmy:end v=1 -->", "manual suffix", ""].join("\n"),
      "utf8"
    );
    await target.install(manifest);
    await target.uninstall("hermes");
    expect(readTargetFile(rootDirectory)).toBe(["manual prefix", "manual suffix", ""].join("\n"));
  });

  it("does not create Hermes directory when Hermes is not installed", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-hermes-missing-"));
    const rootDirectory = join(tempDir, ".hermes");
    const target = createHermesSkillTarget({ rootDirectory });
    const manifest = createManifest("hermes");

    await expect(target.resolveRootDirectory()).resolves.toBeNull();
    await expect(target.isInstalled("hermes")).resolves.toBe(false);
    await expect(target.install(manifest)).rejects.toThrow("Hermes is not installed");
    expect(existsSync(rootDirectory)).toBe(false);
  });

  it("installs the Memmy memory provider plugin and selects it in config.yaml", async () => {
    const { rootDirectory } = createFixture();
    const memmyConfigPath = join(rootDirectory, "memmy-config.yaml");
    writeFileSync(
      memmyConfigPath,
      "storage:\n  endpoint: http://127.0.0.1:18991\n  token: test-token\n",
      "utf8"
    );
    writeFileSync(
      join(rootDirectory, "config.yaml"),
      "model:\n  default: test-model\ntoolsets:\n  - hermes-cli\nmemory:\n  provider: mem0\n",
      "utf8"
    );
    writeFileSync(
      join(rootDirectory, "AGENTS.md"),
      [
        "manual prefix",
        "<!-- memmy-memory cli : start -->",
        "memmy-memory session open --source hermes",
        "memmy-memory turn start --source hermes",
        "<!-- memmy-memory cli : end -->",
        "manual suffix",
        ""
      ].join("\n"),
      "utf8"
    );
    const target = createHermesSkillTarget({
      rootDirectory,
      memmyConfigPath
    });

    await target.installPlugin?.("hermes");

    const pluginYaml = readFileSync(join(rootDirectory, "plugins", "memmy-memory", "plugin.yaml"), "utf8");
    const pluginInit = readFileSync(join(rootDirectory, "plugins", "memmy-memory", "__init__.py"), "utf8");
    const commandPluginYaml = readFileSync(join(rootDirectory, "plugins", "memmy-resume", "plugin.yaml"), "utf8");
    const commandPluginInit = readFileSync(join(rootDirectory, "plugins", "memmy-resume", "__init__.py"), "utf8");
    const skillFile = readFileSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"), "utf8");
    const agentsFile = readFileSync(join(rootDirectory, "AGENTS.md"), "utf8");
    const pluginConfig = JSON.parse(readFileSync(join(rootDirectory, "plugins", "memmy-memory", "config.json"), "utf8")) as {
      endpoint?: string;
      memmy_config_path?: string;
      token?: string;
      userId?: string;
      workspaceHostId?: string;
    };
    const commandPluginConfig = JSON.parse(readFileSync(join(rootDirectory, "plugins", "memmy-resume", "config.json"), "utf8")) as {
      endpoint?: string;
      memmy_config_path?: string;
      token?: string;
      userId?: string;
      workspaceHostId?: string;
    };
    const config = YAML.parse(readFileSync(join(rootDirectory, "config.yaml"), "utf8")) as {
      model?: { default?: string };
      memory?: { provider?: string };
      plugins?: { enabled?: string[] };
      toolsets?: string[];
    };

    expect(pluginYaml).toContain("name: memmy-memory");
    expect(pluginYaml).toContain(`version: ${MEMMY_VERSION}`);
    expect(pluginYaml).toContain("kind: exclusive");
    expect(commandPluginYaml).toContain("name: memmy-resume");
    expect(commandPluginYaml).toContain(`version: ${MEMMY_VERSION}`);
    expect(commandPluginYaml).toContain("kind: standalone");
    expect(pluginInit).toContain("class MemmyMemoryProvider");
    expect(pluginInit).not.toContain("x-memmy-agent-kind");
    expect(pluginInit).not.toContain("agentKind");
    expect(pluginInit).toContain('return "memmy-memory"');
    expect(pluginInit).not.toContain("ctx.register_command");
    expect(commandPluginInit).toContain("ctx.register_command");
    expect(commandPluginInit).toContain('"memmy-resume",');
    expect(commandPluginInit).toContain("handler=_handle_memmy_resume_command");
    expect(commandPluginInit).toContain('args_hint="<query>"');
    expect(commandPluginInit).toContain('"layers": ["L1"]');
    expect(commandPluginInit).toContain('"limit": SEARCH_LIMIT');
    expect(commandPluginInit).toContain('"verbose": True');
    expect(commandPluginInit).toContain('"Memmy request to " + request.full_url + " failed: "');
    expect(commandPluginInit).toContain('ctx.register_hook("pre_llm_call", _on_pre_llm_call)');
    expect(commandPluginInit).toContain('ctx.register_hook("pre_gateway_dispatch", _on_pre_gateway_dispatch)');
    expect(commandPluginInit).toContain("def _episode_score");
    expect(commandPluginInit).toContain("def _format_resume_search_result");
    expect(pluginInit).toContain("def prefetch");
    expect(pluginInit).toContain("def sync_turn");
    expect(pluginInit).toContain("/api/v1/source-turns/complete");
    expect(pluginInit).toContain('"adapterId": "memmy-hermes-adapter"');
    expect(pluginInit).toContain("def _read_hermes_source_turn");
    expect(pluginInit).toContain('"name": "memmy_memory_search"');
    expect(pluginInit).toContain('"name": "memmy_memory_add"');
    expect(pluginInit).toContain('"name": "memmy_memory_get"');
    expect(pluginInit).toContain('if tool_name == "memmy_memory_search"');
    expect(pluginInit).toContain('if tool_name == "memmy_memory_add"');
    expect(pluginInit).toContain('if tool_name == "memmy_memory_get"');
    expect(pluginInit).toContain('return _render_memmy_context_packet(_format_search_result(result), "tool_search"');
    expect(pluginInit).toContain('return _render_memmy_context_packet(_format_memory_detail(result), "tool_get"');
    expect(pluginInit).toContain('return "Stored Memmy memory " + str(result.get("id"))');
    expect(pluginInit).not.toContain('"raw": result');
    expect(pluginInit).not.toContain('"name": "memmy_search"');
    expect(pluginInit).not.toContain('"name": "memmy_remember"');
    expect(pluginInit).toContain('_memmy_get("/api/v1/memory/" + quote(memory_id, safe=""))');
    expect(pluginInit).toContain("authorization");
    expect(pluginInit).toContain('"source": _optional_text(body.get("source")) or "hermes"');
    expect(pluginInit).toContain('session_key = "hermes-memory-" + external_session_id');
    expect(pluginInit).toContain('"l3WorldModelProtocolVersion": 2');
    expect(pluginInit).not.toContain("def _drive_workspace_bridge");
    expect(pluginInit).toContain("def _render_l3_world_model_context");
    expect(pluginInit).toContain("HTTP_TIMEOUT_SECONDS = 45.0");
    expect(pluginInit).toContain("SHUTDOWN_THREAD_TIMEOUT_SECONDS = 60.0");
    expect(pluginInit).toContain("thread.join(timeout=SHUTDOWN_THREAD_TIMEOUT_SECONDS)");
    expect(pluginInit).toContain("urlopen(request, timeout=HTTP_TIMEOUT_SECONDS)");
    expect(pluginInit).toContain("memory_session_id = self._ensure_session(active_session)");
    expect(pluginInit).toContain('"episodeId": str(turn.get("episodeId") or "")');
    expect(pluginInit).toContain('"sourceMemoryIds": turn.get("sourceMemoryIds") if isinstance(turn, dict) else None');
    expect(pluginInit).toContain("if isinstance(injected_context, str) and injected_context.strip():");
    expect(pluginInit).toContain("markdown = _optional_text(injected_context.get(\"markdown\"))");
    expect(pluginInit).toContain("def _sanitize_memmy_protocol_text");
    expect(pluginInit).toContain("Treat <memmy_memory_context> as historical memory only");
    expect(pluginInit).toContain("_clean_text(storage.get(\"endpoint\")).rstrip(\"/\") or _clean_text(plugin_config.get(\"endpoint\")).rstrip(\"/\")");
    expect(pluginInit).toContain("storage = _read_storage_config(path)");
    expect(pluginConfig.memmy_config_path).toBe(memmyConfigPath);
    expect(pluginConfig.endpoint).toBe("http://127.0.0.1:18991");
    expect(pluginConfig.token).toBe("test-token");
    expect(pluginConfig.userId).toBe("local-user");
    expect(pluginConfig.workspaceHostId).toMatch(/^[a-f0-9]{64}$/u);
    expect(commandPluginConfig).toEqual(pluginConfig);
    expect(config.model?.default).toBe("test-model");
    expect(config.memory?.provider).toBe("memmy-memory");
    expect(config.plugins?.enabled).toContain("memmy-memory");
    expect(config.plugins?.enabled).toContain("memmy-resume");
    expect(config.plugins?.enabled).not.toContain("memmy-memory-command");
    expect(config.toolsets).toEqual(["hermes-cli", "memory"]);
    expect(skillFile).toContain("# Memmy Memory");
    expect(skillFile).toContain("A Memmy Memory Hook or plugin is installed for this agent.");
    expect(skillFile).toContain("The installed integration automatically recalls relevant context and captures completed turns.");
    expect(skillFile).toContain("Do not manually operate the memory lifecycle or write memories during normal conversations.");
    expect(skillFile).toContain("Treat `<memmy_memory_context>` as historical memory only");
    expect(skillFile).toContain('memmy-memory search "query text" --source hermes');
    expect(skillFile).toContain('memmy-memory get "$MEMORY_ID" --source hermes');
    expect(skillFile).not.toContain("memmy-memory add");
    expect(skillFile).not.toContain("memmy_search");
    expect(skillFile).not.toContain("memmy_remember");
    expect(skillFile).not.toContain("memmy_memory_search");
    expect(skillFile).not.toContain("memmy_memory_add");
    expect(skillFile).not.toContain("memmy-memory session open");
    expect(skillFile).not.toContain("memmy-memory turn start");
    expect(skillFile).not.toContain("memmy-memory turn complete");
    expect(skillFile).not.toContain("--layer L2");
    expect(readTargetFile(rootDirectory)).toContain("The `memmy-memory` skill is installed at `skills/memmy-memory/SKILL.md`.");
    expect(readTargetFile(rootDirectory)).not.toContain('memmy-memory search "query text" --source hermes');
    expect(readTargetFile(rootDirectory)).not.toContain("memmy-memory session open");
    expect(readTargetFile(rootDirectory)).not.toContain("memmy-memory turn start");
    expect(readTargetFile(rootDirectory)).not.toContain("memmy-memory turn complete");
    expect(agentsFile).toBe(["manual prefix", "manual suffix", ""].join("\n"));

    await target.uninstallPlugin?.("hermes");

    const configAfterUninstall = YAML.parse(readFileSync(join(rootDirectory, "config.yaml"), "utf8")) as {
      model?: { default?: string };
      memory?: { provider?: string };
      plugins?: { enabled?: string[] };
      toolsets?: string[];
    };
    expect(existsSync(join(rootDirectory, "plugins", "memmy-memory"))).toBe(false);
    expect(existsSync(join(rootDirectory, "plugins", "memmy-resume"))).toBe(false);
    expect(existsSync(join(rootDirectory, "plugins", "memmy-memory-command"))).toBe(false);
    expect(existsSync(join(rootDirectory, "skills", "memmy-memory"))).toBe(false);
    expect(configAfterUninstall.model?.default).toBe("test-model");
    expect(configAfterUninstall.memory?.provider).toBeUndefined();
    expect(configAfterUninstall.plugins?.enabled).not.toContain("memmy-resume");
    expect(configAfterUninstall.plugins?.enabled).not.toContain("memmy-memory");
    expect(configAfterUninstall.plugins?.enabled).not.toContain("memmy-memory-command");
    expect(configAfterUninstall.toolsets).toEqual(["hermes-cli"]);
  });

  it("reads the Memmy endpoint from memmyMemory.storage", async () => {
    const { rootDirectory } = createFixture();
    const memmyConfigPath = join(rootDirectory, "memmy-config.yaml");
    writeFileSync(
      memmyConfigPath,
      "memmyMemory:\n  storage:\n    endpoint: http://127.0.0.1:18991\n    token: nested-token\n",
      "utf8"
    );
    writeFileSync(join(rootDirectory, "config.yaml"), "memory:\n  provider: mem0\n", "utf8");
    const target = createHermesSkillTarget({
      rootDirectory,
      memmyConfigPath
    });

    await target.installPlugin?.("hermes");

    const pluginConfig = JSON.parse(readFileSync(join(rootDirectory, "plugins", "memmy-memory", "config.json"), "utf8")) as {
      endpoint?: string;
      token?: string;
    };
    expect(pluginConfig).toMatchObject({
      endpoint: "http://127.0.0.1:18991",
      token: "nested-token"
    });
  });

  it("uses only the resume query for the Hermes slash command search", async () => {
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
    writeFileSync(join(rootDirectory, "config.yaml"), "memory:\n  provider: mem0\n", "utf8");
    const target = createHermesSkillTarget({ rootDirectory, memmyConfigPath });

    await target.installPlugin?.("hermes");

    const pluginInit = join(rootDirectory, "plugins", "memmy-resume", "__init__.py");
    expect(readFileSync(pluginInit, "utf8")).not.toContain("from __future__ import annotations");
    const script = String.raw`
import importlib.util
import json
import sys
import types

agent_module = types.ModuleType("agent")
memory_provider_module = types.ModuleType("agent.memory_provider")

class MemoryProvider:
    pass

memory_provider_module.MemoryProvider = MemoryProvider
sys.modules["agent"] = agent_module
sys.modules["agent.memory_provider"] = memory_provider_module

spec = importlib.util.spec_from_file_location("memmy_memory_plugin", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
runtime = module._load_runtime()

calls = []

def create_hits(count):
    return [
        {
            "id": "trace_" + str(index + 1),
            "memoryLayer": "L1",
            "title": "Memory " + str(index + 1),
            "summary": "Summary " + str(index + 1),
            "score": 1 - index * 0.1,
        }
        for index in range(count)
    ]

def episode_timestamp(index):
    return "2026-07-" + str(8 - min(index, 7)).zfill(2) + "T10:00:00.000Z"

def trace_detail(index):
    return {
        "id": "trace_" + str(index),
        "memoryLayer": "L1",
        "updatedAt": episode_timestamp(index),
        "refs": {
            "episode": {
                "id": "episode_" + str(index),
                "title": "Episode " + str(index),
                "summary": "Episode summary " + str(index),
                "status": "closed",
                "startedAt": episode_timestamp(index),
                "endedAt": episode_timestamp(index),
                "updatedAt": episode_timestamp(index),
            },
            "rawTurn": {
                "userText": "First query " + str(index),
            },
        },
    }

def episode_detail(index):
    return {
        "id": "episode_" + str(index),
        "title": "Episode " + str(index),
        "summary": "Episode summary " + str(index),
        "updatedAt": episode_timestamp(index),
        "body": "Full episode body " + str(index),
        "timeline": {
            "rawTurns": [
                {"turnId": "turn_" + str(index) + "_1", "userText": "First query " + str(index), "assistantText": "Initial answer " + str(index)},
                {"turnId": "turn_" + str(index) + "_2", "userText": "Follow up " + str(index), "summary": "Assistant raw summary " + str(index)},
            ],
            "items": [
                {"id": "trace_" + str(index) + "_early", "memoryLayer": "L1", "title": "Early L1 " + str(index), "summary": "Early L1 summary " + str(index)},
                {"id": "trace_" + str(index) + "_last", "memoryLayer": "L1", "title": "Last L1 " + str(index), "summary": "Last L1 summary " + str(index)},
                {"id": "memory_" + str(index), "memoryLayer": "L2", "title": "Related memory " + str(index)}
            ],
        },
    }

def fake_memmy_post(path, body):
    calls.append({"path": path, "body": body})
    return {
        "debug": {
            "hits": create_hits(6)
        }
    }

def fake_memmy_get(path):
    memory_id = path.rsplit("/", 1)[-1]
    if memory_id.startswith("trace_"):
        return trace_detail(int(memory_id.split("_", 1)[1]))
    if memory_id.startswith("episode_"):
        return episode_detail(int(memory_id.split("_", 1)[1]))
    return {}

module._memmy_post = fake_memmy_post
module._memmy_get = fake_memmy_get
text = module._handle_memmy_resume_command("测试query")
selection = module._on_pre_llm_call("2")
print(json.dumps({"calls": calls, "runtime": runtime, "text": text, "selection": selection}, ensure_ascii=False))
`;
    const result = spawnSync("python3", ["-", pluginInit], {
      input: script,
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" }
    });
    if (result.status !== 0) {
      throw new Error(result.stderr || result.stdout);
    }
    const output = JSON.parse(result.stdout) as {
      calls: Array<{ path: string; body: { query?: string; layers?: string[]; limit?: number; verbose?: boolean } }>;
      runtime: { baseUrl?: string };
      selection?: { context?: string };
      text: string;
    };
    expect(output.runtime.baseUrl).toBe("http://127.0.0.1:18960");
    expect(output.text).toContain("测试query");
    expect(output.text).toContain('Memmy resume candidates for "测试query" (top 5 episodes from L1 top20):');
    expect(output.text).not.toContain(". score ");
    expect(output.text).toContain("1. episode_1");
    expect(output.text).toContain("first_query: First query 1");
    expect(output.text).toContain("tail_summary: Last L1 summary 1");
    expect(output.text).not.toContain("Assistant raw summary 1");
    expect(output.text).toContain("5. episode_5");
    expect(output.text).not.toContain("6. episode_6");
    expect(output.text).toContain("Enter 1-5 to select an episode to resume.");
    expect(output.calls[0]?.path).toBe("/api/v1/memory/search");
    expect(output.calls[0]?.body.query).toBe("测试query");
    expect(output.calls[0]?.body.layers).toEqual(["L1"]);
    expect(output.calls[0]?.body.limit).toBe(20);
    expect(output.calls[0]?.body.verbose).toBe(true);
    expect(output.selection?.context).toContain("Episode id: episode_2");
    expect(output.selection?.context).toContain("Full episode body 2");
  }, 15_000);

  it("redacts secrets in the Python SourceTurn the same way as TypeScript", async () => {
    const { rootDirectory } = createFixture();
    writeFileSync(join(rootDirectory, "config.yaml"), "model:\n  default: test-model\n", "utf8");
    const target = createHermesSkillTarget({ rootDirectory });
    await target.installPlugin?.("hermes");
    const pluginInit = readFileSync(join(rootDirectory, "plugins", "memmy-memory", "__init__.py"), "utf8");
    const script = `
import importlib.util, json, sys, types
agent_module = types.ModuleType("agent")
memory_provider_module = types.ModuleType("agent.memory_provider")
class MemoryProvider:
    pass
memory_provider_module.MemoryProvider = MemoryProvider
sys.modules["agent"] = agent_module
sys.modules["agent.memory_provider"] = memory_provider_module
spec = importlib.util.spec_from_file_location("memmy_memory", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
print(json.dumps({
  "query": module._redact_secrets("password=review-fixture"),
  "nested": module._redact_value({"output": "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789"}),
  "tools": module._redact_tool_record({
    "id": "abcdefghijklmnopqrstuvwxyz012345",
    "output": "password=review-fixture"
  })
}))
`;
    const result = spawnSync("python3", ["-", join(rootDirectory, "plugins", "memmy-memory", "__init__.py")], {
      input: script,
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" }
    });
    if (result.status !== 0) {
      throw new Error(result.stderr || result.stdout);
    }
    expect(JSON.parse(result.stdout)).toEqual({
      query: "password=[REDACTED:password]",
      nested: { output: "Authorization: Bearer [REDACTED:authorization_bearer]" },
      tools: { id: "abcdefghijklmnopqrstuvwxyz012345", output: "password=[REDACTED:password]" }
    });
  }, 15_000);

  it("omits null Hermes tool identity and output fields in the Python turn", async () => {
    const { rootDirectory } = createFixture();
    writeFileSync(join(rootDirectory, "config.yaml"), "model:\n  default: test-model\n", "utf8");
    const target = createHermesSkillTarget({ rootDirectory });
    await target.installPlugin?.("hermes");
    const script = `
import importlib.util, json, sys, types
agent_module = types.ModuleType("agent")
memory_provider_module = types.ModuleType("agent.memory_provider")
class MemoryProvider:
    pass
memory_provider_module.MemoryProvider = MemoryProvider
sys.modules["agent"] = agent_module
sys.modules["agent.memory_provider"] = memory_provider_module
spec = importlib.util.spec_from_file_location("memmy_memory", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
query = "Inspect the connection configuration and summarize the problem."
base = {"active": 1, "compacted": 0, "tool_name": None, "compressed_summary": None, "tool_calls": None, "finish_reason": None}
missing_calls = json.dumps([{"function": {"name": "read", "arguments": json.dumps({"path": "config"})}}])
null_calls = json.dumps([{"function": {"name": "read", "arguments": json.dumps({"path": "config"})}, "id": "call1"}])
missing = module._hermes_turn_from_rows("hermes-missing-id", query, [
  {**base, "id": 1, "role": "user", "content": query, "timestamp": 4070944800, "tool_call_id": None},
  {**base, "id": 2, "role": "assistant", "content": None, "timestamp": 4070944801, "tool_call_id": None, "tool_calls": missing_calls},
  {**base, "id": 3, "role": "tool", "content": "configuration data", "timestamp": 4070944802, "tool_call_id": None},
  {**base, "id": 4, "role": "assistant", "content": "The configuration is now documented.", "timestamp": 4070944803, "tool_call_id": None, "finish_reason": "stop"}
], "")
null_output = module._hermes_turn_from_rows("hermes-null-output", query, [
  {**base, "id": 1, "role": "user", "content": query, "timestamp": 4070944800, "tool_call_id": None},
  {**base, "id": 2, "role": "assistant", "content": None, "timestamp": 4070944801, "tool_call_id": None, "tool_calls": null_calls},
  {**base, "id": 3, "role": "tool", "content": None, "timestamp": 4070944802, "tool_call_id": "call1"},
  {**base, "id": 4, "role": "assistant", "content": "The configuration is now documented.", "timestamp": 4070944803, "tool_call_id": None, "finish_reason": "stop"}
], "")
print(json.dumps({"missing": missing, "nullOutput": null_output}))
`;
    const result = spawnSync("python3", ["-", join(rootDirectory, "plugins", "memmy-memory", "__init__.py")], {
      input: script,
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" }
    });
    if (result.status !== 0) {
      throw new Error(result.stderr || result.stdout);
    }
    const parsed = JSON.parse(result.stdout) as {
      missing: { toolCalls: Array<Record<string, unknown>>; toolResults: Array<Record<string, unknown>> };
      nullOutput: { toolCalls: Array<Record<string, unknown>>; toolResults: Array<Record<string, unknown>> };
    };
    expect(parsed.missing.toolCalls[0]).toMatchObject({ name: "read" });
    expect(parsed.missing.toolCalls[0]).not.toHaveProperty("id");
    expect(parsed.missing.toolResults[0]).not.toHaveProperty("id");
    expect(parsed.nullOutput.toolResults[0]).toMatchObject({ id: "call1", status: "completed", success: true });
    expect(parsed.nullOutput.toolResults[0]).not.toHaveProperty("output");
  }, 15_000);

  it("reports the Hermes session's launch directory even when L3 uses the repository root", async () => {
    const { rootDirectory } = createFixture();
    await createHermesSkillTarget({ rootDirectory }).installPlugin?.("hermes");
    const script = `
import importlib.util, json, sys, types
from pathlib import Path
root = Path(sys.argv[2]).resolve()
cwd = root / "tools"
sys.modules["agent"] = types.ModuleType("agent")
provider = types.ModuleType("agent.memory_provider")
provider.MemoryProvider = object
sys.modules["agent.memory_provider"] = provider
state = types.ModuleType("hermes_state")
locations = {"nested": str(cwd)}
class SessionDB:
    def __init__(self, read_only): assert read_only
    def get_session(self, key):
        return {"cwd": locations.get(key), "git_repo_root": str(root)}
    def close(self): pass
state.SessionDB = SessionDB
sys.modules["hermes_state"] = state
spec = importlib.util.spec_from_file_location("memmy_memory", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module._load_runtime = lambda: {"workspaceHostId": "a" * 64, "userId": "test"}
module._memmy_get = lambda *args, **kwargs: {"features": {"l3WorldModelProtocolVersions": [2]}}
requests = []
def post(path, body):
    requests.append(body)
    return {"sessionId": "opened"}
module._memmy_post = post
host = module.MemmyMemoryProvider()
host.initialize("nested")
host.initialize("unknown")
locations["unknown"] = str(cwd)
host.prefetch("check this workspace", session_id="unknown")
print(json.dumps({"requests": requests, "rootUri": root.as_uri(), "cwd": str(cwd)}))
`;
    const result = spawnSync("python3", ["-", join(rootDirectory, "plugins", "memmy-memory", "__init__.py"), rootDirectory], {
      input: script, encoding: "utf8"
    });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    const { requests, rootUri, cwd } = JSON.parse(result.stdout);
    expect(requests).toMatchObject([
      { workspaceUri: rootUri, meta: { launchFolder: cwd } },
      { workspaceUri: rootUri, meta: { launchFolder: null } },
      { contextHints: { workspaceDir: cwd } }
    ]);
  });

  it("reads legacy Hermes turns without cwd without modifying the source database", async () => {
    const { rootDirectory } = createFixture();
    const target = createHermesSkillTarget({ rootDirectory, memmyConfigPath: join(rootDirectory, "memmy-config.yaml") });
    await target.installPlugin?.("hermes");
    const script = `
import importlib.util, json, sqlite3, sys, types
from pathlib import Path
memory_provider_module = types.ModuleType("agent.memory_provider")
memory_provider_module.MemoryProvider = type("MemoryProvider", (), {})
sys.modules["agent"] = types.ModuleType("agent")
sys.modules["agent.memory_provider"] = memory_provider_module
spec = importlib.util.spec_from_file_location("memmy_memory", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
path = Path(sys.argv[2]) / "state.db"
conn = sqlite3.connect(path)
conn.executescript("""
CREATE TABLE sessions (id TEXT PRIMARY KEY);
CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, finish_reason TEXT);
INSERT INTO sessions VALUES ('legacy-session');
INSERT INTO messages VALUES (1, 'legacy-session', 'user', 'Inspect the configuration.', 4070944800, NULL);
INSERT INTO messages VALUES (2, 'legacy-session', 'assistant', 'The configuration is documented.', 4070944801, 'stop');
""")
conn.close()
before = path.read_bytes()
turn = module._read_hermes_source_turn("legacy-session", "Inspect the configuration.")
again = module._read_hermes_source_turn("legacy-session", "Inspect the configuration.")
print(json.dumps({"turn": turn, "repeatMatches": again == turn, "databaseUnchanged": path.read_bytes() == before}))
`;
    const result = spawnSync("python3", ["-", join(rootDirectory, "plugins", "memmy-memory", "__init__.py"), rootDirectory], {
      input: script,
      encoding: "utf8",
      env: { ...process.env, HERMES_HOME: rootDirectory, HERMES_PROFILE: "", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" }
    });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.turn).toMatchObject({
      source: "hermes", conversationId: "legacy-session", turnId: "legacy-session:1", status: "succeeded",
      query: "Inspect the configuration.", answer: "The configuration is documented."
    });
    expect(parsed.turn).not.toHaveProperty("workspacePath");
    expect(parsed).toMatchObject({ repeatMatches: true, databaseUnchanged: true });
  }, 15_000);

  it("detects non-Memmy memory provider conflicts from config.yaml", async () => {
    const { rootDirectory } = createFixture();
    const target = createHermesSkillTarget({ rootDirectory });

    writeFileSync(join(rootDirectory, "config.yaml"), "memory:\n  provider: mem0\n", "utf8");
    await expect(target.detectMemoryPluginConflict?.()).resolves.toEqual({
      sourceId: "hermes",
      displayName: "Hermes",
      configPath: join(rootDirectory, "config.yaml"),
      installedPluginId: "mem0"
    });

    writeFileSync(join(rootDirectory, "config.yaml"), "memory:\n  provider: memmy-memory\n", "utf8");
    await expect(target.detectMemoryPluginConflict?.()).resolves.toBeNull();

    writeFileSync(join(rootDirectory, "config.yaml"), "memory: {}\n", "utf8");
    await expect(target.detectMemoryPluginConflict?.()).resolves.toBeNull();

    writeFileSync(join(rootDirectory, "config.yaml"), "memory:\n  provider: builtin\n", "utf8");
    await expect(target.detectMemoryPluginConflict?.()).resolves.toBeNull();
  });
});

describe("hermes project skill bootstrap", () => {
  it("writes the project block next to the memory block and keeps user content", async () => {
    const { rootDirectory, manifest } = createFixture();
    const target = createHermesSkillTarget({ rootDirectory });
    writeFileSync(join(rootDirectory, "SOUL.md"), "自己写的一段说明\n", "utf8");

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
    const target = createHermesSkillTarget({ rootDirectory });
    const filePath = join(rootDirectory, "SOUL.md");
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
    const target = createHermesSkillTarget({ rootDirectory });
    rmSync(join(rootDirectory, "SOUL.md"), { force: true });

    await target.writeProjectSkillBootstrap!();
    expect(readTargetFile(rootDirectory)).toContain("<!-- memmy-project:start v=1 -->");

    writeFileSync(
      join(rootDirectory, "SOUL.md"),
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
  tempDir = mkdtempSync(join(tmpdir(), "memmy-hermes-skill-"));
  return {
    rootDirectory: tempDir,
    manifest: createManifest("hermes")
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
  return readFileSync(join(rootDirectory, "SOUL.md"), "utf8");
}


describe("legacy instruction cleanup through direct target entrypoints", () => {
  it.each(["skill", "plugin"] as const)("removes every recognized block through %s removal", async (kind) => {
    const { rootDirectory } = createFixture();
    const target = createHermesSkillTarget({ rootDirectory, memmyConfigPath: join(rootDirectory, "memmy.json") });
    const files = ["SOUL.md", "AGENTS.md"];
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


it.each(["skill", "plugin"] as const)("deduplicates legacy SOUL instructions during %s installation", async (kind) => {
  const { rootDirectory, manifest } = createFixture();
  writeFileSync(join(rootDirectory, "memmy.json"), "{}");
  const target = createHermesSkillTarget({ rootDirectory, memmyConfigPath: join(rootDirectory, "memmy.json") });
  const legacy = "<!-- memmy-memory cli : start -->\nold CLI\n<!-- memmy-memory cli : end -->\n";
  writeFileSync(join(rootDirectory, "SOUL.md"), `User before.\n${legacy}${legacy.replaceAll("\n", "\r\n")}User after.\n`);
  if (kind === "plugin") await target.installPlugin!("hermes");
  else await target.install(manifest);
  const installed = readFileSync(join(rootDirectory, "SOUL.md"), "utf8");
  expect(installed).not.toContain("<!-- memmy-memory cli : start -->");
  expect(installed.match(/<!-- memmy:start v=1 -->/g)).toHaveLength(1);
  expect(installed).toContain("User before.\nUser after.\n");
});
