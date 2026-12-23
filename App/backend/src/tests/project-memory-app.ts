import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { registerCollabRoutes } from "../adapters/inbound/local-api/routes/collab.js";
import { registerProjectMemoryRoutes } from "../adapters/inbound/local-api/routes/project-memory.js";
import type { CollabService } from "../services/collab-service.js";
import type { LinkedProjectMemory } from "../services/project-memory/linked-sessions.js";
import type { ProjectMemoryService } from "../services/project-memory/service.js";

/** Exercise the real project memory routes with an isolated database and a mock cloud client. */
export function projectMemoryTestApp(memory: ProjectMemoryService, linked?: LinkedProjectMemory, collab?: CollabService) {
  const app = Fastify();
  async function authenticateRuntimeToken(req: FastifyRequest, reply: FastifyReply) {
    if (req.headers["x-memmy-local-token"] !== "local") await reply.code(401).send({});
  }
  const registerLinkedSession = registerProjectMemoryRoutes(app, { services: { projectMemory: memory } as never,
    authenticateRuntimeToken }, linked);
  if (collab) registerCollabRoutes(app, { collab, authenticateRuntimeToken,
    ...(registerLinkedSession ? { registerLinkedSession } : {}) });
  return app;
}
