import type { MemoryRow } from "../../types.js";

type SnapshotMemory = Pick<MemoryRow, "memoryLayer" | "properties">;

function l3FieldInfo(memory: SnapshotMemory): Record<string, unknown> | null {
  if (memory.memoryLayer !== "L3") return null;
  const field = memory.properties.internal_info.l3_field;
  return field && typeof field === "object" && !Array.isArray(field) ? field as Record<string, unknown> : null;
}

/** Unit key of an L3 field cognition snapshot memory, or null for any other memory. */
export function l3FieldSnapshotUnitKey(memory: SnapshotMemory): string | null {
  const unitKey = l3FieldInfo(memory)?.unit_key;
  return typeof unitKey === "string" && unitKey ? unitKey : null;
}

export function isL3FieldSnapshotMemory(memory: SnapshotMemory): boolean {
  return l3FieldSnapshotUnitKey(memory) !== null;
}
