import { isRealtimeWorkstationModel, NATIVE_REALTIME_PROTOCOL, SIDE_DIVE_MODEL_ROLE as role,
  SIDE_DIVE_VOICE_MODEL_ROLE as voiceRole, type EmployeeWorkstationConfig } from "../model-platform/profile.js";
import { managedChat, managedRealtime, type ModelAccess } from "../model-platform/managed-model.js";

export function managedModel(config: EmployeeWorkstationConfig) {
  const entry = config.systemModels?.[role];
  if (entry == null) return entry;
  if (isRealtimeWorkstationModel(entry) && (!entry.realtimeProtocol || !entry.apiModelId?.trim())) return null;
  return {
    id: entry.id, name: entry.name, model: entry.apiModelId, protocol: entry.realtimeProtocol,
    realtime: !!entry.realtimeProtocol,
  };
}

export function managedDuplexVoice(config: EmployeeWorkstationConfig) {
  const entry = config.systemModels?.[voiceRole];
  if (entry?.realtimeProtocol === "vllm-venus-duplex" && entry.apiModelId?.trim()) return entry;
  const primary = config.systemModels?.[role];
  if (primary?.realtimeProtocol === "qwen-omni-realtime" && primary.apiModelId?.trim()) return primary;
}

export function sideDiveDuplexVoice(access: ModelAccess) {
  const voice = managedDuplexVoice(access.config);
  if (voice) return managedRealtime(access, { role: voice.realtimeProtocol === "qwen-omni-realtime" ? role : voiceRole });
}

// A missing role follows employee chat defaults. A configured but unsupported
// protocol must not silently switch transport or disclose the task elsewhere.
export function sideDiveModel(access: ModelAccess) {
  const selected = managedModel(access.config);
  if (!selected?.protocol) return { chat: managedChat(access, selected === undefined ? undefined : role) };
  const connection = managedRealtime(access, { role });
  if (selected.protocol === NATIVE_REALTIME_PROTOCOL) return { native: connection };
  return { realtime: connection };
}
