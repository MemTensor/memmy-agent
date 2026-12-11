ALTER TABLE project_memory_submissions ADD COLUMN linked_conversation TEXT;

CREATE INDEX project_memory_linked_queue
  ON project_memory_submissions(account, project, linked_conversation)
  WHERE request IS NOT NULL AND linked_conversation IS NOT NULL;
