import { installSourceChanges } from "./source-changes.js";
import { installFtsMappings, writeFts } from "./fts-maintenance.js";
import { installFieldReader } from "./field-reader-schema.js";
import { installSkillSchema } from "./skill-schema.js";
import { installPanelSafetyTriggers } from "./panel-security.js";
import type Database from "better-sqlite3";
import { installQueueSchedulingSchema } from "./queue-scheduling-schema.js";
import { memoryCaptureQaHash, normalizeMemoryCaptureSource } from "../utils/memory-capture-claim.js";

export const SCHEMA_VERSION = 16;
export const SCHEMA_MIGRATION_ID = "016_embedding_credit_checkpoints";
const API_LOG_SOURCE_AGENT_MIGRATION_FROM_VERSION = 2;
const PROCESSING_TAGS = new Set([
  "摘要排队中",
  "摘要整理中",
  "摘要总结中",
  "建立索引中",
  "索引建立中",
  "索引已建立",
  "处理失败"
]);

const statements = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    applied_at TEXT NOT NULL,
    checksum TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    timeline TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT,
    session_id TEXT,
    agent_id TEXT,
    app_id TEXT,
    memory_type TEXT NOT NULL DEFAULT 'LongTermMemory',
    status TEXT NOT NULL DEFAULT 'activated'
      CHECK (status IN ('activated', 'resolving', 'archived', 'deleted')),
    visibility TEXT NOT NULL DEFAULT 'private',
    memory_key TEXT,
    memory_value TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json)),
    info_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(info_json)),
    properties_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(properties_json)),
    memory_layer TEXT NOT NULL CHECK (memory_layer IN ('L1', 'L2', 'L3', 'Skill')),
    content_hash TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,

  `CREATE INDEX IF NOT EXISTS idx_memories_layer_status_updated
    ON memories (memory_layer, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_layer_status_created
    ON memories (memory_layer, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_conversation_updated
    ON memories (conversation_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_session_layer
    ON memories (session_id, memory_layer, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_agent_app
    ON memories (agent_id, app_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_content_hash_layer
    ON memories (content_hash, memory_layer)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_key_layer
    ON memories (memory_key, memory_layer)`,
  // Read-only recall grouping needs the original turn, never a historical row rewrite.
  `CREATE INDEX IF NOT EXISTS idx_memories_recall_turn
    ON memories (COALESCE(json_extract(info_json,'$.turn_id'),
      json_extract(properties_json,'$.internal_info.trace.turn_id')), id)
    WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_memories_panel_created
    ON memories (memory_layer, created_at DESC, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_memories_panel_status_created
    ON memories (memory_layer, status, created_at DESC, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL`,

  `CREATE INDEX IF NOT EXISTS idx_memories_panel_observation_pending
    ON memories (json_extract(properties_json, '$.internal_info.memory_kind'), created_at DESC, id DESC)
    WHERE deleted_at IS NULL AND status = 'activated' AND memory_layer = 'L1'
      AND json_extract(properties_json, '$.internal_info.memory_kind') = 'observed_activity'
      AND json_type(properties_json, '$.internal_info.external_evidence') = 'object'
      AND COALESCE(json_extract(properties_json, '$.internal_info.observation_memory.schema_version'), 0) < 1`,

  `CREATE INDEX IF NOT EXISTS idx_memories_observation_config_pending ON memories(id)
    WHERE deleted_at IS NULL
      AND json_extract(properties_json, '$.internal_info.memory_kind') = 'observed_activity'
      AND json_type(properties_json, '$.internal_info.observation_memory') = 'object'
      AND json_extract(properties_json, '$.internal_info.observation_memory.status') = 'pending'`,

  `CREATE TABLE IF NOT EXISTS l3_world_model_scopes (
    scope_key TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT,
    workspace_uri TEXT,
    memory_id TEXT UNIQUE REFERENCES memories(id) ON DELETE SET NULL,
    next_scope_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_scope_seq >= 1),
    updated_at TEXT NOT NULL,
    CHECK (workspace_uri IS NULL OR (project_id IS NOT NULL AND length(workspace_uri) > 0))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_l3_world_model_scopes_general
    ON l3_world_model_scopes (user_id)
    WHERE project_id IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_l3_world_model_scopes_project
    ON l3_world_model_scopes (user_id, project_id)
    WHERE project_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS user_memories (
    id TEXT PRIMARY KEY,
    source_turn_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    memory_types_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(memory_types_json)),
    content TEXT NOT NULL,
    normalized_user_text_hash TEXT NOT NULL,
    source_turn_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_turn_refs_json)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
    replaces_memory_id TEXT,
    replaced_by_memory_id TEXT,
    archived_at TEXT,
    archive_reason TEXT,
    embedding_json TEXT CHECK (embedding_json IS NULL OR json_valid(embedding_json)),
    embedding_model TEXT,
    embedding_provider TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_memories_user_status_updated
    ON user_memories (user_id, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_user_memories_source_turn
    ON user_memories (source_turn_id)`,
  `CREATE INDEX IF NOT EXISTS idx_user_memories_panel_updated
    ON user_memories (user_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_user_memories_panel_status_updated
    ON user_memories (user_id, status, updated_at DESC, id DESC) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_user_memories_exact_text
    ON user_memories (user_id, normalized_user_text_hash, status, updated_at DESC)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS user_memories_fts USING fts5 (
    id UNINDEXED,
    content,
    memory_types,
    tokenize='unicode61'
  )`,

  `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5 (
    id UNINDEXED,
    identifier,
    memory_value,
    tags,
    tokenize='unicode61'
  )`,

  `CREATE TABLE IF NOT EXISTS memory_vector_entries (
    id INTEGER PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    vector_field TEXT NOT NULL CHECK (vector_field IN ('vec_summary', 'vec_action', 'vec')),
    embedding_model TEXT,
    embedding_provider TEXT,
    embedding_dim INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (memory_id, vector_field)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_vector_entries_field_updated
    ON memory_vector_entries (vector_field, updated_at DESC, id DESC)`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT,
    source TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    profile_label TEXT,
    workspace_id TEXT,
    workspace_path TEXT,
    host_session_key TEXT,
    conversation_id TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processing', 'closed')),
    meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta_json)),
    opened_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    closed_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user_updated
    ON sessions (user_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_host_key
    ON sessions (host_session_key)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_host_scope
    ON sessions (user_id, source, profile_id, host_session_key, status)`,

  `CREATE TABLE IF NOT EXISTS l3_world_model_session_cursors (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    last_scheduled_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_scheduled_seq >= 0),
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS work_memory_session_cursors (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    last_extracted_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_extracted_seq >= 0),
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    project_id TEXT,
    conversation_id TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processing', 'closed')),
    title TEXT,
    summary TEXT,
    l1_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(l1_memory_ids_json)),
    raw_turn_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(raw_turn_ids_json)),
    feedback_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(feedback_ids_json)),
    decision_repair_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(decision_repair_ids_json)),
    l2_policy_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(l2_policy_ids_json)),
    l3_world_model_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(l3_world_model_ids_json)),
    skill_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(skill_memory_ids_json)),
    turn_count INTEGER NOT NULL DEFAULT 0,
    r_task REAL,
    reward_detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(reward_detail_json)),
    pipeline_run_id TEXT,
    pipeline_status TEXT NOT NULL DEFAULT 'idle' CHECK (pipeline_status IN ('idle', 'running', 'succeeded', 'failed')),
    pipeline_error TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta_json)),
    opened_at TEXT NOT NULL,
    closed_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_session_updated
    ON episodes (session_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_panel_opened
    ON episodes (opened_at DESC, updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_panel_user_opened
    ON episodes (user_id, opened_at DESC, updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_project_updated
    ON episodes (project_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_pipeline
    ON episodes (pipeline_status, updated_at DESC)`,

  `CREATE TABLE IF NOT EXISTS raw_turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    episode_id TEXT REFERENCES episodes(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    conversation_id TEXT,
    user_text TEXT,
    assistant_text TEXT,
    reasoning_summary TEXT,
    tool_calls_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tool_calls_json)),
    tool_results_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tool_results_json)),
    source_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_memory_ids_json)),
    usage_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(usage_json)),
    message_payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(message_payload_json)),
    status TEXT NOT NULL DEFAULT 'succeeded',
    redacted_at TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (session_id, turn_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_raw_turns_episode_created
    ON raw_turns (episode_id, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_raw_turns_user_turn
    ON raw_turns (user_id, turn_id)`,

  `CREATE TABLE IF NOT EXISTS l3_world_model_input_traces (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    trace_seq INTEGER NOT NULL CHECK (trace_seq >= 1),
    l1_memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    raw_turn_id TEXT NOT NULL REFERENCES raw_turns(id) ON DELETE CASCADE,
    episode_id TEXT REFERENCES episodes(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, trace_seq),
    UNIQUE (session_id, l1_memory_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l3_world_model_input_traces_raw_turn
    ON l3_world_model_input_traces (raw_turn_id, session_id, trace_seq)`,

  `CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT,
    conversation_id TEXT,
    session_id TEXT,
    episode_id TEXT,
    l1_memory_id TEXT,
    raw_turn_id TEXT,
    channel TEXT NOT NULL CHECK (channel IN ('explicit', 'implicit')),
    polarity TEXT NOT NULL CHECK (polarity IN ('positive', 'negative', 'neutral')),
    magnitude REAL NOT NULL DEFAULT 1,
    rationale TEXT,
    raw_payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(raw_payload_json)),
    context_hash TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_session_created
    ON feedback (session_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_memory
    ON feedback (l1_memory_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_user_created
    ON feedback (user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_episode_created
    ON feedback (episode_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_raw_turn_created
    ON feedback (raw_turn_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_context
    ON feedback (user_id, project_id, context_hash, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS l3_world_model_evidence_batches (
    id TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL REFERENCES l3_world_model_scopes(scope_key) ON DELETE CASCADE,
    scope_seq INTEGER NOT NULL CHECK (scope_seq >= 1),
    user_id TEXT NOT NULL,
    project_id TEXT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL CHECK (trigger IN (
      'new_task', 'token_compaction', 'token_compaction_attempt', 'session_close', 'episode_idle_close'
    )),
    start_trace_seq INTEGER NOT NULL CHECK (start_trace_seq >= 1),
    end_trace_seq INTEGER NOT NULL CHECK (end_trace_seq >= start_trace_seq),
    l1_memory_ids_json TEXT NOT NULL CHECK (json_valid(l1_memory_ids_json)),
    raw_turn_ids_json TEXT NOT NULL CHECK (json_valid(raw_turn_ids_json)),
    feedback_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(feedback_ids_json)),
    payload_hash TEXT NOT NULL,
    terminal_outcome TEXT CHECK (terminal_outcome IS NULL OR terminal_outcome IN (
      'applied', 'partial_dead_letter', 'dead_letter'
    )),
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (scope_key, scope_seq)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l3_world_model_batches_session_trace
    ON l3_world_model_evidence_batches (session_id, end_trace_seq)`,

  `CREATE TABLE IF NOT EXISTS l3_world_model_batch_targets (
    batch_id TEXT NOT NULL REFERENCES l3_world_model_evidence_batches(id) ON DELETE CASCADE,
    target_field TEXT NOT NULL CHECK (target_field IN (
      'general_rules_and_safety_constraints', 'project_contract', 'domain_knowledge'
    )),
    field_scope_key TEXT NOT NULL,
    scope_seq INTEGER NOT NULL CHECK (scope_seq >= 1),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'applied', 'dead_letter')),
    no_change INTEGER NOT NULL DEFAULT 0 CHECK (no_change IN (0, 1)),
    applied_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (batch_id, target_field),
    UNIQUE (field_scope_key, scope_seq),
    CHECK (status = 'applied' OR no_change = 0)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l3_world_model_targets_field_status
    ON l3_world_model_batch_targets (field_scope_key, status, scope_seq)`,

  `CREATE TABLE IF NOT EXISTS decision_repairs (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    episode_id TEXT,
    raw_turn_id TEXT,
    user_id TEXT NOT NULL,
    project_id TEXT,
    context_hash TEXT,
    issue TEXT NOT NULL,
    suggestion TEXT NOT NULL,
    preference TEXT,
    anti_pattern TEXT,
    high_value_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(high_value_memory_ids_json)),
    low_value_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(low_value_memory_ids_json)),
    attached_policy_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attached_policy_memory_ids_json)),
    feedback_id TEXT,
    validated INTEGER NOT NULL DEFAULT 0 CHECK (validated IN (0, 1)),
    source_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(source_json)),
    meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta_json)),
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_decision_repairs_context
    ON decision_repairs (user_id, project_id, context_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_decision_repairs_episode
    ON decision_repairs (episode_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS l2_candidate_pool (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    session_id TEXT,
    source_memory_id TEXT NOT NULL,
    candidate_key TEXT NOT NULL,
    candidate_value TEXT NOT NULL,
    score REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'promoted', 'rejected')),
    evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l2_candidate_status
    ON l2_candidate_pool (user_id, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_l2_candidate_pending_expiry
    ON l2_candidate_pool (user_id, candidate_key, status, expires_at)`,

  `CREATE TABLE IF NOT EXISTS trace_policy_links (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    l1_memory_id TEXT NOT NULL,
    l2_memory_id TEXT NOT NULL,
    relation TEXT NOT NULL DEFAULT 'supports',
    strength REAL NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE (l1_memory_id, l2_memory_id, relation)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_trace_policy_links_l1
    ON trace_policy_links (user_id, l1_memory_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_trace_policy_links_l2
    ON trace_policy_links (user_id, l2_memory_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS skill_trials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT,
    skill_memory_id TEXT NOT NULL,
    session_id TEXT,
    episode_id TEXT,
    l1_memory_id TEXT,
    raw_turn_id TEXT,
    turn_id TEXT,
    tool_call_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'pass', 'fail', 'unknown')),
    outcome TEXT NOT NULL DEFAULT 'unknown'
      CHECK (outcome IN ('unknown', 'success', 'failure', 'cancelled')),
    feedback_id TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_skill_trials_skill_created
    ON skill_trials (skill_memory_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_skill_trials_user_status
    ON skill_trials (user_id, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_skill_trials_episode_status
    ON skill_trials (episode_id, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_skill_trials_l1_status
    ON skill_trials (l1_memory_id, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_skill_trials_raw_status
    ON skill_trials (raw_turn_id, status, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS skill_clusters (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    project_id TEXT,
    tools_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tools_json)),
    artifacts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(artifacts_json)),
    tool_bigrams_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tool_bigrams_json)),
    centroid_json TEXT,
    skill_memory_id TEXT,
    meta_skill_md TEXT NOT NULL DEFAULT '',
    processed_episode_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(processed_episode_ids_json)),
    member_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_skill_clusters_scope
    ON skill_clusters (user_id, project_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_skill_clusters_skill
    ON skill_clusters (skill_memory_id)`,

  `CREATE TABLE IF NOT EXISTS skill_cluster_members (
    cluster_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'unknown'
      CHECK (outcome IN ('success', 'failure', 'unknown')),
    r_task REAL,
    assigned_at TEXT NOT NULL,
    PRIMARY KEY (cluster_id, episode_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_skill_cluster_members_episode
    ON skill_cluster_members (episode_id, assigned_at DESC)`,

  `CREATE TABLE IF NOT EXISTS recall_events (
    id TEXT PRIMARY KEY,
    namespace_id TEXT,
    session_id TEXT,
    episode_id TEXT,
    turn_id TEXT,
    user_id TEXT NOT NULL,
    query TEXT NOT NULL,
    query_hash TEXT,
    layers_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(layers_json)),
    candidate_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(candidate_memory_ids_json)),
    injected_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(injected_memory_ids_json)),
    hit_memory_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hit_memory_ids_json)),
    dropped_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(dropped_json)),
    outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'positive', 'negative', 'ignored')),
    request_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(request_json)),
    query_id TEXT,
    user_memory_candidate_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(user_memory_candidate_ids_json)),
    l1_candidate_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(l1_candidate_ids_json)),
    merged_source_turn_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(merged_source_turn_ids_json)),
    member_memory_ids_by_source_turn_id_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(member_memory_ids_by_source_turn_id_json)),
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_recall_events_session_created
    ON recall_events (session_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS api_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tool_name TEXT NOT NULL CHECK (tool_name IN ('memory_add', 'memory_search', 'skill_generate', 'skill_evolve')),
    source_agent TEXT,
    input_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(input_json)),
    output_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(output_json)),
    duration_ms INTEGER NOT NULL DEFAULT 0,
    success INTEGER NOT NULL DEFAULT 1 CHECK (success IN (0, 1)),
    called_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_api_logs_tool_time
    ON api_logs (tool_name, called_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_api_logs_tool_source_time
    ON api_logs (tool_name, source_agent, called_at DESC)`,

  `CREATE TABLE IF NOT EXISTS memory_change_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL,
    namespace_id TEXT,
    kind TEXT,
    op TEXT,
    entity_id TEXT,
    user_id TEXT NOT NULL,
    change_type TEXT NOT NULL,
    version INTEGER,
    before_json TEXT,
    after_json TEXT,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_change_log_namespace_seq
    ON memory_change_log (namespace_id, seq)`,
  `CREATE INDEX IF NOT EXISTS idx_memory_change_log_created
    ON memory_change_log (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memory_change_log_memory_seq
    ON memory_change_log (memory_id, seq DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_legacy_skill_disconnect
    ON memories (memory_layer, json_extract(properties_json, '$.internal_info.source_agent_id'))
    WHERE memory_layer = 'Skill'
      AND json_extract(properties_json, '$.internal_info.read_only') = 1
      AND (json_extract(properties_json, '$.internal_info.archive_reason') = 'disconnected'
        OR json_extract(properties_json, '$.internal_info.source_state') = 'disconnected')`,

  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    response_json TEXT NOT NULL CHECK (json_valid(response_json)),
    created_at TEXT NOT NULL,
    expires_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS source_turn_captures (
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    namespace_key TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    session_id TEXT,
    episode_id TEXT,
    raw_turn_id TEXT,
    response_json TEXT NOT NULL CHECK (json_valid(response_json)),
    started_at TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    source_sequence INTEGER,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, source, profile_id, namespace_key, conversation_id, turn_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_source_turn_captures_conversation
    ON source_turn_captures (user_id, source, profile_id, namespace_key, conversation_id, completed_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_source_turn_captures_native_turn
    ON source_turn_captures (source, profile_id, namespace_key, conversation_id, turn_id)`,
  `CREATE INDEX IF NOT EXISTS idx_source_turn_captures_recall_turn
    ON source_turn_captures (turn_id)`,
  `CREATE INDEX IF NOT EXISTS idx_source_turn_captures_native_conversation
    ON source_turn_captures (source, profile_id, namespace_key, conversation_id, completed_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_source_turn_captures_content_hash
    ON source_turn_captures (user_id, profile_id, namespace_key, content_hash, source)`,
  `CREATE INDEX IF NOT EXISTS idx_source_sessions_native_conversation
    ON sessions (source, profile_id, conversation_id)`,
  `CREATE INDEX IF NOT EXISTS idx_source_sessions_native_host_key
    ON sessions (source, profile_id, host_session_key)`,

  `CREATE TABLE IF NOT EXISTS memory_capture_claims (
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    qa_hash TEXT NOT NULL,
    primary_memory_id TEXT NOT NULL,
    captured_by TEXT NOT NULL CHECK (captured_by IN ('turn_complete', 'agent_source_scan')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, source, qa_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_capture_claims_primary_memory
    ON memory_capture_claims (primary_memory_id)`,

  `CREATE TABLE IF NOT EXISTS l3_world_model_project_environment_state (
    user_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    project_kind TEXT NOT NULL DEFAULT 'unknown' CHECK (project_kind IN ('unknown', 'code', 'folder')),
    status TEXT NOT NULL DEFAULT 'uninitialized' CHECK (status IN (
      'uninitialized', 'queued', 'scanning', 'summarizing', 'clean', 'failed'
    )),
    current_scan_id TEXT,
    applied_scan_id TEXT,
    fingerprint TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, project_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l3_world_model_project_environment_status
    ON l3_world_model_project_environment_state (status, updated_at)`,

  `CREATE TABLE IF NOT EXISTS evolution_jobs (
    id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'leased', 'succeeded', 'failed', 'dead_letter')),
    dedupe_key TEXT,
    user_id TEXT NOT NULL,
    session_id TEXT,
    episode_id TEXT,
    target_memory_id TEXT,
    scope_key TEXT,
    scope_seq INTEGER,
    payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    leased_until TEXT,
    lease_owner TEXT,
    lease_token TEXT,
    available_at TEXT,
    blocked_reason TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0,
    lease_count INTEGER NOT NULL DEFAULT 0,
    lease_recovery_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  // rowid breaks timestamp ties in this small partial index, including after interruption.
  `CREATE INDEX IF NOT EXISTS idx_legacy_capture_order ON evolution_jobs(created_at)
    WHERE job_type = 'capture_replay'`,
  `CREATE INDEX IF NOT EXISTS idx_evolution_jobs_status_created
    ON evolution_jobs (status, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_evolution_jobs_target
    ON evolution_jobs (target_memory_id, job_type)`,
  `CREATE INDEX IF NOT EXISTS idx_evolution_jobs_available
    ON evolution_jobs (status, available_at)`,
  `CREATE INDEX IF NOT EXISTS idx_evolution_jobs_lease_expiry
    ON evolution_jobs (status, leased_until)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_evolution_jobs_l3_immutable_dedupe
    ON evolution_jobs (dedupe_key)
    WHERE dedupe_key IS NOT NULL
      AND job_type IN ('l3_world_model_update', 'project_environment_profile')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_evolution_jobs_l3_unit_dedupe
    ON evolution_jobs (dedupe_key)
    WHERE dedupe_key IS NOT NULL AND job_type = 'l3_unit_update'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_evolution_jobs_scope_seq
    ON evolution_jobs (scope_key, scope_seq)
    WHERE scope_key IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS embedding_retry_queue (
    id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('trace', 'policy', 'world_model', 'skill')),
    target_id TEXT NOT NULL,
    vector_field TEXT NOT NULL CHECK (vector_field IN ('vec_summary', 'vec_action', 'vec')),
    source_text TEXT NOT NULL,
    embed_role TEXT NOT NULL DEFAULT 'document' CHECK (embed_role IN ('document', 'query')),
    model_steps_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(model_steps_json)),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'in_progress', 'failed', 'succeeded')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 6,
    next_attempt_at INTEGER NOT NULL,
    claimed_by TEXT,
    lease_until INTEGER,
    lease_token TEXT,
    lease_count INTEGER NOT NULL DEFAULT 0 CHECK (lease_count >= 0),
    lease_recovery_count INTEGER NOT NULL DEFAULT 0 CHECK (lease_recovery_count >= 0),
    blocked_reason TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (target_kind, target_id, vector_field)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_embedding_retry_due
    ON embedding_retry_queue (status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS idx_embedding_retry_target
    ON embedding_retry_queue (target_kind, target_id)`,

  `CREATE TABLE IF NOT EXISTS memory_processing_state (
    memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN (
      'summary_pending', 'summarizing', 'embedding_pending', 'embedding',
      'ready', 'ready_text_only', 'failed'
    )),
    stage TEXT CHECK (stage IN ('summary', 'embedding')),
    active_job_id TEXT REFERENCES evolution_jobs(id) ON DELETE SET NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    manual_retry_count INTEGER NOT NULL DEFAULT 0,
    retry_action TEXT NOT NULL DEFAULT 'retry'
      CHECK (retry_action IN ('retry', 'open_settings', 'none')),
    error_code TEXT,
    error_message TEXT,
    failed_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memory_processing_state_state_updated
    ON memory_processing_state (state, updated_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_memory_processing_state_active_job
    ON memory_processing_state (active_job_id)`,

  `CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    episode_id TEXT,
    raw_turn_id TEXT,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    uri TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_session_created
    ON artifacts (session_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS runtime_kv (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(value_json)),
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    session_id TEXT,
    actor_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(actor_json)),
    action TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta_json)),
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_user_created
    ON audit_logs (user_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS token_usage_outbox (
    sequence INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
  )`,

  // L3 field cognition (itemized machine/project units). These tables are added
  // without bumping SCHEMA_VERSION: they are new, empty and ignored by older builds.
  `CREATE TABLE IF NOT EXISTS l3_units (
    unit_key TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('machine', 'project')),
    project_identity TEXT,
    display_name TEXT,
    identity_source TEXT CHECK (identity_source IS NULL OR identity_source IN ('user_selected', 'git', 'folder')),
    checkout_root TEXT,
    profile_text TEXT,
    profile_fingerprint TEXT,
    snapshot_memory_id TEXT,
    deleted_at TEXT,
    next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((kind = 'machine') = (project_identity IS NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l3_units_user_machine
    ON l3_units (user_id, machine_id, kind)`,
  `CREATE TABLE IF NOT EXISTS l3_items (
    id TEXT PRIMARY KEY,
    unit_key TEXT NOT NULL REFERENCES l3_units(unit_key) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('env_fact', 'project_constraint')),
    content TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(evidence_json)),
    evidence_at TEXT NOT NULL,
    last_confirmed_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    replaced_by TEXT,
    removed_evidence_at TEXT,
    inactive_at TEXT,
    batch_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((status = 'inactive') = (inactive_at IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l3_items_unit_status_kind
    ON l3_items (unit_key, status, kind)`,
  `CREATE INDEX IF NOT EXISTS idx_l3_items_inactive
    ON l3_items (inactive_at)
    WHERE status = 'inactive'`,
  `CREATE TABLE IF NOT EXISTS l3_unit_batches (
    id TEXT PRIMARY KEY,
    machine_unit_key TEXT NOT NULL,
    scope_seq INTEGER NOT NULL CHECK (scope_seq >= 1),
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    start_trace_seq INTEGER NOT NULL,
    end_trace_seq INTEGER NOT NULL,
    l1_memory_ids_json TEXT NOT NULL CHECK (json_valid(l1_memory_ids_json)),
    raw_turn_ids_json TEXT NOT NULL CHECK (json_valid(raw_turn_ids_json)),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'applied', 'failed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (machine_unit_key, scope_seq)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_l3_unit_batches_session
    ON l3_unit_batches (session_id, end_trace_seq)`,
  `CREATE TABLE IF NOT EXISTS l3_user_projects (
    user_id TEXT NOT NULL,
    root_path TEXT NOT NULL,
    name TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, root_path)
  )`
];

export function migrate(db: Database.Database): void {
  const now = new Date().toISOString();
  const checksum = String(statements.join("\n").length);
  const foreignKeys = Number(db.pragma("foreign_keys", { simple: true }) ?? 0);
  const hasMemories = tableExists(db, "memories");
  const version = currentSchemaVersion(db);

  if (hasMemories && (version < 2 || version > SCHEMA_VERSION)) {
    throw new Error(
      `Unsupported memory database schema version ${version}; the database was left unchanged`
    );
  }
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Memory database schema version ${version} is newer than supported version ${SCHEMA_VERSION}`
    );
  }

  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      if (version === API_LOG_SOURCE_AGENT_MIGRATION_FROM_VERSION &&
          !columnExists(db, "api_logs", "source_agent")) {
        db.prepare(`ALTER TABLE api_logs ADD COLUMN source_agent TEXT`).run();
      }
      if (version > 0 && version < 6) {
        addColumnIfMissing(db, "evolution_jobs", "scope_key", "TEXT");
        addColumnIfMissing(db, "evolution_jobs", "scope_seq", "INTEGER");
      }
      if (tableExists(db, "evolution_jobs")) {
        const needsFailureBackfill = !columnExists(db, "evolution_jobs", "failure_count");
        addColumnIfMissing(db, "evolution_jobs", "lease_owner", "TEXT");
        addColumnIfMissing(db, "evolution_jobs", "lease_token", "TEXT");
        addColumnIfMissing(db, "evolution_jobs", "available_at", "TEXT");
        addColumnIfMissing(db, "evolution_jobs", "blocked_reason", "TEXT");
        addColumnIfMissing(db, "evolution_jobs", "failure_count", "INTEGER NOT NULL DEFAULT 0");
        addColumnIfMissing(db, "evolution_jobs", "lease_count", "INTEGER NOT NULL DEFAULT 0");
        addColumnIfMissing(db, "evolution_jobs", "lease_recovery_count", "INTEGER NOT NULL DEFAULT 0");
        if (version > 0 && needsFailureBackfill) {
          // Historic attempts counted claims. A leased/succeeded row includes
          // the current or successful claim, which was not a business failure.
          db.prepare(`UPDATE evolution_jobs SET
            failure_count = MAX(0, attempts - CASE WHEN status IN ('leased', 'succeeded') THEN 1 ELSE 0 END),
            lease_count = MAX(0, attempts)`).run();
        }
      }
      if (tableExists(db, "embedding_retry_queue")) {
        const needsLeaseCountBackfill = !columnExists(db, "embedding_retry_queue", "lease_count");
        addColumnIfMissing(db, "embedding_retry_queue", "model_steps_json", "TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(model_steps_json))");
        addColumnIfMissing(db, "embedding_retry_queue", "blocked_reason", "TEXT");
        addColumnIfMissing(db, "embedding_retry_queue", "lease_token", "TEXT");
        addColumnIfMissing(db, "embedding_retry_queue", "lease_count", "INTEGER NOT NULL DEFAULT 0 CHECK (lease_count >= 0)");
        addColumnIfMissing(db, "embedding_retry_queue", "lease_recovery_count", "INTEGER NOT NULL DEFAULT 0 CHECK (lease_recovery_count >= 0)");
        if (version > 0 && version < 13 && needsLeaseCountBackfill) {
          // Historic attempts count failures, so they prove only a lower bound
          // on claims. An active/succeeded row proves one more claim. Previous
          // recoveries cannot be reconstructed and start at zero after upgrade.
          db.prepare(`UPDATE embedding_retry_queue SET lease_count = MAX(0, attempts)
            + CASE WHEN status IN ('in_progress', 'succeeded') THEN 1 ELSE 0 END`).run();
        }
      }
      // Rebuild only the parent table, with foreign keys disabled outside this
      // transaction. Preserve rowid: it is the tie-breaker for turn ordering.
      if (tableExists(db, "raw_turns") && (db.prepare("PRAGMA table_info(raw_turns)").all() as Array<{ name: string; notnull: number }>).some(c => c.name === "episode_id" && c.notnull)) {
        const create = statements.find(s => s.startsWith("CREATE TABLE IF NOT EXISTS raw_turns ("))!;
        db.exec(create.replace("IF NOT EXISTS raw_turns", "raw_turns_pending"));
        const columns = (db.prepare("PRAGMA table_info(raw_turns)").all() as Array<{ name: string }>).map(c => `"${c.name}"`).join(", ");
        db.exec(`INSERT INTO raw_turns_pending(rowid, ${columns}) SELECT rowid, ${columns} FROM raw_turns`);
        db.exec("DROP TABLE raw_turns");
        db.exec("ALTER TABLE raw_turns_pending RENAME TO raw_turns");
      }
      if (tableExists(db, "skill_trials") && (db.prepare("PRAGMA table_info(skill_trials)").all() as Array<{ name: string; notnull: number }>).some(c => c.name === "episode_id" && c.notnull)) {
        const create = statements.find(s => s.startsWith("CREATE TABLE IF NOT EXISTS skill_trials ("))!;
        db.exec(create.replace("IF NOT EXISTS skill_trials", "skill_trials_pending"));
        db.exec("INSERT INTO skill_trials_pending SELECT * FROM skill_trials ORDER BY rowid");
        db.exec("DROP TABLE skill_trials");
        db.exec("ALTER TABLE skill_trials_pending RENAME TO skill_trials");
      }
      for (const statement of statements) {
        db.prepare(statement).run();
      }
      // l3_items created by an earlier build of the new L3 lacks this column.
      addColumnIfMissing(db, "l3_items", "removed_evidence_at", "TEXT");
      installSkillSchema(db);
      installFieldReader(db);
      addColumnIfMissing(db, "field_request", "resume_group", "TEXT");
      addColumnIfMissing(db, "skill_display", "rule_version", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "skill_display", "repair_pending", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "skill_display", "fallback_label", "TEXT");
      addColumnIfMissing(db, "skill_display", "work_rule", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing(db, "skill_display", "issues_json", "TEXT");
      addColumnIfMissing(db, "skill_display", "generation_json", "TEXT");
      addColumnIfMissing(db, "skill_display", "failure_id", "TEXT");
      db.exec('CREATE TRIGGER IF NOT EXISTS skill_panel_learning AFTER UPDATE OF work_rule,failure_id ON skill_display ' +
        'WHEN OLD.work_rule IS NOT NEW.work_rule OR OLD.failure_id IS NOT NEW.failure_id ' +
        "BEGIN INSERT INTO skill_panel_changes(instance_id,kind) VALUES(NEW.instance_id,'card') " +
        'ON CONFLICT(instance_id,kind) DO UPDATE SET seq=excluded.seq; END;');
      db.exec('CREATE TRIGGER IF NOT EXISTS skill_panel_rules AFTER UPDATE OF rule_version,fallback_label ON skill_display ' +
        'WHEN OLD.rule_version IS NOT NEW.rule_version OR OLD.fallback_label IS NOT NEW.fallback_label ' +
        "BEGIN INSERT INTO skill_panel_changes(instance_id,kind) VALUES(NEW.instance_id,'card') " +
        'ON CONFLICT(instance_id,kind) DO UPDATE SET seq=excluded.seq; END;');
      installPanelSafetyTriggers(db);
      addColumnIfMissing(db, "skill_instances", "content_revision", "INTEGER NOT NULL DEFAULT 1");
      addColumnIfMissing(db, "skill_instances", "permission_revision", "INTEGER NOT NULL DEFAULT 1");
      // Remove derived data from the business file before installing the change journal.
      for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'panel_cache_*'").all() as Array<{name:string}>)
        db.exec(`DROP TRIGGER "${row.name.replaceAll('"', '""')}"`);
      for (const table of ["panel_cache_meta","panel_memory_dirty","panel_log_dirty","panel_metric_dirty","panel_visibility_dirty","panel_memory_facts","panel_memory_visibility","panel_log_facts","panel_log_refs","panel_log_metrics"])
        db.exec(`DROP TABLE IF EXISTS ${table}`);
      installSourceChanges(db);
      installFtsMappings(db);
      if (version > 0 && version < 5) {
        addColumnIfMissing(db, "recall_events", "query_id", "TEXT");
        addColumnIfMissing(db, "recall_events", "user_memory_candidate_ids_json", "TEXT NOT NULL DEFAULT '[]'");
        addColumnIfMissing(db, "recall_events", "l1_candidate_ids_json", "TEXT NOT NULL DEFAULT '[]'");
        addColumnIfMissing(db, "recall_events", "merged_source_turn_ids_json", "TEXT NOT NULL DEFAULT '[]'");
        addColumnIfMissing(db, "recall_events", "member_memory_ids_by_source_turn_id_json", "TEXT NOT NULL DEFAULT '{}'");
      }
      // Also install on current-schema reopen, after legacy query_id columns exist.
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_recall_events_query_created
        ON recall_events (query_id, created_at DESC)`).run();
      db.prepare(
        `CREATE UNIQUE INDEX IF NOT EXISTS uq_evolution_jobs_active_dedupe
         ON evolution_jobs (dedupe_key)
         WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'leased', 'failed')`
      ).run();

      installQueueSchedulingSchema(db);
      // Only unresolved turns participate in the ordering probe. Never walk completed
      // sessions or parse every historical payload while previewing a candidate.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_pending_turn_order ON raw_turns(session_id, created_at)
        WHERE deleted_at IS NULL AND redacted_at IS NULL
        AND json_extract(message_payload_json, '$.episode_assignment.status') IN ('pending', 'selected', 'applying');
        CREATE INDEX IF NOT EXISTS idx_active_turn_judgments ON evolution_jobs(session_id, CAST(json_extract(payload_json, '$.turnAt') AS TEXT))
        WHERE job_type = 'trace_summary' AND status IN ('queued', 'leased', 'failed')
          AND COALESCE(json_extract(payload_json, '$.turnJudge'), 0) = 1;
        CREATE INDEX IF NOT EXISTS idx_active_scope_predecessors ON evolution_jobs(job_type, scope_key, scope_seq)
        WHERE status IN ('queued', 'leased', 'failed') AND scope_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_turn_judge_history ON evolution_jobs(json_extract(payload_json,'$.rawTurnId'), created_at)
          WHERE job_type='trace_summary' AND json_extract(payload_json,'$.turnJudge')=1;
        CREATE INDEX IF NOT EXISTS idx_turn_recovery ON evolution_jobs(id)
          WHERE (job_type='episode_finalize' AND status='queued')
            OR (job_type IN ('episode_assignment','episode_finalize') AND status='dead_letter');
        CREATE INDEX IF NOT EXISTS idx_pending_observations ON evolution_jobs(id)
          WHERE job_type='observation_extract' AND status IN ('queued','failed');
        CREATE INDEX IF NOT EXISTS idx_observation_aggregates ON memories(user_id)
          WHERE memory_layer='L1' AND deleted_at IS NULL
            AND json_array_length(properties_json, '$.internal_info.external_evidence.parentSourceRecordIds')>0;
        CREATE INDEX IF NOT EXISTS idx_active_processing_repair ON memory_processing_state(memory_id)
          WHERE state IN ('summary_pending','summarizing','embedding_pending','embedding');
        CREATE INDEX IF NOT EXISTS idx_failed_extractions ON memory_processing_state(memory_id)
          WHERE stage='summary' AND state='failed' AND error_code='invalid_model_request';
        CREATE INDEX IF NOT EXISTS idx_credit_waiting ON evolution_jobs(id) WHERE status='queued'
          AND json_extract(payload_json, '$.creditState') = 'PAUSED_CREDIT';`);

      // This boundary belongs to the Memory database and is shared by Hook and scanners.
      db.prepare(`INSERT INTO runtime_kv (key, value_json, updated_at)
        VALUES ('source_turn_capture_activated_at', ?, ?)
        ON CONFLICT(key) DO NOTHING`).run(JSON.stringify(now), now);

      if (hasMemories && version > 0 && version < 5) {
        backfillMemoryProcessingState(db, now);
        removeLegacyProcessingMetadata(db);
      }
      if (hasMemories && version > 0 && version < 6) {
        migrateLegacyWorldModels(db, now);
        backfillLegacyAdapterHostSessionKeys(db, now);
      }
      if (hasMemories && version > 0 && version < 7) {
        backfillMemoryCaptureClaims(db);
      }

      db.prepare(
        `INSERT INTO schema_migrations (id, version, applied_at, checksum)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           applied_at = excluded.applied_at,
           checksum = excluded.checksum`
      ).run(SCHEMA_MIGRATION_ID, SCHEMA_VERSION, now, checksum);
    })();
  } finally {
    db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  }
}

