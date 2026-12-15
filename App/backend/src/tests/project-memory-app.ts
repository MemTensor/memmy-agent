import Fastify from "fastify";
import { registerProjectMemoryRoutes } from "../adapters/inbound/local-api/routes/project-memory.js";
import type { LinkedProjectMemory } from "../services/project-memory/linked-sessions.js";
import type { ProjectMemoryService } from "../services/project-memory/service.js";

/** Exercise the real project memory routes with an isolated database and a mock cloud client. */
export function projectMemoryTestApp(memory: ProjectMemoryService, linked?: LinkedProjectMemory) {
  const app = Fastify();
  registerProjectMemoryRoutes(app, {
    services: { projectMemory: memory } as never,
    async authenticateRuntimeToken(req, reply) {
      if (req.headers["x-memmy-local-token"] !== "local") await reply.code(401).send({});
    }
  }, linked);
  return app;
}
