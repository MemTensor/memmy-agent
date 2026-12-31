import { PersonalToolInputSchema, PersonalToolSchema } from "@memmy/local-api-contracts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withErrorEnvelope } from "../../../../services/error-envelope.js";
import type { BackendServices } from "../../../../services/index.js";
import type { RegisterIntegrationRoutesOptions } from "./integrations.js";

const idSchema = PersonalToolSchema.shape.id;
const params = z.object({ id: idSchema });

export function registerPersonalToolRoutes(app: FastifyInstance, service: BackendServices["personalTools"],
  authenticate: RegisterIntegrationRoutesOptions["authenticateRuntimeToken"],
  refreshTools?: () => Promise<void>) {
  const path = "/api/v1/personal-tools";
  const auth = { preHandler: authenticate };
  const save = async (body: unknown, id?: string) => {
    const tool = service.save(PersonalToolInputSchema.parse(body), id);
    await refreshTools?.();
    return tool;
  };
  app.get(path, auth, withErrorEnvelope(async () => service.list()));
  app.post(path, auth, withErrorEnvelope(async request => save(request.body)));
  app.put(path + "/:id", auth, withErrorEnvelope(async request =>
    save(request.body, params.parse(request.params).id)));
  app.delete(path + "/:id", auth, withErrorEnvelope(async request => {
    service.remove(params.parse(request.params).id);
    await refreshTools?.();
    return { ok: true };
  }));
}
