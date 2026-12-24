import type Database from "better-sqlite3";

/** Derived display data is disposable on downgrade. The business record and its import key are untouched. */
export function installSkillSchema(db: Database.Database) {
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE name='skill_instances'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_instances (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL, installation TEXT NOT NULL,
      current_id TEXT UNIQUE, group_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
      visible INTEGER NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      content_language TEXT, source_version TEXT, UNIQUE(owner,source,installation)
    );
    CREATE INDEX IF NOT EXISTS skill_visible ON skill_instances(visible,group_id,updated_at DESC);
    CREATE INDEX IF NOT EXISTS skill_display_binding ON evolution_jobs(scope_key)
      WHERE job_type='skill_display';
    CREATE INDEX IF NOT EXISTS skill_display_queue ON evolution_jobs(user_id)
      WHERE job_type='skill_display' AND status IN ('queued','failed');
    CREATE TABLE IF NOT EXISTS skill_versions (
      record_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES skill_instances(id) ON DELETE CASCADE,
      readable INTEGER NOT NULL, source_version TEXT, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS skill_history ON skill_versions(instance_id,readable,updated_at DESC);
    CREATE TABLE IF NOT EXISTS skill_derived_names (
      instance_id TEXT PRIMARY KEY REFERENCES skill_instances(id) ON DELETE CASCADE,
      copy_key TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_defaults (
      group_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES skill_instances(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS skill_display (
      instance_id TEXT PRIMARY KEY REFERENCES skill_instances(id) ON DELETE CASCADE,
      title TEXT NOT NULL, description TEXT NOT NULL, current_content_hash TEXT NOT NULL, display_source_hash TEXT,
      display_source TEXT NOT NULL, display_status TEXT NOT NULL, schema_version INTEGER NOT NULL,
      generated_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER, lease TEXT
    );
    CREATE INDEX IF NOT EXISTS skill_due ON skill_display(due) WHERE due IS NOT NULL;
    CREATE TABLE IF NOT EXISTS skill_guide_upgrade (
      instance_id TEXT PRIMARY KEY REFERENCES skill_instances(id) ON DELETE CASCADE,
      original_id TEXT NOT NULL UNIQUE, original_body TEXT, source_hash TEXT NOT NULL, due INTEGER, lease TEXT
    );
    CREATE TABLE IF NOT EXISTS skill_display_baseline (
      instance_id TEXT PRIMARY KEY REFERENCES skill_instances(id) ON DELETE CASCADE, schema_version INTEGER NOT NULL,
      title TEXT NOT NULL, description TEXT NOT NULL, trigger_context TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skill_display_legacy (
      instance_id TEXT PRIMARY KEY REFERENCES skill_instances(id) ON DELETE CASCADE,
      source_hash TEXT, rule_version INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
      display_source TEXT NOT NULL, generated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS skill_display_retries (
      request_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES skill_instances(id) ON DELETE CASCADE,
      failure_id TEXT NOT NULL, binding TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE,
      hold_id TEXT, created_at INTEGER NOT NULL, UNIQUE(instance_id,binding)
    );
    CREATE TABLE IF NOT EXISTS skill_dirty (id TEXT PRIMARY KEY);
    -- Only the latest change of each kind per instance is needed. Readers see
    -- the revision and the matching projection together after commit.
    CREATE TABLE IF NOT EXISTS skill_panel_changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT NOT NULL REFERENCES skill_instances(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, UNIQUE(instance_id,kind)
    );
    CREATE TRIGGER IF NOT EXISTS skill_panel_insert AFTER INSERT ON skill_display
      BEGIN INSERT INTO skill_panel_changes(instance_id,kind) VALUES(NEW.instance_id,'members')
        ON CONFLICT(instance_id,kind) DO UPDATE SET seq=excluded.seq; END;
    CREATE TRIGGER IF NOT EXISTS skill_panel_default AFTER INSERT ON skill_defaults
      BEGIN INSERT INTO skill_panel_changes(instance_id,kind) VALUES(NEW.instance_id,'members')
        ON CONFLICT(instance_id,kind) DO UPDATE SET seq=excluded.seq; END;
    CREATE TRIGGER IF NOT EXISTS skill_panel_update AFTER UPDATE ON skill_instances
      WHEN OLD.group_id IS NOT NEW.group_id OR OLD.name IS NOT NEW.name OR OLD.updated_at IS NOT NEW.updated_at
        OR OLD.current_id IS NOT NEW.current_id OR OLD.status IS NOT NEW.status OR OLD.source_version IS NOT NEW.source_version
      BEGIN INSERT INTO skill_panel_changes(instance_id,kind) VALUES(NEW.id,
        CASE WHEN OLD.group_id IS NOT NEW.group_id OR OLD.updated_at IS NOT NEW.updated_at
          THEN 'members' ELSE 'card' END)
        ON CONFLICT(instance_id,kind) DO UPDATE SET seq=excluded.seq; END;
    CREATE TRIGGER IF NOT EXISTS skill_panel_display AFTER UPDATE ON skill_display
      WHEN OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description OR OLD.display_status IS NOT NEW.display_status
      BEGIN INSERT INTO skill_panel_changes(instance_id,kind) VALUES(NEW.instance_id,'card')
        ON CONFLICT(instance_id,kind) DO UPDATE SET seq=excluded.seq; END;
    CREATE TRIGGER IF NOT EXISTS skill_mark_insert AFTER INSERT ON memories WHEN NEW.memory_layer='Skill'
      BEGIN INSERT INTO skill_dirty VALUES(NEW.id) ON CONFLICT DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS skill_mark_update AFTER UPDATE ON memories WHEN OLD.memory_layer='Skill' OR NEW.memory_layer='Skill'
      BEGIN INSERT INTO skill_dirty VALUES(NEW.id) ON CONFLICT DO NOTHING; END;
    CREATE TRIGGER IF NOT EXISTS skill_mark_delete AFTER DELETE ON memories WHEN OLD.memory_layer='Skill'
      BEGIN INSERT INTO skill_dirty VALUES(OLD.id) ON CONFLICT DO NOTHING; END;
  `);
  if (fresh) db.exec("INSERT OR IGNORE INTO skill_dirty SELECT id FROM memories WHERE memory_layer='Skill'");
}
