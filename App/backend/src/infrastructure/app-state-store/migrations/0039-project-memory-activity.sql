-- Account-scoped call metadata only. No prompts, responses, credentials or recalled bodies.
CREATE TABLE project_memory_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, operation TEXT NOT NULL,
  source TEXT NOT NULL, tool TEXT NOT NULL, conversation TEXT NOT NULL, projects TEXT NOT NULL,
  status TEXT NOT NULL, count INTEGER NOT NULL, duration INTEGER NOT NULL, called_at TEXT,
  UNIQUE(account, operation)
);
CREATE INDEX project_memory_activity_order ON project_memory_activity(account, called_at DESC, id DESC);

-- Imported receipts have no timestamp. Leave it unknown and never resubmit to reconstruct it.
INSERT INTO project_memory_activity(account,operation,source,tool,conversation,projects,status,count,duration)
SELECT account, 'add:' || submission || ':' || project, substr(linked_conversation,1,instr(linked_conversation,':')-1),
       'memory_add', linked_conversation, json_array(project), 'accepted', 1, 0
FROM (
  SELECT account,submission,project,linked_conversation, row_number() OVER (PARTITION BY account ORDER BY rowid DESC) AS rank
  FROM project_memory_submissions
  WHERE instr(linked_conversation, ':')>1 AND json_valid(result)
    AND (length(json_extract(result,'$.task_id'))>0 OR json_extract(result,'$.status') IN ('running','completed'))
) WHERE rank<=10000 ORDER BY rank DESC
ON CONFLICT DO NOTHING;
