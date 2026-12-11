import { MODEL_INTERRUPTION_CODE, MODEL_INTERRUPTION_GAP_MS, MODEL_INTERRUPTION_MESSAGE_PREFIX } from "../model/execution-continuity.js";
import type { MemoryRow } from "../types.js";
import { isRecord } from "../utils/json.js";

export const OBSERVATION_MEMORY_SCHEMA_VERSION = 1;
const INTERRUPTION_RECOVERY_KEY = "execution_interruption_recovery_v1";
export const OBSERVATION_SUMMARY_MODEL_UNCONFIGURED = {
  retryAction: "open_settings" as const,
  errorCode: "summary_model_unconfigured",
  errorMessage: "Configure a summary model to process Computer History into useful memory."
};

/** Passive observations keep their provenance even after semantic processing. */
export function isObservationMemory(memory: MemoryRow): boolean {
  return memory.properties.internal_info.memory_kind === "observed_activity";
}

export function observationMemoryState(memory: MemoryRow): Record<string, unknown> | undefined {
  const state = memory.properties.internal_info.observation_memory;
  return isRecord(state) ? state : undefined;
}

/** Generic abort and timeout messages also occur during normal execution. */
export function isLegacyObservationInterruption(code: string | null | undefined, message: string | null | undefined): boolean {
  if (code !== MODEL_INTERRUPTION_CODE || !message?.startsWith(MODEL_INTERRUPTION_MESSAGE_PREFIX)) return false;
  const gap = /^([1-9][0-9]*)ms\)$/.exec(message.slice(MODEL_INTERRUPTION_MESSAGE_PREFIX.length));
  return Boolean(gap && Number(gap[1]) >= MODEL_INTERRUPTION_GAP_MS);
}

export function hasObservationInterruptionRecovery(memory: MemoryRow): boolean {
  const state = observationMemoryState(memory);
  const marker = state?.[INTERRUPTION_RECOVERY_KEY];
  return isRecord(marker) && marker.generation === state?.generation;
}

export function markObservationInterruptionRecovered(
  memory: MemoryRow,
  state: Record<string, unknown>,
  previousJobId: string,
  at: string
): MemoryRow {
  return {
    ...memory, updatedAt: at,
    properties: { ...memory.properties, internal_info: { ...memory.properties.internal_info,
      observation_memory: { ...state, [INTERRUPTION_RECOVERY_KEY]: {
        generation: state.generation, previous_job_id: previousJobId, recovered_at: at, credited_attempts: 1
      } }
    } }
  };
}

export function isObservationMemoryProcessed(memory: MemoryRow): boolean {
  const state = observationMemoryState(memory);
  return isObservationMemory(memory) && state?.schema_version === OBSERVATION_MEMORY_SCHEMA_VERSION
    && state.status === "processed" && memory.status === "activated";
}

export function observationJobPayload(memory: MemoryRow): Record<string, unknown> {
  const state = observationMemoryState(memory);
  return { contentHash: memory.contentHash, observationGeneration: state?.generation };
}
