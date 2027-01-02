import type Database from "better-sqlite3";

// Derived data is device-local. Never include project paths, prompts or model results
// in portable bundles. Reset these tables with the rest of the local library.
export const fieldReaderTables = [
  "field_source",
  "field_scope",
  "field_entry",
  "field_request",
  "field_profile",
  "field_location",
  "field_metadata",
  "field_forgotten",
  "field_registry"
] as const;

export function installFieldReader(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS field_registry(
      owner TEXT PRIMARY KEY, projects TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS field_source(
      session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      agent TEXT NOT NULL, native TEXT NOT NULL, parent TEXT, title TEXT, cwd TEXT,
      scope TEXT, basis TEXT NOT NULL, roots TEXT NOT NULL, workspace TEXT, observed TEXT
    );
    CREATE INDEX IF NOT EXISTS field_source_by_scope ON field_source(scope,session);
    CREATE INDEX IF NOT EXISTS field_source_by_parent ON field_source(agent,parent);
    CREATE TABLE IF NOT EXISTS field_scope(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, machine TEXT NOT NULL, kind TEXT NOT NULL,
      name TEXT NOT NULL, roots TEXT NOT NULL, native TEXT, agent TEXT,
      historical INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS field_entry(
      item TEXT PRIMARY KEY REFERENCES l3_items(id) ON DELETE CASCADE,
      scope TEXT, prior TEXT, reason TEXT, sources TEXT NOT NULL, fingerprint TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS field_entry_by_scope ON field_entry(scope);
    CREATE TABLE IF NOT EXISTS field_forgotten(
      unit TEXT REFERENCES l3_units(unit_key) ON DELETE CASCADE, kind TEXT, digest TEXT, removed TEXT NOT NULL,
      PRIMARY KEY(unit,kind,digest)
    );
    CREATE TABLE IF NOT EXISTS field_request(
      target TEXT NOT NULL, fingerprint TEXT NOT NULL, owner TEXT NOT NULL, scope TEXT NOT NULL,
      op TEXT NOT NULL, version TEXT NOT NULL, first_ms INTEGER NOT NULL, changed_ms INTEGER NOT NULL,
      due_ms INTEGER NOT NULL, sent_ms INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL, result TEXT, evidence TEXT, job TEXT, resume_group TEXT,
      PRIMARY KEY(target,fingerprint)
    );
    CREATE INDEX IF NOT EXISTS field_request_by_state ON field_request(state,due_ms,scope);
    CREATE INDEX IF NOT EXISTS field_request_by_job ON field_request(job);
    CREATE TABLE IF NOT EXISTS field_location(
      owner TEXT, machine TEXT, path TEXT, unit TEXT REFERENCES l3_units(unit_key) ON DELETE CASCADE,
      PRIMARY KEY(owner,machine,path)
    );
    CREATE TABLE IF NOT EXISTS field_profile(
      unit TEXT PRIMARY KEY REFERENCES l3_units(unit_key) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0, state TEXT, job TEXT, pending TEXT, result TEXT
    );
    CREATE TABLE IF NOT EXISTS field_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS field_remove_entry AFTER UPDATE OF status ON l3_items
      WHEN NEW.status='inactive' BEGIN
        DELETE FROM field_entry WHERE item=NEW.id;
        DELETE FROM field_request WHERE target=NEW.id AND op='card';
      END;
    CREATE TRIGGER IF NOT EXISTS field_drop_card AFTER DELETE ON l3_items BEGIN
      DELETE FROM field_request WHERE target=OLD.id AND op='card';
    END;
  `);
}
