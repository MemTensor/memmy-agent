// The panel receives a scoped model snapshot. The main process supplies the transport.
import type { ManagedChatConnection, RealtimeConnection } from "./managed-model.js";
// Model Proxy role IDs and protocol values are part of the wire contract.
export const NATIVE_REALTIME_PROTOCOL = "skydive-native";
export const SIDE_DIVE_MODEL_ROLE = "sky_dive_model_id";
export const SIDE_DIVE_VOICE_MODEL_ROLE = "sky_dive_voice_model_id";
export type RealtimeProtocol = "qwen-omni-realtime" | "openai-realtime" | "vllm-venus-duplex" | typeof NATIVE_REALTIME_PROTOCOL;
export type SideDiveModel = {
  id: string; name: string; apiModelId?: string; type?: string | string[];
  realtimeProtocol?: RealtimeProtocol; speechMode?: string; formats?: readonly string[];
};
export interface EmployeeWorkstationConfig {
  modelProxy: { baseUrl: string; chatPathTemplate: string };
  runtimeEngine?: string;
  agents: { id: string; name?: string; isDefault?: boolean; isMain?: boolean; runtimeEngine?: string }[];
  systemModels?: Record<string,SideDiveModel | null | undefined>;
  transport?: {
    chat(current: () => boolean): ManagedChatConnection;
    realtime(current: () => boolean): RealtimeConnection;
  };
}
function modelTypeNames(type: string | string[] | undefined): string[] {
  if (Array.isArray(type)) return type.map((entry) => entry.toUpperCase());
  if (typeof type !== "string" || !type.trim()) return [];
  const trimmed = type.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map((entry) => String(entry).toUpperCase());
    } catch { /* a plain type name */ }
  }
  return [trimmed.toUpperCase()];
}
export function isRealtimeWorkstationModel(model: SideDiveModel) {
  return !!model.realtimeProtocol || modelTypeNames(model.type).includes("REALTIME_MULTIMODAL");
}
export type DesktopSpeechAvailability =
  | { state: "unconfigured" }
  | { state: "unsupported-format" }
  | { state: "file" }
  | { state: "live"; format: "pcm"; sampleRate: 16000 };

/** 麦克风只看配置里的 speechMode。没有合法值就不发语音请求。 */
export function desktopSpeechAvailability(model: {
  speechMode?: string | null;
  formats?: readonly string[] | null;
} | null | undefined): DesktopSpeechAvailability {
  if (model?.speechMode === "file") return { state: "file" };
  if (model?.speechMode !== "live") return { state: "unconfigured" };
  if (!(model.formats ?? []).includes("pcm")) return { state: "unsupported-format" };
  return { state: "live", format: "pcm", sampleRate: 16000 };
}

export interface SpeechTranscriptState {
  committed: string;
  partial: string;
}

/** partial 覆盖当前句，final 把整句追加进已定稿文本。 */
export function reduceSpeechTranscript(
  state: SpeechTranscriptState,
  event: { type?: string | string[]; text?: string }
): SpeechTranscriptState {
  if (event.type === "partial") return { committed: state.committed, partial: event.text ?? "" };
  if (event.type !== "final") return state;
  const sentence = event.text ?? "";
  return {
    committed: sentence ? `${state.committed}${sentence}` : state.committed,
    partial: ""
  };
}

export function renderSpeechTranscript(state: SpeechTranscriptState): string {
  return state.partial ? `${state.committed}${state.partial}` : state.committed;
}

function mediaProxyUrl(baseUrl: string, agentId: string, mode: "file" | "live" | "multimodal"): string | null {
  const id = agentId.trim();
  if (!id || id === "." || id === "..") return null;
  try {
    const base = new URL(baseUrl);
    if (base.username || base.password || base.search || base.hash) return null;
    if (base.protocol !== "https:" && base.protocol !== "http:") return null;
    const route = mode === "file"
      ? `/v1/a/${encodeURIComponent(id)}/audio/transcriptions`
      : `/v1/realtime/a/${encodeURIComponent(id)}${mode === "multimodal" ? "/multimodal" : ""}`;
    const prefix = base.pathname.replace(/\/+$/u, "");
    const joined = new URL(base.origin);
    joined.pathname = `${prefix}${route}`;
    if (mode !== "file") joined.protocol = joined.protocol === "https:" ? "wss:" : "ws:";
    return joined.toString();
  } catch {
    return null;
  }
}

/** Model Proxy speech URL under modelProxy.baseUrl. Live uses ws/wss. */
export function speechProxyUrl(baseUrl: string, agentId: string, mode: "file" | "live"): string | null {
  return mediaProxyUrl(baseUrl, agentId, mode);
}

export function realtimeModelProxyUrl(baseUrl: string, agentId: string): string | null {
  return mediaProxyUrl(baseUrl, agentId, "multimodal");
}


export function composeSessionModelProxyUrl(baseUrl: string, engineId?: string | null) {
  return engineId === "memmy" ? baseUrl + "/e/memmy" : baseUrl;
}
/** Engine chat root: modelProxy.baseUrl + chatPathTemplate, with `{agentId}` replaced. No trailing slash, so `/chat/completions` appends cleanly. */
export function composeModelProxyChatUrl(baseUrl: string, chatPathTemplate: string, agentId: string): string {
  const base = baseUrl.trim().replace(/\/+$/u, "");
  const path = chatPathTemplate.trim().replaceAll("{agentId}", encodeURIComponent(agentId));
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`.replace(/\/+$/u, "");
}
