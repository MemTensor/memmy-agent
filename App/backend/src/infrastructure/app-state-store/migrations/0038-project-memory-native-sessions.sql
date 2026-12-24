-- Memory v2 allocates its own session id. Keep the host thread identity local
-- so sidebar moves can be resolved without changing pinned launch folders.
ALTER TABLE project_memory_sessions ADD COLUMN native_conversation TEXT;
ALTER TABLE project_memory_sessions ADD COLUMN native_folder TEXT;
CREATE INDEX project_memory_native_sessions ON project_memory_sessions(account, source, native_conversation);
ALTER TABLE project_memory_linked_projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
