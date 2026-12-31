import { randomUUID } from "node:crypto";
import { PersonalToolConfigSchema, PersonalToolSchema, type PersonalToolInput } from "@memmy/local-api-contracts";
import type { AppStateStore } from "../index.js";
import { ensureLocalByokAccount, getActiveAccountUuid } from "../account-context.js";

const prefix = "personal-tool:";
const missing = () => Object.assign(new Error("Tool not found"), { code: "not_found" });

/** Resolve the owner on every read, including snapshots for the managed Agent. */
export function createPersonalToolsRepository({ db, repositories, secretStore }: AppStateStore) {
  function owner() {
    if (repositories.bootstrap.getAppSettings().userMode === "byok") return ensureLocalByokAccount(db);
    const uuid = getActiveAccountUuid(db);
    if (uuid && repositories.accountSession.get().authenticated) return uuid;
    throw Object.assign(new Error("No active account"), { code: "unauthorized" });
  }

  function read(ref: string) {
    const value = secretStore.get(ref);
    if (!value) throw new Error("Cannot read saved tool");
    return PersonalToolConfigSchema.parse(JSON.parse(value));
  }

  function get(id: string) {
    const ref = prefix + id;
    if (!db.prepare("SELECT 1 FROM secret_store WHERE uuid = ? AND ref = ?").get(owner(), ref)) throw missing();
    return read(ref);
  }

  function configs() {
    return db.prepare("SELECT ref FROM secret_store WHERE uuid = ? AND ref GLOB ? ORDER BY rowid DESC")
      .all(owner(), prefix + "*").map(row => read(String(row.ref)));
  }

  return {
    get,
    list: () => configs().map(tool => PersonalToolSchema.parse(tool)),
    forAgent() {
      try {
        return configs();
      } catch (error) {
        if ((error as { code?: string }).code !== "unauthorized") throw error;
        return [];
      }
    },
    save(input: PersonalToolInput, id?: string) {
      const previous = id ? get(id) : null;
      // Blank credentials on edit only keep a secret bound to this exact endpoint and auth scheme.
      const reuse = previous && previous.auth === input.auth && previous.url === input.url && previous.type === input.type;
      const credentials = input.auth === "none" ? undefined : input.credentials ?? (reuse ? previous.credentials : undefined);
      if (input.auth !== "none" && (!credentials || (input.auth === "password" && !credentials.username))) {
        throw Object.assign(new Error("Credentials required"), { code: "invalid_argument" });
      }
      const tool = PersonalToolConfigSchema.parse({ ...input, credentials, id: id ?? randomUUID() });
      secretStore.set(prefix + tool.id, JSON.stringify(tool), { uuid: owner() });
      console.info("[personal-tools]", id ? "update" : "create", tool.id, tool.type);
      return PersonalToolSchema.parse(tool);
    },
    remove(id: string) {
      const tool = get(id);
      secretStore.delete(prefix + tool.id);
      console.info("[personal-tools] remove", tool.id);
    }
  };
}

export type PersonalToolsRepository = ReturnType<typeof createPersonalToolsRepository>;
