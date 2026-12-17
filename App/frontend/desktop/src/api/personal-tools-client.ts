import { OkResponseSchema, PersonalToolSchema, type PersonalToolInput, type RuntimeConfig } from "@memmy/local-api-contracts";
import { requestJson } from "./http.js";

const path = "/api/v1/personal-tools";

export function createPersonalToolsClient(config: RuntimeConfig) {
  return {
    list: () => requestJson({ config, path, schema: PersonalToolSchema.array() }),
    save: (body: PersonalToolInput, id?: string) => requestJson({
      config, path: id ? path + "/" + encodeURIComponent(id) : path,
      init: { method: id ? "PUT" : "POST" }, body, schema: PersonalToolSchema
    }),
    remove: (id: string) => requestJson({
      config, path: path + "/" + encodeURIComponent(id), init: { method: "DELETE" }, schema: OkResponseSchema
    })
  };
}

export type PersonalToolsClient = ReturnType<typeof createPersonalToolsClient>;
