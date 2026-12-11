import type { RuntimeConfig } from "@memmy/local-api-contracts";
import { z } from "zod";
import { requestJson } from "./http.js";

export function syncLinkedProjectMemory(config: RuntimeConfig, projectId: string) {
  return requestJson({
    config,
    path: "/api/project-memory/linked-sessions",
    init: { method: "PUT" },
    body: { project_id: projectId },
    schema: z.object({ ok: z.literal(true) })
  });
}