function backfillMemoryCaptureClaims(db: Database.Database): void {
  const rows = db.prepare(
    `SELECT raw_turns.user_id,
            sessions.source,
            raw_turns.user_text,
            raw_turns.assistant_text,
            raw_turns.created_at,
            memories.id AS primary_memory_id
     FROM raw_turns
     INNER JOIN sessions ON sessions.id = raw_turns.session_id
     INNER JOIN memories ON memories.id = (
       SELECT candidate.id
       FROM memories AS candidate
       WHERE candidate.memory_layer = 'L1'
         AND candidate.deleted_at IS NULL
         AND COALESCE(
           json_extract(candidate.properties_json, '$.internal_info.raw_turn_id'),
           json_extract(candidate.info_json, '$.raw_turn_id')
         ) = raw_turns.id
       ORDER BY COALESCE(
                  json_extract(candidate.properties_json, '$.internal_info.step_index'),
                  0
                ) ASC,
                candidate.created_at ASC,
                candidate.id ASC
       LIMIT 1
     )
     WHERE raw_turns.deleted_at IS NULL
       AND raw_turns.user_text IS NOT NULL
       AND raw_turns.assistant_text IS NOT NULL
     ORDER BY raw_turns.created_at ASC, raw_turns.id ASC`
  ).all() as Array<{
    user_id: string;
    source: string;
    user_text: string;
    assistant_text: string;
    created_at: string;
    primary_memory_id: string;
  }>;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO memory_capture_claims (
       user_id, source, qa_hash, primary_memory_id, captured_by, created_at
     ) VALUES (?, ?, ?, ?, 'turn_complete', ?)`
  );
  for (const row of rows) {
    insert.run(
      row.user_id,
      normalizeMemoryCaptureSource(row.source),
      memoryCaptureQaHash(row.user_text, row.assistant_text),
      row.primary_memory_id,
      row.created_at
    );
  }
}

function migrateLegacyWorldModels(db: Database.Database, now: string): void {
  db.prepare(
    `UPDATE evolution_jobs
     SET status = 'dead_letter',
         leased_until = NULL,
         last_error = 'replaced_by_l3_world_model_v1',
         updated_at = ?
     WHERE job_type = 'l3_abstraction'
       AND status IN ('queued', 'leased', 'failed')`
  ).run(now);

  db.prepare(
    `UPDATE memories
     SET status = 'archived',
         properties_json = json_set(properties_json, '$.status', 'archived'),
         updated_at = ?
     WHERE memory_layer = 'L3'
       AND (
         json_extract(properties_json, '$.internal_info.source') = 'worker.l3_abstraction.v7'
         OR json_extract(properties_json, '$.internal_info.plugin_algorithm') = 'l3.abstraction.v7'
       )`
  ).run(now);
}

function backfillLegacyAdapterHostSessionKeys(db: Database.Database, now: string): void {
  db.prepare(
    `UPDATE sessions AS candidate
     SET host_session_key = candidate.id,
         updated_at = ?
     WHERE candidate.status = 'open'
       AND candidate.host_session_key IS NULL
       AND (
         (candidate.source = 'codex' AND substr(candidate.id, 1, length('codex-memory-')) = 'codex-memory-')
         OR (candidate.source = 'cursor' AND substr(candidate.id, 1, length('cursor-memory-')) = 'cursor-memory-')
         OR (candidate.source = 'claude_code' AND substr(candidate.id, 1, length('claude_code-memory-')) = 'claude_code-memory-')
         OR (candidate.source = 'opencode' AND substr(candidate.id, 1, length('opencode-memory-')) = 'opencode-memory-')
         OR (candidate.source = 'openclaw' AND substr(candidate.id, 1, length('openclaw-memory-')) = 'openclaw-memory-')
         OR (candidate.source = 'hermes' AND substr(candidate.id, 1, length('hermes-memory-')) = 'hermes-memory-')
         OR (candidate.source = 'deepseek_harness' AND substr(candidate.id, 1, length('deepseek-harness-')) = 'deepseek-harness-')
       )
       AND NOT EXISTS (
         SELECT 1
         FROM sessions AS existing
         WHERE existing.id != candidate.id
           AND existing.status = 'open'
           AND existing.user_id = candidate.user_id
           AND existing.source = candidate.source
           AND existing.profile_id = candidate.profile_id
           AND existing.host_session_key = candidate.id
       )`
  ).run(now);
}

function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  definition: string
): void {
  if (!columnExists(db, table, column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  }
}

function currentSchemaVersion(db: Database.Database): number {
  if (!tableExists(db, "schema_migrations")) return 0;
  return Number((db.prepare(
    `SELECT MAX(version) AS version FROM schema_migrations`
  ).get() as { version?: number } | undefined)?.version ?? 0);
}

function columnExists(db: Database.Database, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .some((item) => item.name === column);
}

function backfillMemoryProcessingState(db: Database.Database, now: string): void {
  db.prepare(
    `INSERT INTO memory_processing_state (
       memory_id, state, stage, active_job_id, attempt_count, manual_retry_count,
       retry_action, error_code, error_message, failed_at, updated_at
     )
     SELECT
       memories.id,
       CASE
         WHEN EXISTS (
           SELECT 1 FROM memory_vector_entries
           WHERE memory_id = memories.id AND vector_field = 'vec_summary'
         ) THEN 'ready'
         WHEN COALESCE(latest_job.status, '') = 'dead_letter'
           OR COALESCE(latest_retry.status, '') = 'failed' THEN 'failed'
         WHEN COALESCE(latest_job.job_type, '') IN ('trace_summary', 'import_summary')
           THEN 'summary_pending'
         WHEN TRIM(COALESCE(
           json_extract(properties_json, '$.internal_info.trace.summary'),
           json_extract(info_json, '$.summary'),
           json_extract(properties_json, '$.internal_info.summary'),
           ''
         )) = '' THEN 'summary_pending'
         WHEN LOWER(TRIM(COALESCE(
           json_extract(properties_json, '$.internal_info.trace.summary'),
           json_extract(info_json, '$.summary'),
           json_extract(properties_json, '$.internal_info.summary'),
           ''
         ))) IN ('user', 'assistant', 'system', 'tool', 'developer', '摘要排队中', '摘要整理中', '摘要总结中')
           THEN 'summary_pending'
         ELSE 'embedding_pending'
       END,
       CASE
         WHEN EXISTS (
           SELECT 1 FROM memory_vector_entries
           WHERE memory_id = memories.id AND vector_field = 'vec_summary'
         ) THEN NULL
         WHEN COALESCE(latest_job.job_type, '') IN ('trace_summary', 'import_summary') THEN 'summary'
         WHEN COALESCE(latest_job.job_type, '') = 'embedding'
           OR COALESCE(latest_retry.status, '') = 'failed' THEN 'embedding'
         WHEN TRIM(COALESCE(
           json_extract(properties_json, '$.internal_info.trace.summary'),
           json_extract(info_json, '$.summary'),
           json_extract(properties_json, '$.internal_info.summary'),
           ''
         )) = '' THEN 'summary'
         WHEN LOWER(TRIM(COALESCE(
           json_extract(properties_json, '$.internal_info.trace.summary'),
           json_extract(info_json, '$.summary'),
           json_extract(properties_json, '$.internal_info.summary'),
           ''
         ))) IN ('user', 'assistant', 'system', 'tool', 'developer', '摘要排队中', '摘要整理中', '摘要总结中')
           THEN 'summary'
         ELSE 'embedding'
       END,
       NULL,
       MAX(COALESCE(latest_job.attempts, 0), COALESCE(latest_retry.attempts, 0)),
       0,
       'retry',
       CASE
         WHEN COALESCE(latest_job.status, '') = 'dead_letter' THEN 'processing_failed'
         WHEN COALESCE(latest_retry.status, '') = 'failed' THEN 'embedding_failed'
         ELSE NULL
       END,
       COALESCE(latest_job.last_error, latest_retry.last_error),
       CASE
         WHEN COALESCE(latest_job.status, '') = 'dead_letter' THEN latest_job.updated_at
         WHEN COALESCE(latest_retry.status, '') = 'failed'
           THEN datetime(latest_retry.updated_at / 1000, 'unixepoch')
         ELSE NULL
       END,
       ?
     FROM memories
     LEFT JOIN evolution_jobs AS latest_job ON latest_job.id = (
       SELECT id FROM evolution_jobs
       WHERE target_memory_id = memories.id
         AND job_type IN ('trace_summary', 'import_summary', 'embedding')
       ORDER BY updated_at DESC, rowid DESC LIMIT 1
     )
     LEFT JOIN embedding_retry_queue AS latest_retry ON latest_retry.id = (
       SELECT id FROM embedding_retry_queue
       WHERE target_kind = 'trace' AND target_id = memories.id
         AND vector_field = 'vec_summary'
       ORDER BY updated_at DESC, rowid DESC LIMIT 1
     )
     WHERE memories.deleted_at IS NULL
       AND memories.status != 'deleted'
       AND memories.memory_layer = 'L1'
       AND json_extract(properties_json, '$.internal_info.memory_kind') = 'trace'
     ON CONFLICT(memory_id) DO NOTHING`
  ).run(now);

  db.prepare(
    `DELETE FROM evolution_jobs
     WHERE job_type IN ('trace_summary', 'import_summary', 'embedding')
       AND target_memory_id IN (SELECT memory_id FROM memory_processing_state)`
  ).run();
  db.prepare(
    `DELETE FROM embedding_retry_queue
     WHERE target_kind = 'trace'
       AND target_id IN (SELECT memory_id FROM memory_processing_state)`
  ).run();
}

function removeLegacyProcessingMetadata(db: Database.Database): void {
  const rows = db.prepare(
    `SELECT id, tags_json, info_json, properties_json, memory_value, status, deleted_at
     FROM memories
     WHERE memory_layer = 'L1'
       AND json_extract(properties_json, '$.internal_info.memory_kind') = 'trace'`
  ).all() as Array<{
    id: string;
    tags_json: string;
    info_json: string;
    properties_json: string;
    memory_value: string;
    status: string;
    deleted_at: string | null;
  }>;

  for (const row of rows) {
    const tags = stripProcessingTags(parseJsonArray(row.tags_json));
    const info = parseJsonObject(row.info_json);
    const properties = parseJsonObject(row.properties_json);
    delete info.import_pipeline;
    if (Array.isArray(info.tags)) info.tags = stripProcessingTags(info.tags);
    if (Array.isArray(properties.tags)) properties.tags = stripProcessingTags(properties.tags);
    const publicInfo = isRecord(properties.info) ? properties.info : undefined;
    if (publicInfo) {
      delete publicInfo.import_pipeline;
      if (Array.isArray(publicInfo.tags)) publicInfo.tags = stripProcessingTags(publicInfo.tags);
    }
    const internalInfo = isRecord(properties.internal_info) ? properties.internal_info : undefined;
    if (internalInfo) delete internalInfo.import_pipeline;

    db.prepare(
      `UPDATE memories SET tags_json = ?, info_json = ?, properties_json = ? WHERE id = ?`
    ).run(JSON.stringify(tags), JSON.stringify(info), JSON.stringify(properties), row.id);
    writeFts(db,"memories",row.id,!row.deleted_at && row.status !== "deleted"
      ? [row.id,row.memory_value,tags.join(" ")] : undefined);
  }
}

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function stripProcessingTags(values: unknown[]): string[] {
  return [...new Set(values
    .filter((value): value is string => typeof value === "string")
    .filter((value) => !PROCESSING_TAGS.has(value)))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table));
}

export function getSchemaVersion(db: Database.Database): {
  version: number;
  lastMigrationId?: string;
} {
  const row = db
    .prepare(
      `SELECT id, version
       FROM schema_migrations
       ORDER BY version DESC
       LIMIT 1`
    )
    .get() as { id: string; version: number } | undefined;

  return {
    version: row?.version ?? 0,
    lastMigrationId: row?.id
  };
}
