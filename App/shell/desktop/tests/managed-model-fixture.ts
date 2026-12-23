import { afterEach, vi } from "vitest";
import { managedChat, type ModelAccess } from "../src/main/model-platform/managed-model.js";

export function employeeAccess(baseUrl = "https://managed.invalid"): ModelAccess {
  return {
    config: {
      runtimeEngine: "memmy",
      modelProxy: { baseUrl, chatPathTemplate: "/v1/a/{agentId}/" },
      agents: [{ id: "main", name: "Main" }],
    },
    agentId: "main", current: () => true,
    tickets: { getTicket: () => "test-ticket", refreshTicket: async () => true },
  };
}

// Exercise the actual model platform, including ticket renewal and the
// request envelope. Only the network boundary is replaced.
export function employeeChat(send: (url: URL, init: RequestInit) => Promise<Response>, access = employeeAccess()) {
  return async () => {
    vi.stubGlobal("fetch", send);
    return managedChat(access);
  };
}
afterEach(() => vi.unstubAllGlobals());
