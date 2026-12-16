import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PersonalToolInput } from "@memmy/local-api-contracts";
import type { PersonalToolsRepository } from "../infrastructure/app-state-store/repositories/personal-tools-repo.js";

export type PersonalToolService = ReturnType<typeof createPersonalToolService>;

export function createPersonalToolService(repository: PersonalToolsRepository) {
  return {
    list: repository.list,
    save: repository.save,
    remove: repository.remove,
    async execute(input: { action: "list"; id?: string; cursor?: string }
      | { action: "call"; id: string; tool?: string; arguments?: Record<string, unknown> }) {
      let success = false;
      try {
        if (input.action === "list" && !input.id) {
          const tools = repository.list().map(({ id, type, name, description, method }) =>
            ({ id, type, name, description, ...(type === "api" ? { method } : {}) }));
          success = true;
          return { text: JSON.stringify(tools), isError: false };
        }
        if (!input.id) throw new Error("Missing id");
        const tool = repository.get(input.id);
        if (input.action === "list" && tool.type !== "mcp") throw new Error("MCP server required");
        if (input.action === "call" && (tool.type === "mcp") !== Boolean(input.tool)) throw new Error("Invalid tool name");
        const result = input.action === "list"
          ? await executePersonalMcp(tool, undefined, undefined, input.cursor)
          : tool.type === "api"
            ? await executePersonalApi(tool, input.arguments ?? {})
            : await executePersonalMcp(tool, input.tool, input.arguments ?? {});
        if (Buffer.byteLength(result.text) > MAX_BYTES) throw new Error("Response too large");
        success = !result.isError;
        return { ...result, text: redactPersonalToolResult(tool, result.text) };
      } finally {
        console.info("[personal-tools]", input.action, input.id ?? "-", success ? "ok" : "failed");
      }
    }
  };
}

const MAX_BYTES = 1024 * 1024;

function authHeaders(tool: PersonalToolInput): Record<string, string> {
  if (tool.auth === "none") return {};
  const credentials = tool.credentials;
  if (!credentials) throw new Error("Missing credentials");
  if (tool.auth === "key") return { "X-API-Key": credentials.secret };
  if (tool.auth === "bearer") return { Authorization: "Bearer " + credentials.secret };
  return { Authorization: "Basic " + Buffer.from(credentials.username + ":" + credentials.secret).toString("base64") };
}

async function executePersonalApi(tool: PersonalToolInput, args: Record<string, unknown>) {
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
    method: tool.method, headers, body, redirect: "error", signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { isError: true, text: "HTTP " + response.status };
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
  return { isError: false, text: Buffer.concat(chunks).toString("utf8") || "HTTP " + response.status };
}

/** Short-lived sessions keep removed tools and previous accounts out of the connection pool. */
async function executePersonalMcp(tool: PersonalToolInput, name?: string, args?: Record<string, unknown>, cursor?: string) {
  const url = new URL(tool.url);
  const signal = AbortSignal.timeout(45_000);
  const options = {
    requestInit: { headers: authHeaders(tool) },
    fetch: (input: string | URL | Request, init?: RequestInit) => fetch(input, {
      ...init, redirect: "error", signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
    })
  };
  const transport = /\/sse\/?$/i.test(url.pathname)
    ? new SSEClientTransport(url, options)
    : new StreamableHTTPClientTransport(url, options);
  const client = new Client({ name: "memmy-personal-tools", version: "1.0.0" });
  try {
    await client.connect(transport, { signal });
    if (!name) {
      const page = await client.listTools({ cursor }, { signal });
      return { isError: false, text: JSON.stringify({
        tools: page.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        nextCursor: page.nextCursor
      }) };
    }
    const result = await client.callTool({ name, arguments: args }, undefined, { signal });
    return { isError: Boolean(result.isError), text: JSON.stringify(result.structuredContent ?? result.content ?? result) };
  } finally {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      await transport.terminateSession().catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}

/** Some endpoints echo incoming headers in their response. */
function redactPersonalToolResult(tool: PersonalToolInput, text: string): string {
  const credentials = tool.credentials;
  if (!credentials) return text;
  const values = [credentials.secret, ...Object.values(authHeaders(tool))];
  if (tool.auth === "password") values.push(Buffer.from(credentials.username + ":" + credentials.secret).toString("base64"));
  for (const value of values) text = text.replaceAll(value, "[redacted]");
  return text;
}
