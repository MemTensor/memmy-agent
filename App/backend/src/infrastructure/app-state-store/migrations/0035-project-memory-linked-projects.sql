CREATE TABLE project_memory_linked_projects (
  account TEXT NOT NULL,
  project TEXT NOT NULL,
  selection TEXT NOT NULL,
  checkpoints TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(account, project)
);

CREATE TRIGGER project_memory_linked_account_changed AFTER UPDATE OF active_uuid ON app_settings
WHEN OLD.active_uuid IS NOT NEW.active_uuid BEGIN
  UPDATE project_memory_linked_projects SET checkpoints='{}' WHERE account=OLD.active_uuid;
END;
