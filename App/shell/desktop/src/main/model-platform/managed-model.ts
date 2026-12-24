import {
  composeModelProxyChatUrl, composeSessionModelProxyUrl, isRealtimeWorkstationModel, realtimeModelProxyUrl,
  NATIVE_REALTIME_PROTOCOL, type EmployeeWorkstationConfig, type RealtimeProtocol,
} from "../model-platform/profile.js";
import WebSocket from "ws";
import type { IncomingMessage } from "node:http";
import { RealtimeAdmission } from "./realtime-admission.js";
import { ModelError } from "./error.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "../side-dive/diagnostics.js";

export type EmployeeTickets = {
  getTicket(): string | null;
  refreshTicket(rejected: boolean): Promise<boolean>;
};
export type ModelAccess = {
  config: EmployeeWorkstationConfig;
  agentId: string;
  tickets: EmployeeTickets;
  current(): boolean;
};

// A database ID alone is never a grant. The role is resolved again by the
// Model Proxy, independently of the workstation snapshot.
export type RealtimeBinding = { role: string };
export interface RealtimeConnection<P extends RealtimeProtocol = RealtimeProtocol> {
  readonly protocol: P;
  readonly model: string;
  /** The Memmy client negotiates SDP in-process, without a separate relay socket. */
  negotiate?(sdp: string, signal: AbortSignal, bootstrap: import("../side-dive/native-context.js").NativeBootstrap):
    Promise<{ sdp: string; sessionID: string }>;
  current(): boolean;
  open(signal?: AbortSignal): WebSocket | Promise<WebSocket>;
}
export interface ManagedChatConnection {
  submitted?(id: string, text: string): void;
  forSubmission?(id?: string): ManagedChatConnection;
  completions(messages: unknown[], fast: boolean, signal: AbortSignal, format?: "json_object"): Promise<Response>;
}

function assignedAgent(config: EmployeeWorkstationConfig, agentId: string) {
  const agent = config.agents.find(item => item.id === agentId);
  if (!agent || !agentId.trim() || agentId === "." || agentId === "..")
    throw new ModelError("authorization", true);
  return agent;
}

function roleModel(config: EmployeeWorkstationConfig, role: string) {
  const models = config.systemModels;
  if (!models || typeof role !== "string" || !/^[a-zA-Z0-9_]+$/u.test(role) || !Object.hasOwn(models, role) || !models[role])
    throw new ModelError("authorization", true);
  return models[role];
}

function bindingHeaders(id: string, role?: string): Record<string, string> {
  if (!id.trim()) throw new ModelError("authorization", true);
  return {
    "x-clawforce-model-id": encodeURIComponent(id),
    ...(role ? { "x-clawforce-model-role": role } : {}),
  };
}

function proxyURL(route: string | null, protocol: "https:" | "wss:") {
  if (!route || /[?#\\]/u.test(route)) throw new ModelError("connection", true);
  let url: URL;
  try { url = new URL(route); } catch { throw new ModelError("connection", true); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== protocol && !(local && url.protocol === (protocol === "https:" ? "http:" : "ws:"))))
    throw new ModelError("connection", true);
  return url;
}

function modelChatRoot(config: EmployeeWorkstationConfig, agentId: string) {
  const agent = assignedAgent(config, agentId);
  const { baseUrl, chatPathTemplate } = config.modelProxy;
  // Validate before the engine-specific composer normalizes query/hash.
  const root = proxyURL(baseUrl ?? null, "https:");
  const path = composeModelProxyChatUrl(root.href, chatPathTemplate, agentId);
  const target = proxyURL(path, "https:");
  if (target.origin !== root.origin || !target.pathname.endsWith("/a/" + encodeURIComponent(agentId)))
    throw new ModelError("connection", true);
  return composeSessionModelProxyUrl(path, agent.runtimeEngine ?? config.runtimeEngine);
}

function active(access: ModelAccess, signal?: AbortSignal) {
  if (signal?.aborted || !access.current()) throw new ModelError("connection", true);
}

async function authorize(access: ModelAccess, rejected: boolean, signal?: AbortSignal) {
  active(access, signal);
  const refreshed = await access.tickets.refreshTicket(rejected).catch(() => false);
  active(access, signal);
  const ticket = refreshed && access.tickets.getTicket();
  if (!ticket) throw new ModelError("authorization", !rejected);
  return "Bearer " + ticket;
}

// Read only a bounded structured error code. Never show a response body,
// an echo of the prompt or provider-specific details in the launcher.
export async function requestRejection(response: Response): Promise<"size" | "unsupported_format" | undefined> {
  if (response.status === 413) return "size";
  if (![400, 422].includes(response.status) || !response.body ||
      !response.headers.get("content-type")?.toLowerCase().includes("application/json")) return;
  const limit = 16384;
  if (Number(response.headers.get("content-length") ?? 0) > limit) return;
  const reader = response.body.getReader();
  const data = Buffer.alloc(limit);
  let used = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > limit - used) return;
      data.set(value, used);
      used += value.length;
    }
    const error = JSON.parse(data.toString("utf8", 0, used))?.error;
    if (typeof error?.code !== "string") return;
    if (["context_length_exceeded", "input_too_long", "request_too_large"].includes(error.code)) return "size";
    if (error.code === "unsupported_response_format" ||
        (["response_format", "response_format.type"].includes(error.param) &&
          ["unsupported_parameter", "unsupported_value", "unknown_parameter"].includes(error.code)))
      return "unsupported_format";
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}

