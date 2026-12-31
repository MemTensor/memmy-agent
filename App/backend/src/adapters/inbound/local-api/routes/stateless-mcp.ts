import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const MCP_TOKEN_HEADER = "x-memmy-mcp-token";

export function registerStatelessMcpRoutes(app: FastifyInstance, path: string, mcpToken: string, createServer: () => Server): void {
  const notificationStreams = new Set<StreamableHTTPServerTransport>();
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    // GET holds an idle notification stream. Tool POSTs may still be writing
    // external data, so leave those requests to finish normally.
    await Promise.all([...notificationStreams].map(transport => transport.close()));
  });
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = singleHeader(request.headers[MCP_TOKEN_HEADER]);
    if (!token || token !== mcpToken) {
      await reply.code(401).send({ error: "unauthorized" });
      return;
    }

    // Stateless mode: each request gets its own server+transport, cleaned up when the connection closes.
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    reply.hijack();
    reply.raw.on("close", () => {
      notificationStreams.delete(transport);
      void transport.close();
      void server.close();
    });

    await server.connect(transport);
    if (request.method === "GET") {
      if (closing) {
        await transport.close();
        reply.raw.end();
        return;
      }
      notificationStreams.add(transport);
    }
    await transport.handleRequest(request.raw, reply.raw, request.body);
  };

  app.post(path, handler);
  app.get(path, handler);
  app.delete(path, handler);
}

function singleHeader(header: string | string[] | undefined): string | undefined {
  return Array.isArray(header) ? header[0] : header;
}
