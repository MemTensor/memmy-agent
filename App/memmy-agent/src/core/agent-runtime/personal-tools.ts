import { createHash } from "node:crypto";
import {
  PERSONAL_TOOLS_READY, PERSONAL_TOOLS_SYNC, PERSONAL_TOOLS_APPLIED,
  PersonalToolConfigSchema, type PersonalToolConfig,
} from "@memmy/local-api-contracts";
import { Tool, type ToolExecutionContext } from "./tools/base.js";
import { syncRuntimeMcpServers, type McpState, type RuntimeMcpServer } from "./tools/mcp.js";
import type { ToolRegistry } from "./tools/registry.js";

const MAX_BYTES = 1024 * 1024;

function authHeaders(tool: PersonalToolConfig): Record<string, string> {
  if (tool.auth === "none") return {};
  const credentials = tool.credentials;
  if (!credentials) throw new Error("Missing credentials");
  if (tool.auth === "key") return { "X-API-Key": credentials.secret };
  if (tool.auth === "bearer") return { Authorization: "Bearer " + credentials.secret };
  return { Authorization: "Basic " + Buffer.from(credentials.username + ":" + credentials.secret).toString("base64") };
}

async function executePersonalApi(tool: PersonalToolConfig, args: Record<string, unknown>, signal: AbortSignal) {
  const url = new URL(tool.url);
  const headers = authHeaders(tool);
  let body: string | undefined;
  if (tool.method === "GET" || tool.method === "DELETE") {
    for (const [key, value] of Object.entries(args)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        url.searchParams.append(key, typeof item === "object" ? JSON.stringify(item) : String(item));
      }
    }
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(args);
  }
  const response = await fetch(url, {
    method: tool.method, headers, body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  });
  if (!response.ok) {
    await response.body?.cancel();
    return "HTTP " + response.status;
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error("Response too large");
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString("utf8") || "HTTP " + response.status;
}

/** Some endpoints echo incoming headers in their response. */
function redactPersonalToolResult(tool: PersonalToolConfig, text: string): string {
  const credentials = tool.credentials;
  if (!credentials) return text;
  const values = [credentials.secret, ...Object.values(authHeaders(tool))];
  if (tool.auth === "password") values.push(Buffer.from(credentials.username + ":" + credentials.secret).toString("base64"));
  for (const value of values) text = text.replaceAll(value, "[redacted]");
  return text;
}

type ApiBinding = {
  fingerprint: string;
  controller: AbortController;
  tool?: Tool;
};

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The registry only sees public schemas. Execution closures own the endpoint and credentials. */
class PersonalTool extends Tool {
  static pluginDiscoverable = false;

  constructor(
    readonly name: string,
    readonly description: string,
    readonly parameters: Tool["parameters"],
    private readonly invoke: (args: Record<string, unknown>, ctx?: ToolExecutionContext) => Promise<string>,
  ) { super(); }

  execute(args: Record<string, unknown> = {}, ctx?: ToolExecutionContext) {
    return this.invoke(args, ctx);
  }
}