// Unbound chat follows the agent's configured default. Realtime grants are
// never used as a chat fallback, even if they also advertise image input.
export function managedChat(access: ModelAccess, role?: string): ManagedChatConnection {
  if (access.config.transport) return access.config.transport.chat(access.current);
  const { config, agentId } = access;
  const entry = role === undefined ? undefined : roleModel(config, role);
  if (entry && isRealtimeWorkstationModel(entry)) throw new ModelError("connection", true);
  const headers = entry ? bindingHeaders(entry.id, role) : {};
  const url = proxyURL(modelChatRoot(config, agentId), "https:");
  url.pathname = url.pathname.replace(/\/+$/u, "") + "/chat/completions";
  let unsupportedFormat = false;
  return {
    async completions(messages, fast, signal, format) {
      let refreshed = false;
      let authorization = await authorize(access, false, signal);
      for (;;) {
        active(access, signal);
        const structured = format === "json_object" && !unsupportedFormat;
        const body = JSON.stringify({
          model: "auto", messages, ...(fast ? { enable_thinking: false } : {}),
          ...(structured && { response_format: { type: format } }),
          stream: true, stream_options: { include_usage: true },
        });
        const response = await fetch(url, {
          method: "POST", redirect: "error", signal, body,
          headers: { "content-type": "application/json", "x-clawforce-model-mode": "auto", ...headers, authorization },
        });
        sideDiveDiagnostic("transport.http.response", { status: response.status, refreshedTicket: refreshed, structured });
        if (response.ok && !signal.aborted && access.current()) return response;
        const rejection = await requestRejection(response);
        await response.body?.cancel().catch(() => {});
        active(access, signal);
        if (rejection === "size") throw new ModelError("size");
        // Only an explicit pre-stream rejection permits renegotiation.
        // An accepted, interrupted or ambiguous generation is never replayed.
        if (structured && rejection === "unsupported_format") {
          unsupportedFormat = true;
          continue;
        }
        if (response.status === 401 && !refreshed) {
          refreshed = true;
          authorization = await authorize(access, true, signal);
          continue;
        }
        if (response.status === 401 || response.status === 403) throw new ModelError("authorization");
        if (response.status === 402 || response.status === 429) throw new ModelError("limit");
        throw new ModelError("connection");
      }
    },
  };
}

// One cooldown per concrete employee session and model, including readers
// opened by different parts of the same panel. Never pool sockets or text.
const backoffs = new WeakMap<ModelAccess, Map<string, RealtimeAdmission>>();
function admission(access: ModelAccess, id: string) {
  let group = backoffs.get(access);
  if (!group) backoffs.set(access, group = new Map());
  let gate = group.get(id);
  if (!gate) group.set(id, gate = new RealtimeAdmission());
  return gate;
}

