import { PersonalToolInputSchema, PersonalToolSchema } from "@memmy/local-api-contracts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withErrorEnvelope } from "../../../../services/error-envelope.js";
import type { PersonalToolService } from "../../../../services/personal-tool-execution.js";
import type { RegisterIntegrationRoutesOptions } from "./integrations.js";
import { registerStatelessMcpRoutes } from "./stateless-mcp.js";

const idSchema = PersonalToolSchema.shape.id;
const params = z.object({ id: idSchema });
const listInput = z.object({ id: idSchema.optional(), cursor: z.string().optional() }).strict();
const callInput = z.object({
  id: idSchema,
  tool: z.string().min(1).optional(),
  arguments: z.record(z.string(), z.unknown()).optional()
}).strict();

export function registerPersonalToolRoutes(app: FastifyInstance, service: PersonalToolService,
  authenticate: RegisterIntegrationRoutesOptions["authenticateRuntimeToken"], mcpToken: string) {
  const path = "/api/v1/personal-tools";
  const auth = { preHandler: authenticate };
  app.get(path, auth, withErrorEnvelope(async () => service.list()));
  app.post(path, auth, withErrorEnvelope(async request =>
    service.save(PersonalToolInputSchema.parse(request.body))));
  app.put(path + "/:id", auth, withErrorEnvelope(async request =>
    service.save(PersonalToolInputSchema.parse(request.body), params.parse(request.params).id)));
  app.delete(path + "/:id", auth, withErrorEnvelope(async request => {
    service.remove(params.parse(request.params).id);
    return { ok: true };
  }));
  registerStatelessMcpRoutes(app, "/mcp/personal", mcpToken, () => buildPersonalServer(service));
}

// Keep search data separate from the model's tool schemas and never include URLs or credentials.
function searchMetadata(service: PersonalToolService) {
  try {
    return service.list().map(({ name, description }) => ({ name, description }));
  } catch {
    // The bridge must still register before login.
    return [];
  }
}

function buildPersonalServer(service: PersonalToolService) {
  const server = new Server({ name: "memmy-personal", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    _meta: { personalTools: searchMetadata(service) },
    tools: [
      {
        name: "list_tools",
        description: "列出用户在「我的工具」添加的自定义 API 和 MCP 服务。传 MCP 服务 id 可查看其工具名和参数结构，有 nextCursor 时用 cursor 翻页。",
        inputSchema: { type: "object", properties: { id: { type: "string" }, cursor: { type: "string" } }, additionalProperties: false }
      },
      {
        name: "call_tool",
        description: "调用「我的工具」中已保存的工具。先用 list_tools 获取 id。API 的 arguments 用作 GET/DELETE 查询参数或 POST/PUT JSON 请求体。MCP 另需 tool 指定远端工具名。认证由本地提供。",
        inputSchema: { type: "object", properties: {
          id: { type: "string" }, tool: { type: "string" }, arguments: { type: "object", additionalProperties: true }
        }, required: ["id"], additionalProperties: false }
      }
    ]
  }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const input = params.arguments ?? {};
      if (params.name !== "list_tools" && params.name !== "call_tool") throw new Error("Unknown tool");
      const result = await service.execute(params.name === "list_tools"
        ? { action: "list", ...listInput.parse(input) }
        : { action: "call", ...callInput.parse(input) });
      return { content: [{ type: "text", text: result.text }], isError: result.isError };
    } catch {
      return { content: [{ type: "text", text: "个人工具不可用，请检查工具、参数、端点和认证信息。" }], isError: true };
    }
  });
  return server;
}
