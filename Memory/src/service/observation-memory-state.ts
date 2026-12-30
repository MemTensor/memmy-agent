import type { MemoryRow } from "../types.js";
import { isRecord } from "../utils/json.js";

export const OBSERVATION_MEMORY_SCHEMA_VERSION = 1;
export const OBSERVATION_INTERRUPTION_RECOVERY_KEY = "execution_interruption_recovery_v1";
export const LEGACY_OBSERVATION_ABORT_ERRORS = ["This operation was aborted", "The operation was aborted."] as const;
export const OBSERVATION_SUMMARY_MODEL_UNCONFIGURED = {
  retryAction: "open_settings" as const,
  errorCode: "summary_model_unconfigured",
  errorMessage: "Configure a summary model to process Computer History into useful memory."
};

/** Passive observations keep their provenance even after semantic processing. */
export function isObservationMemory(memory: MemoryRow): boolean {
  return memory.properties.internal_info.memory_kind === "observed_activity";
}

export function isComputerHistoryObservation(memory: MemoryRow): boolean {
  const origin = memory.properties.internal_info.external_evidence;
  return isObservationMemory(memory) && isRecord(origin) && origin.source === "computer_history";
}

export function observationMemoryState(memory: MemoryRow): Record<string, unknown> | undefined {
  const state = memory.properties.internal_info.observation_memory;
  return isRecord(state) ? state : undefined;
}

/** The upgrade credit belongs to this source generation and is never a fresh retry budget. */
export function hasObservationInterruptionRecovery(memory: MemoryRow): boolean {
  const state = observationMemoryState(memory);
  const marker = state?.[OBSERVATION_INTERRUPTION_RECOVERY_KEY];
  return isRecord(marker) && marker.generation === state?.generation;
}

export function isLegacyObservationAbort(message: unknown): boolean {
  return typeof message === "string" && (LEGACY_OBSERVATION_ABORT_ERRORS as readonly string[]).includes(message);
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
