import WebSocket from "ws";
import type { SideDiveBackend } from "@memmy/backend";
import { ModelError, omniRejection } from "../model-platform/error.js";
import {
  requestRejection,
  type ManagedChatConnection,
  type RealtimeConnection,
} from "../model-platform/managed-model.js";
import { RealtimeAdmission } from "../model-platform/realtime-admission.js";
import { sideDiveDiagnostic } from "../side-dive/diagnostics.js";
import type { SpeechChatConnection } from "../side-dive/chat-speech.js";
import { digest, endpointURL, type Endpoint } from "./settings.js";

export type Account = NonNullable<ReturnType<SideDiveBackend["account"]>>;
export function cloudProfile(account: Account) {
  return digest("cloud", account.apiBase, account.accountId);
}
export function currentAccount(backend: SideDiveBackend, profile: string) {
  const account = backend.account();
  if (account && cloudProfile(account) === profile) return account;
  throw new ModelError("authorization", true);
}

/** Keep the switch and the request body in sync, including provider-specific overrides. */
export function thinkingControl(target: Account | Endpoint) {
  if ("region" in target) {
    // The two agent_chat routes use different controls. Omitting the
    // international control leaves reasoning on even in a fast session.
    if (target.region === "intl") return "thinking";
    if (target.region === "cn") return "enable_thinking";
    return;
  }
  if (/(^|\.)aliyuncs\.com$/.test(new URL(target.url).hostname) || /qwen/i.test(target.model))
    return "enable_thinking";
  if (/deepseek/i.test(target.model)) return "thinking";
}

// Keep the same billing identity when an existing turn is retried.
const billingTurnId = (id: string) => digest("sky-dive", id);

export function chatConnection(
  current: () => boolean,
  target: Endpoint | (() => Account),
  request = fetch,
): SpeechChatConnection {
  let unsupportedFormat = false;
  type Turn = { id: string; query: string };
  const turns = new Map<string, Turn>();
  let latest: Turn | undefined;
  const active = (signal: AbortSignal) => {
    if (signal.aborted || !current()) throw new ModelError("connection", true);
  };
  function scoped(turn?: Turn): ManagedChatConnection {
    return {
      async completions(messages, fast, signal, format) {
        for (;;) {
          active(signal);
          const cloud = typeof target === "function" ? target() : undefined;
          const model = typeof target === "function" ? "agent_chat" : target.model;
          const url = endpointURL(typeof target === "function" ? cloud!.apiBase : target.url, false);
          url.pathname = url.pathname.replace(/\/+$/, "");
          if (!url.pathname.endsWith("/chat/completions"))
            url.pathname = url.pathname.replace(/\/+$/, "") + "/chat/completions";
          const key = typeof target === "function" ? cloud!.credential : target.key;
          const structured = format === "json_object" && !unsupportedFormat;
          const control = thinkingControl(typeof target === "function" ? cloud! : target);
          const thinking = control === "enable_thinking"
            ? { enable_thinking: !fast }
            : control === "thinking"
              ? { thinking: { type: fast ? "disabled" : "enabled" } }
              : {};
          const body = JSON.stringify({
            model,
            messages,
            ...thinking,
            ...(structured && { response_format: { type: format } }),
            stream: true,
            stream_options: { include_usage: true },
            ...(cloud && turn && { billingTurn: turn }),
          });
          const response = await request(url, {
            method: "POST",
            redirect: "error",
            signal,
            body,
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + key,
              ...(cloud && { "x-agent-region": cloud.region }),
            },
          });
          sideDiveDiagnostic("transport.http.response", { status: response.status, structured });
          if (response.ok && !signal.aborted && current()) return response;
          const rejection = await requestRejection(response);
          await response.body?.cancel().catch(() => {});
          active(signal);
          if (rejection === "size") throw new ModelError("size");
          // The existing planner permits renegotiation only before an accepted stream.
          if (structured && rejection === "unsupported_format") {
            unsupportedFormat = true;
            continue;
          }
          if (response.status === 401 || response.status === 403) throw new ModelError("authorization");
          if (response.status === 402 || response.status === 429) throw new ModelError("limit");
          throw new ModelError("connection");
        }
      },
    };
  }
  if (typeof target !== "function") return scoped();
  const connection: SpeechChatConnection = {
    ...scoped(),
    // Like the Memmy agent, create the marker from the user's actual submission.
    // The planner's images, tool results and system prompt are never billing queries.
    submitted(id, text) {
      latest = { id: billingTurnId(id), query: text };
      turns.set(id, latest);
      if (turns.size > 18) turns.delete(turns.keys().next().value!);
    },
    forSpeech(id, draft) {
      // A read during recognition belongs to the same utterance. It must
      // neither inherit the previous turn nor publish an unconfirmed query.
      return scoped({ id: billingTurnId(id), query: draft });
    },
    forSubmission(id) {
      return scoped((id && turns.get(id)) || latest);
    },
  };
  return connection;
}

export function websocket(url: string, key: string, model?: string, region?: string) {
  const target = endpointURL(url, true);
  if (model) target.searchParams.set("model", model);
  return new WebSocket(target, {
    headers: {
      authorization: "Bearer " + key,
      ...(region && { "x-agent-region": region }),
      ...(model && { "OpenAI-Beta": "realtime=v1" }),
    },
    followRedirects: false,
    handshakeTimeout: 12000,
    maxPayload: 2097152,
    perMessageDeflate: false,
    rejectUnauthorized: true,
  });
}

/** The controller resumes after wiring up listeners so session.created cannot be lost. */
export function omniConnection(
  endpoint: Endpoint,
  current: () => boolean,
  gate: RealtimeAdmission,
): RealtimeConnection<"qwen-omni-realtime"> {
  return {
    protocol: "qwen-omni-realtime",
    model: endpoint.model,
    current,
    async open(signal) {
      await gate.wait(signal);
      if (!current() || signal?.aborted) throw new ModelError("connection", true);
      return new Promise<WebSocket>((resolve, reject) => {
        const socket = websocket(endpoint.url, endpoint.key, endpoint.model);
        const detach = () => signal?.removeEventListener("abort", cancel);
        const fail = (reason: ModelError["reason"] = "connection") => {
          detach();
          reject(new ModelError(reason, true));
          socket.terminate();
        };
        const cancel = () => fail();
        signal?.addEventListener("abort", cancel, { once: true });
        socket.once("error", () => fail());
        socket.once("close", (code, reason) => {
          const failure = omniRejection(code, reason);
          if (failure?.reason === "throttled" && current()) gate.throttle();
          detach();
          reject(failure ?? new ModelError("connection"));
        });
        socket.once("unexpected-response", (_, res) => {
          const status = res.statusCode;
          res.destroy();
          fail(
            status === 401 || status === 403
              ? "authorization"
              : status === 402 || status === 429
                ? "limit"
                : "connection",
          );
        });
        socket.once("open", () => {
          if (signal?.aborted || !current()) return cancel();
          socket.pause();
          detach();
          resolve(socket);
        });
      });
    },
  };
}