// A 429 can mean a full connection pool or exhausted budget. Only the
// proxy's explicit session_limit is transient. Never log a response body.
async function upgradeRejection(response: IncomingMessage, signal?: AbortSignal) {
  const timer = setTimeout(() => response.destroy(), 1500);
  const cancel = () => response.destroy();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const data: Buffer[] = [];
    let size = 0;
    for await (const part of response) {
      if ((size += part.length) > 4096) return;
      data.push(part);
    }
    const code = JSON.parse(Buffer.concat(data).toString("utf8"))?.error?.code;
    if (response.statusCode === 429 && code === "session_limit") return "throttled";
    if (response.statusCode === 409 && code === "model_binding_changed") return "authorization";
  } catch {
    // Missing or unrecognised details retain the HTTP status semantics.
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function managedRealtime(access: ModelAccess, binding: RealtimeBinding): RealtimeConnection {
  if (access.config.transport) return access.config.transport.realtime(access.current);
  const { config, agentId } = access;
  assignedAgent(config, agentId);
  if (!binding || typeof binding !== "object" || "modelId" in binding) throw new ModelError("authorization", true);
  const selected = roleModel(config, binding.role);
  const model = selected.apiModelId?.trim();
  if (!model || !selected.realtimeProtocol) throw new ModelError("authorization", true);
  const headers = {
    ...bindingHeaders(selected.id, binding.role),
    "x-clawforce-realtime-protocol": selected.realtimeProtocol,
    // Keep the SDP packet compatible with older signaling proxies. Only
    // a negotiated tool can produce a call in the native operator.
    ...(selected.realtimeProtocol === NATIVE_REALTIME_PROTOCOL && { "x-clawforce-skydive-tools": "open_app" }),
  };
  const base = proxyURL(config.modelProxy.baseUrl ?? null, "https:");
  const url = proxyURL(realtimeModelProxyUrl(base.href, agentId), "wss:");
  const gate = selected.realtimeProtocol === "qwen-omni-realtime" ? admission(access, selected.id) : undefined;
  async function open(signal?: AbortSignal): Promise<WebSocket> {
    active(access, signal);
    const pending = gate?.wait(signal);
    if (pending) {
      try { await pending; } catch { throw new ModelError("connection", true); }
    }
    // Refresh only on upgrade rejection. Once a socket is accepted, neither
    // the conversation nor microphone packets can be played back on another.
    for (const rejected of [false, true]) {
      const authorization = await authorize(access, rejected, signal);
      active(access, signal);
      const opened = await new Promise<WebSocket | number>((resolve, reject) => {
        const socket = new WebSocket(url, {
          headers: { authorization, ...headers }, followRedirects: false,
          handshakeTimeout: 12000, maxPayload: 2_097_152,
          perMessageDeflate: false, rejectUnauthorized: true,
        });
        const abort = () => socket.terminate();
        const detach = () => signal?.removeEventListener("abort", abort);
        signal?.addEventListener("abort", abort, { once: true });
        let upgradeResolved = false;
        socket.once("error", error => {
          if (!upgradeResolved) sideDiveDiagnostic("transport.upgrade.failure", {
            protocol: selected.realtimeProtocol, refreshedTicket: rejected, cancelled: signal?.aborted,
            ...sideDiveErrorFields(error),
          });
          detach();
          if (!upgradeResolved) reject(new ModelError("connection"));
        });
        socket.once("close", () => { detach(); if (!upgradeResolved) reject(new ModelError("connection")); });
        socket.once("unexpected-response", async (_request, response) => {
          upgradeResolved = true;
          detach();
          const reason = (response.statusCode === 429 || response.statusCode === 409) &&
            response.headers?.["content-type"]?.toLowerCase().includes("application/json")
            ? await upgradeRejection(response, signal) : undefined;
          sideDiveDiagnostic("transport.upgrade.rejected", {
            protocol: selected.realtimeProtocol, status: response.statusCode, refreshedTicket: rejected, reason,
          });
          if (reason) {
            if (reason === "throttled") gate?.throttle();
            reject(new ModelError(reason, true));
          } else resolve(response.statusCode ?? 0);
          response.destroy();
          socket.terminate();
        });
        socket.once("open", () => {
          upgradeResolved = true;
          detach();
          sideDiveDiagnostic("transport.upgrade.open", { protocol: selected.realtimeProtocol, refreshedTicket: rejected });
          // A first event can share the upgrade packet. The consumer resumes
          // only after installing the current owner's listeners.
          if (gate) socket.once("close", code => {
            if (code === 4429 && access.current()) gate.throttle();
          });
          socket.pause();
          resolve(socket);
        });
      });
      if (typeof opened !== "number") {
        try { active(access, signal); } catch (error) { opened.terminate(); throw error; }
        return opened;
      }
      if (opened === 401 && !rejected) continue;
      if (opened === 401 || opened === 403) throw new ModelError("authorization");
      throw new ModelError(opened === 402 || opened === 429 ? "limit" : "connection");
    }
    throw new ModelError("authorization");
  }
  return { protocol: selected.realtimeProtocol, model, current: () => access.current(), open };
}