function personalTool(config: PersonalToolConfig, lifetime: AbortSignal, name: string, remote?: Tool) {
  const description = [config.name, remote?.description, config.description,
    remote ? undefined : config.method + "，直接传入请求参数，认证由本地提供。"].filter(Boolean).join(" · ").slice(0, 4096);
  const parameters = remote?.parameters ?? { type: "object", properties: {}, additionalProperties: true };
  const schema = JSON.stringify({ name, description, parameters });
  if (redactPersonalToolResult(config, schema) !== schema) return;
  return new PersonalTool(name, description, parameters, async (args, ctx) => {
    const signal = ctx?.abortSignal ? AbortSignal.any([lifetime, ctx.abortSignal]) : lifetime;
    let success = false;
    try {
      signal.throwIfAborted();
      const result = remote
        ? await remote.execute(args, { ...ctx, abortSignal: signal })
        : await executePersonalApi(config, args, signal);
      signal.throwIfAborted();
      const text = typeof result === "string" ? result : JSON.stringify(result);
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("Response too large");
      success = !/^(?:HTTP [45]\d\d|\(MCP tool call|Error:)/.test(text);
      return redactPersonalToolResult(config, text);
    } catch {
      return "个人工具不可用，请检查工具、参数、端点和认证信息。";
    } finally {
      console.info("[personal-tools] call", config.id, success ? "ok" : "failed");
    }
  });
}

function mcpServer(config: PersonalToolConfig): RuntimeMcpServer {
  return {
    config: {
      type: /\/sse\/?$/i.test(new URL(config.url).pathname) ? "sse" : "streamableHttp",
      url: config.url, headers: authHeaders(config), toolTimeout: 45,
    },
    options: {
      toolsOnly: true,
      discoveryTimeout: 5,
      metadataKey: digest([config.name, config.description]),
      decorate: (remote, lifetime) => personalTool(config, lifetime, remote.name, remote),
    },
  };
}

/** Only HTTP APIs are bound here. The Agent's MCP runtime owns all server lifetimes. */
export class PersonalToolLoader {
  private readonly apis = new Map<string, ApiBinding>();

  constructor(private readonly registry: () => ToolRegistry, private readonly state: McpState) {}

  registerInto(target: ToolRegistry) {
    for (const { tool } of this.apis.values()) {
      if (tool) target.register(tool);
    }
  }

  async update(configs: PersonalToolConfig[]) {
    const servers: Record<string, RuntimeMcpServer> = {};
    const apis = new Map<string, PersonalToolConfig>();
    for (const config of configs) {
      if (config.type === "mcp") {
        const suffix = digest([config.id, config.url, config.method]).slice(0, 16);
        servers["personal_" + suffix] = mcpServer(config);
      } else {
        apis.set(config.id, config);
      }
    }

    for (const [id, binding] of this.apis) {
      const config = apis.get(id);
      if (config && binding.fingerprint === digest(config)) continue;
      binding.controller.abort();
      this.apis.delete(id);
      const tool = binding.tool;
      if (tool && this.registry().get(tool.name) === tool) this.registry().unregister(tool.name);
    }
    for (const [id, config] of apis) {
      if (this.apis.has(id)) continue;
      const controller = new AbortController();
      const suffix = digest([id, config.url, config.method]).slice(0, 16);
      const tool = personalTool(config, controller.signal, "personal_api_" + suffix);
      this.apis.set(id, { fingerprint: digest(config), controller, tool });
      if (tool) this.registry().register(tool);
    }
    const result = await syncRuntimeMcpServers(this.state, this.registry, servers);
    if (!result.ok) console.warn("Some personal MCP servers could not be loaded");
  }

  private readonly receive = async (message: unknown) => {
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== PERSONAL_TOOLS_SYNC
      || !("requestId" in message) || typeof message.requestId !== "string" || !("tools" in message)) return;
    try {
      const parsed = PersonalToolConfigSchema.array().safeParse(message.tools);
      await this.update(parsed.success ? parsed.data : []);
      if (process.connected) process.send?.({ type: PERSONAL_TOOLS_APPLIED, requestId: message.requestId }, () => {});
    } catch {
      console.warn("Could not sync personal tools");
    } finally {
      this.ready?.();
    }
  };

  private ready?: () => void;

  async start() {
    if (!process.send || !process.connected || process.env.MEMMY_DESKTOP_MANAGED_GATEWAY !== "1") return;
    if (process.listeners("message").includes(this.receive)) return;
    process.on("message", this.receive);
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => this.ready?.(), 7_000);
      this.ready = () => { clearTimeout(timer); this.ready = undefined; resolve(); };
      process.send?.({ type: PERSONAL_TOOLS_READY }, error => { if (error) this.ready?.(); });
    });
  }

  async close() {
    process.off("message", this.receive);
    this.ready?.();
    await this.update([]);
  }
}
