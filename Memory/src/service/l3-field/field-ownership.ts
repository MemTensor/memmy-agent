import { DEVICE_MEMORY_OWNER } from "../namespace/memory-owner.js";

// A historical session keeps its owner. Only storage rows written on its behalf
// can also carry the device owner. Never treat two session owners as equivalent.
export const fieldSnapshot = `s.memory_layer='L3' AND s.status='activated' AND s.deleted_at IS NULL
  AND s.user_id IN (u.user_id,'${DEVICE_MEMORY_OWNER}')
  AND json_extract(s.properties_json,'$.internal_info.source')='worker.l3_field.v1'
  AND json_extract(s.properties_json,'$.internal_info.schema_version')=3
  AND json_extract(s.properties_json,'$.internal_info.l3_field.unit_key')=u.unit_key`;

// Use the same binding for indexing and drill-down. A device-owned L1 on an
// older session needs a matching turn. Legacy summaries with no turn link
// remain readable only for their own owner. Visibility is checked separately.
const turnId = `coalesce(t.raw_turn_id,json_extract(m.properties_json,'$.internal_info.source_raw_turn_id'),
  json_extract(m.properties_json,'$.internal_info.raw_turn_id'),json_extract(m.properties_json,'$.internal_info.trace.raw_turn_id'))`;
export const fieldSourceJoin = `json_each(@ids) ids JOIN memories m ON m.id=ids.value
  JOIN sessions s ON s.id=m.session_id AND s.user_id=@owner
  LEFT JOIN l3_unit_batches b ON b.id=@batch
  LEFT JOIN l3_world_model_input_traces t ON t.session_id=s.id AND t.l1_memory_id=m.id
  LEFT JOIN raw_turns r ON r.id=${turnId}
  LEFT JOIN field_source f ON f.session=s.id`;
export const fieldSourceMatches = `m.memory_layer='L1' AND m.user_id IN (s.user_id,'${DEVICE_MEMORY_OWNER}')
  AND (b.id IS NULL OR (b.session_id=s.id AND b.user_id=s.user_id))
  AND ((r.session_id=s.id AND r.user_id=m.user_id) OR (m.user_id=s.user_id AND ${turnId} IS NULL))`;

export const fieldTaskJoin = `field_source f JOIN sessions s ON s.id=f.session
  JOIN field_scope p ON p.id=f.scope AND p.owner=s.user_id AND p.revoked=0
  JOIN episodes e ON e.session_id=s.id AND e.user_id IN (s.user_id,'${DEVICE_MEMORY_OWNER}')`;
export const fieldTaskVisible = `f.basis!='revoked' AND e.status='closed' AND EXISTS
  (SELECT 1 FROM raw_turns r WHERE r.episode_id=e.id AND r.session_id=s.id AND r.user_id=e.user_id
    AND r.redacted_at IS NULL AND r.deleted_at IS NULL)`;
