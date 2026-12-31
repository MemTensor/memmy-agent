import { mkdir } from "node:fs/promises";
import { rmSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import Database from "better-sqlite3";
import { cachedStatement } from "../storage/cached-statement.js";
import { hasStagedSourceTurn, sourceTurnFromMessages } from "@memmy/agent-source-core";
import type { ConversationCheckpoint, ConversationMessage, MessageCursor, PreparedConversation, PreparedTurn, ScanSourceState, ScanStore, ScanStoredResult } from "@memmy/agent-source-core";

const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
/** Skill import results are keyed "skills" or "skill:<path or id>". */
const SKILL_RESULT = "(conversation_id = 'skills' OR conversation_id LIKE 'skill:%')";

/** Undefined denotes a legacy job which did not retain the request mode. */
export function readScanRequestedMode(db: InstanceType<typeof Database>): "initial_subset" | "incremental" | "full" | null | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scan_options'").get()) return undefined;
  const row = db.prepare("SELECT value FROM scan_options WHERE key='requested_mode'").get() as { value: string } | undefined;
  return row?.value === "auto" ? null : row?.value === "full" || row?.value === "incremental" || row?.value === "initial_subset" ? row.value : undefined;
}

export interface MemoryScanJobMeta { jobId: string; sourceId: string; mode: string; phase: string; createdAt: string; updatedAt: string; error?: string; attemptId?: string; attemptStartedAt?: string; completion?: string; }
export interface MemoryAgentSourceScanStore extends ScanStore { readonly path: string;
  savePreparedBatch(turns: readonly PreparedTurn[], conversations: readonly PreparedConversation[]): void;
  requestedMode(): "initial_subset" | "incremental" | "full" | null | undefined;
  saveProgress(value: string): void;
  saveRequestedMode(mode: "initial_subset" | "incremental" | "full" | null): void;
  beginSessionFile(): void;
  finishSessionFile(keep: boolean): void;
  beginAttempt(attemptId: string, startedAt?: string): void;
  resolveItem(sourceId: string, conversationId: string, itemKey: string): void;
  /** Skills are re-read in full by every scan, so their earlier errors are cleared first. */
  resolveSkillErrors(sourceId: string): void;
  /** End a confirmed missing source's directory retry without advancing its sync progress. */
  retireMissingSource(sourceId: string, scanDirectories: readonly string[]): void;
  /** Unresolved errors of conversations, leaving out skill import errors. */
  conversationErrorCount(sourceId: string): number;
  saveResult(result: ScanStoredResult & { itemKey?: string }): void;
  checkpointPage(sourceId: string, afterConversationId?: string): ConversationCheckpoint[];
  unresolvedSourceIds(): string[];
  unfinishedSourceIds(): string[];
  errorDetails(sourceId: string): Array<{ conversationId: string; reason: string }>;
  resultSummary(sourceId: string): { conversations: number; memories: number; errors: number };
  setWaitForProcessing(): void;
  waitForProcessing(): boolean;
  saveImportMemory(sourceId: string, memoryId: string): void;
  importMemoryPages(sourceId: string): Iterable<string[]>;
  importMemoryCount(sourceId: string): number; saveMeta(meta: MemoryScanJobMeta): void; getMeta(): MemoryScanJobMeta | null; remove(): void; }

export async function openMemoryAgentSourceScanStore(path: string, job: MemoryScanJobMeta): Promise<MemoryAgentSourceScanStore> {
  await mkdir(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`CREATE TABLE IF NOT EXISTS scan_meta (id INTEGER PRIMARY KEY CHECK(id=1), job_id TEXT NOT NULL, source_id TEXT NOT NULL, mode TEXT NOT NULL, phase TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT);
    CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL);
    INSERT INTO schema_meta(version) SELECT 3 WHERE NOT EXISTS (SELECT 1 FROM schema_meta);`);
  db.exec("CREATE TABLE IF NOT EXISTS scan_import_memories (source_id TEXT NOT NULL, memory_id TEXT NOT NULL, PRIMARY KEY(source_id, memory_id))");
  db.exec("CREATE TABLE IF NOT EXISTS scan_options (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  recoverPartialStagedMigration(db);
  db.exec(`CREATE TABLE IF NOT EXISTS staged_messages (job_id TEXT NOT NULL, source_id TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, workspace_path TEXT, git_root TEXT, raw_meta_json TEXT NOT NULL, ordinal INTEGER NOT NULL, PRIMARY KEY(job_id,source_id,conversation_id,message_id));
    CREATE TABLE IF NOT EXISTS scan_source_state (source_id TEXT PRIMARY KEY, mode TEXT NOT NULL, phase TEXT NOT NULL, message_count INTEGER NOT NULL DEFAULT 0, result_count INTEGER NOT NULL DEFAULT 0, error_count INTEGER NOT NULL DEFAULT 0, scan_started_at TEXT, watermarked_since TEXT, updated_at TEXT NOT NULL, error TEXT);
    CREATE TABLE IF NOT EXISTS scan_cursors (source_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, created_at TEXT NOT NULL, message_id TEXT NOT NULL, ordinal INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS checkpoints (source_id TEXT NOT NULL, conversation_id TEXT NOT NULL, last_message_id TEXT NOT NULL, last_created_at TEXT NOT NULL, content_hash TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(source_id,conversation_id));
    CREATE TABLE IF NOT EXISTS conversation_meta (source_id TEXT NOT NULL, conversation_id TEXT NOT NULL, last_message_id TEXT NOT NULL, last_created_at TEXT NOT NULL, content_hash TEXT NOT NULL, selected INTEGER NOT NULL, PRIMARY KEY(source_id,conversation_id));
    CREATE TABLE IF NOT EXISTS turn_meta (source_id TEXT NOT NULL, conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, first_message_id TEXT NOT NULL, first_created_at TEXT NOT NULL, last_message_id TEXT NOT NULL, last_created_at TEXT NOT NULL, selected INTEGER NOT NULL, PRIMARY KEY(source_id,conversation_id,turn_id));
    CREATE INDEX IF NOT EXISTS turn_selection_order ON turn_meta(first_created_at DESC,source_id,conversation_id,first_message_id,turn_id);
    CREATE TABLE IF NOT EXISTS scan_results (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, conversation_id TEXT NOT NULL, memory_id TEXT, error TEXT);
    CREATE INDEX IF NOT EXISTS scan_result_identity ON scan_results(source_id,conversation_id,memory_id,error);`);
  migrateStagedMessagesPrimaryKey(db);
  backfillEmptyStagedJobId(db, job.jobId);
  db.exec("CREATE INDEX IF NOT EXISTS staged_order ON staged_messages(job_id,source_id,conversation_id,created_at,message_id,ordinal)");
  if (!db.prepare("SELECT 1 FROM scan_meta WHERE id=1").get()) db.prepare("INSERT INTO scan_meta(id,job_id,source_id,mode,phase,created_at,updated_at,error) VALUES(1,@jobId,@sourceId,@mode,@phase,@createdAt,@updatedAt,@error)").run({ ...job, error: job.error ?? null });
  // Additive migration: retain historical failures while exposing only unresolved results.
  for (const [table, column, definition] of [
    ["scan_meta", "attempt_id", "TEXT"], ["scan_meta", "attempt_started_at", "TEXT"], ["scan_meta", "completion", "TEXT"],
    ["scan_results", "attempt_id", "TEXT"], ["scan_results", "item_key", "TEXT NOT NULL DEFAULT 'legacy'"],
    ["scan_results", "active", "INTEGER NOT NULL DEFAULT 1"]
  ] as const) {
    if (!scanTableHasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
  db.prepare("UPDATE scan_meta SET attempt_id=? WHERE attempt_id IS NULL").run(`${job.jobId}:legacy`);
  db.prepare("UPDATE scan_results SET attempt_id=(SELECT attempt_id FROM scan_meta) WHERE attempt_id IS NULL").run();
  db.exec("UPDATE schema_meta SET version=4 WHERE version<4");
  db.exec("CREATE INDEX IF NOT EXISTS scan_active_item ON scan_results(source_id,conversation_id,item_key,active)");
  let attemptId = (db.prepare("SELECT attempt_id FROM scan_meta").get() as { attempt_id: string }).attempt_id;
  let sessionFileOrdinal: number | undefined;
  let ordinal = Number((db.prepare("SELECT COALESCE(MAX(ordinal),-1) AS value FROM staged_messages WHERE job_id=?").get(job.jobId) as { value: number }).value) + 1;
  const insert = db.prepare("INSERT OR IGNORE INTO staged_messages(job_id,source_id,conversation_id,message_id,role,content,created_at,workspace_path,git_root,raw_meta_json,ordinal) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const refreshStaged = db.prepare(`UPDATE staged_messages
    SET role=?,content=?,created_at=?,workspace_path=?,git_root=?,raw_meta_json=?
    WHERE job_id=? AND source_id=? AND conversation_id=? AND message_id=?`);
  // One scan owns staged writes. Initialize from durable rows on reopen, then
  // count successful inserts instead of repeatedly walking the staged index.
  // Only the DSH reader emits complete snapshot membership. Keep this retry
  // cleanup scoped to DSH; other source refresh contracts remain unchanged.
  db.exec("CREATE INDEX IF NOT EXISTS staged_dsh_turn ON staged_messages(job_id,conversation_id,json_extract(raw_meta_json,'$.sourceTurnId')) WHERE source_id='deepseek_harness'");
  const removeStaleDshRows = db.prepare(`DELETE FROM staged_messages
    WHERE job_id=? AND source_id='deepseek_harness' AND conversation_id=?
      AND json_extract(raw_meta_json,'$.sourceTurnId')=?
      AND message_id NOT IN (SELECT value FROM json_each(?))`);
  let messageCounts: Map<string, number> | undefined;
  const counts = () => messageCounts ??= new Map(
    (db.prepare("SELECT source_id AS sourceId, COUNT(*) AS count FROM staged_messages WHERE job_id=? GROUP BY source_id").all(job.jobId) as Array<{ sourceId: string; count: number }>)
      .map((row) => [row.sourceId, Number(row.count)])
  );
  const store: MemoryAgentSourceScanStore = {
    path,
    savePreparedBatch: db.transaction((turns, conversations) => {
      for (const turn of turns) store.saveTurnMeta(turn);
      for (const conversation of conversations) store.saveConversationMeta(conversation);
    }),
    requestedMode() { return readScanRequestedMode(db); },
    saveProgress(value) { cachedStatement(db,"INSERT OR REPLACE INTO scan_options(key,value) VALUES('progress',?)").run(value); },
    saveRequestedMode(mode) { db.prepare("INSERT OR REPLACE INTO scan_options(key,value) VALUES('requested_mode',?)").run(mode ?? "auto"); },
    beginAttempt(id, startedAt) {
      // Invalidate old modes before detection can be interrupted on an automatic retry.
      if (store.getMeta()?.phase === "failed" && store.requestedMode() === null) {
        db.prepare("UPDATE scan_source_state SET mode='auto'").run();
      }
      attemptId = id;
      db.prepare("UPDATE scan_meta SET attempt_id=?, attempt_started_at=?, phase='stage', updated_at=?, completion=NULL, error=NULL").run(id, startedAt ?? new Date().toISOString(), new Date().toISOString());
    },
    resolveItem(sourceId, conversationId, itemKey) {
      cachedStatement(db, "UPDATE scan_results SET active=0 WHERE source_id=? AND conversation_id=? AND item_key=? AND error IS NOT NULL AND active=1").run(sourceId, conversationId, itemKey);
    },
    resolveSkillErrors(sourceId) {
      cachedStatement(db, `UPDATE scan_results SET active=0 WHERE source_id=? AND active=1 AND ${SKILL_RESULT}`).run(sourceId);
    },
    retireMissingSource: db.transaction((sourceId: string, scanDirectories: readonly string[]) => {
      if (!scanDirectories.length) return;
      const staged = cachedStatement(db, "SELECT 1 FROM staged_messages WHERE job_id=? AND source_id=? LIMIT 1");
      if (staged.get(job.jobId, sourceId)) return;

      // The reader also saves file, parsing and other failures. Match the exact
      // directory operation in the stored Node error, including its target.
      const errors = db.prepare<[string], { conversation_id: string; item_key: string; error: string }>(
        `SELECT conversation_id, item_key, error FROM scan_results
         WHERE source_id=? AND active=1 AND error IS NOT NULL`);
      let found = false;
      for (const row of errors.iterate(sourceId)) {
        if (row.conversation_id !== "scan" || row.item_key !== "reader") return;
        const directory = /^E[A-Z0-9_]+: [^,\r\n]+, (?:scandir|opendir) (['"])(.+)\1$/u.exec(row.error)?.[2];
        if (!directory || !isAbsolute(directory) || !scanDirectories.includes(directory)) return;
        found = true;
      }
      if (!found) return;

      store.resolveItem(sourceId, "scan", "reader");
      cachedStatement(db, `UPDATE scan_source_state SET phase='done', error=NULL, error_count=0,
        result_count=?, updated_at=? WHERE source_id=?`).run(store.resultCount(sourceId), new Date().toISOString(), sourceId);
    }),
    conversationErrorCount(sourceId) {
      return (db.prepare(`SELECT COUNT(*) AS count FROM scan_results WHERE source_id=? AND error IS NOT NULL AND active=1 AND NOT ${SKILL_RESULT}`).get(sourceId) as { count: number }).count;
    },
    stage(message) {
      const bytes = Buffer.byteLength(JSON.stringify(message));
      if (bytes > MAX_RECORD_BYTES) throw new Error(`scan record exceeds 64 MiB limit (${bytes} bytes)`);
      const rawMetaJson = JSON.stringify(message.rawMeta);
      const inserted = Number(insert.run(job.jobId, message.sourceId, message.conversationId, message.messageId, message.role, message.content, message.createdAt, message.workspacePath, message.gitRoot, rawMetaJson, ordinal++).changes) > 0;
      if (!inserted && hasStagedSourceTurn(message)) {
        // Retrying a staged turn can add native identity or completion evidence
        // to an existing message. Preserve its ordinal and the insertion count.
        refreshStaged.run(message.role, message.content, message.createdAt, message.workspacePath, message.gitRoot, rawMetaJson, job.jobId, message.sourceId, message.conversationId, message.messageId);
      }
      if (inserted && messageCounts) messageCounts.set(message.sourceId, (messageCounts.get(message.sourceId) ?? 0) + 1);
      const members = message.rawMeta.dshSnapshotMessageIds;
      if (message.sourceId === "deepseek_harness" && sourceTurnFromMessages([message])
        && Array.isArray(members) && members.length > 0
        && members.every(id => typeof id === "string" && id.length > 0) && members.includes(message.messageId)) {
        const removed = removeStaleDshRows.run(job.jobId, message.conversationId,
          message.rawMeta.sourceTurnId, JSON.stringify(members)).changes;
        if (removed) messageCounts = undefined;
      }
      return inserted;
    },
    stageBatch(messages) {
      const tx = db.transaction(() => { let count = 0; for (const message of messages) if (store.stage(message)) count += 1; return count; });
      try { return tx(); }
      catch (error) { messageCounts = undefined; throw error; }
    },
    beginSessionFile() {
      if (sessionFileOrdinal !== undefined) throw new Error("A session file is already being staged");
      db.exec("SAVEPOINT scan_session_file");
      sessionFileOrdinal = ordinal;
    },
    finishSessionFile(keep) {
      if (sessionFileOrdinal === undefined) throw new Error("No session file is being staged");
      if (keep) {
        db.exec("RELEASE scan_session_file");
      } else {
        try {
          if (db.inTransaction) db.exec("ROLLBACK TO scan_session_file; RELEASE scan_session_file");
        } finally {
          ordinal = sessionFileOrdinal;
          messageCounts = undefined;
          sessionFileOrdinal = undefined;
        }
        return;
      }
      sessionFileOrdinal = undefined;
    },
    messages(sourceId, cursor, limit=500) { limit=Math.min(500,Math.max(1,limit)); const params: unknown[]=[job.jobId,sourceId]; let where="job_id=? AND source_id=?"; if(cursor){where += " AND (conversation_id, created_at, message_id, ordinal) > (?, ?, ?, ?)"; params.push(cursor.conversationId,cursor.createdAt,cursor.messageId,cursor.ordinal);} const rows = db.prepare(`SELECT source_id AS sourceId,conversation_id AS conversationId,message_id AS messageId,role,content,created_at AS createdAt,workspace_path AS workspacePath,git_root AS gitRoot,raw_meta_json AS rawMetaJson,ordinal FROM staged_messages WHERE ${where} ORDER BY conversation_id,created_at,message_id,ordinal LIMIT ?`).iterate(...params,limit) as Iterable<Record<string,unknown>>; return (function*(){let bytes=0; let count=0; for(const row of rows){const message=rowToMessage(row); yield message; count+=1; bytes+=Buffer.byteLength(JSON.stringify(message)); if(count>=500||bytes>=MAX_PAGE_BYTES) break;}})(); },
    saveScanCursor(s,c){db.prepare("INSERT INTO scan_cursors(source_id,conversation_id,created_at,message_id,ordinal) VALUES(?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET conversation_id=excluded.conversation_id,created_at=excluded.created_at,message_id=excluded.message_id,ordinal=excluded.ordinal").run(s,c.conversationId,c.createdAt,c.messageId,c.ordinal);},
    getScanCursor(s){return (db.prepare("SELECT conversation_id AS conversationId,created_at AS createdAt,message_id AS messageId,ordinal FROM scan_cursors WHERE source_id=?").get(s) as MessageCursor|undefined)??null;},
    saveSourceState(s){db.prepare("INSERT INTO scan_source_state(source_id,mode,phase,message_count,result_count,error_count,scan_started_at,watermarked_since,updated_at,error) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET mode=excluded.mode,phase=excluded.phase,message_count=excluded.message_count,result_count=excluded.result_count,error_count=excluded.error_count,scan_started_at=excluded.scan_started_at,watermarked_since=excluded.watermarked_since,updated_at=excluded.updated_at,error=excluded.error").run(s.sourceId,s.mode,s.phase,s.messageCount,s.resultCount,s.errorCount,s.scanStartedAt??null,s.watermarkedSince??null,s.updatedAt,s.error??null);},
    getSourceState(s){return(db.prepare("SELECT source_id AS sourceId,mode,phase,message_count AS messageCount,result_count AS resultCount,error_count AS errorCount,scan_started_at AS scanStartedAt,watermarked_since AS watermarkedSince,updated_at AS updatedAt,error FROM scan_source_state WHERE source_id=?").get(s) as ScanSourceState|undefined)??null;},
    sourceCount(){return Number((db.prepare("SELECT COUNT(*) AS count FROM scan_source_state").get() as {count:number}).count);},
    count(sourceId) {
      const stagedCounts = counts();
      return sourceId ? stagedCounts.get(sourceId) ?? 0 : [...stagedCounts.values()].reduce((total, count) => total + count, 0);
    },
    saveCheckpoint(c){cachedStatement(db, "INSERT INTO checkpoints(source_id,conversation_id,last_message_id,last_created_at,content_hash,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(source_id,conversation_id) DO UPDATE SET last_message_id=excluded.last_message_id,last_created_at=excluded.last_created_at,content_hash=excluded.content_hash,updated_at=excluded.updated_at").run(c.sourceId,c.conversationId,c.lastMessageId,c.lastCreatedAt,c.contentHash,c.updatedAt);},
    getCheckpoint(s,c){return (db.prepare("SELECT source_id AS sourceId,conversation_id AS conversationId,last_message_id AS lastMessageId,last_created_at AS lastCreatedAt,content_hash AS contentHash,updated_at AS updatedAt FROM checkpoints WHERE source_id=? AND conversation_id=?").get(s,c) as ConversationCheckpoint|undefined)??null;},
    checkpointPage(sourceId, afterConversationId) {
      const after = afterConversationId === undefined ? "" : " AND conversation_id > ?";
      return db.prepare(`SELECT source_id AS sourceId,conversation_id AS conversationId,
        last_message_id AS lastMessageId,last_created_at AS lastCreatedAt,
        content_hash AS contentHash,updated_at AS updatedAt FROM checkpoints
        WHERE source_id=?${after} ORDER BY conversation_id LIMIT 100`)
        .all(...(afterConversationId === undefined ? [sourceId] : [sourceId, afterConversationId])) as ConversationCheckpoint[];
    },
    saveConversationMeta(m){cachedStatement(db, "INSERT INTO conversation_meta(source_id,conversation_id,last_message_id,last_created_at,content_hash,selected) VALUES(?,?,?,?,?,?) ON CONFLICT(source_id,conversation_id) DO UPDATE SET last_message_id=excluded.last_message_id,last_created_at=excluded.last_created_at,content_hash=excluded.content_hash,selected=excluded.selected").run(m.sourceId,m.conversationId,m.lastMessageId,m.lastCreatedAt,m.contentHash,m.selected?1:0);},
    getConversationMeta(s,c){const row=cachedStatement(db, "SELECT source_id AS sourceId,conversation_id AS conversationId,last_message_id AS lastMessageId,last_created_at AS lastCreatedAt,content_hash AS contentHash,selected FROM conversation_meta WHERE source_id=? AND conversation_id=?").get(s,c) as (Omit<PreparedConversation,"selected">&{selected:number})|undefined; return row?{...row,selected:row.selected===1}:null;}, selectAllConversations(s){db.prepare("UPDATE conversation_meta SET selected=1 WHERE source_id=?").run(s);},
    saveTurnMeta(m){cachedStatement(db, "INSERT INTO turn_meta(source_id,conversation_id,turn_id,first_message_id,first_created_at,last_message_id,last_created_at,selected) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source_id,conversation_id,turn_id) DO UPDATE SET first_message_id=excluded.first_message_id,first_created_at=excluded.first_created_at,last_message_id=excluded.last_message_id,last_created_at=excluded.last_created_at,selected=excluded.selected").run(m.sourceId,m.conversationId,m.turnId,m.firstMessageId,m.firstCreatedAt,m.lastMessageId,m.lastCreatedAt,m.selected?1:0);},
    getTurnMeta(s,c,t){const row=cachedStatement(db, "SELECT source_id AS sourceId,conversation_id AS conversationId,turn_id AS turnId,first_message_id AS firstMessageId,first_created_at AS firstCreatedAt,last_message_id AS lastMessageId,last_created_at AS lastCreatedAt,selected FROM turn_meta WHERE source_id=? AND conversation_id=? AND turn_id=?").get(s,c,t) as (Omit<PreparedTurn,"selected">&{selected:number})|undefined; return row?{...row,selected:row.selected===1}:null;},
    selectInitialTurns(sourceIds,globalLimit,absentSourceLimit){
      if(sourceIds.length===0)return;
      const placeholders=sourceIds.map(()=>"?").join(",");
      const transaction=db.transaction(()=>{
        db.prepare(`UPDATE turn_meta SET selected=0 WHERE source_id IN (${placeholders})`).run(...sourceIds);
        db.prepare(`UPDATE turn_meta SET selected=1 WHERE rowid IN (SELECT rowid FROM turn_meta WHERE source_id IN (${placeholders}) ORDER BY first_created_at DESC,source_id,conversation_id,first_message_id,turn_id LIMIT ?)`).run(...sourceIds,globalLimit);
        db.prepare(`WITH ranked AS (SELECT source_id,turn_id,ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY first_created_at DESC,conversation_id,first_message_id,turn_id) AS rank FROM turn_meta WHERE source_id IN (${placeholders})), absent AS (SELECT source_id FROM turn_meta WHERE source_id IN (${placeholders}) GROUP BY source_id HAVING MAX(selected)=0) UPDATE turn_meta SET selected=1 WHERE rowid IN (SELECT t.rowid FROM turn_meta t JOIN ranked r ON r.source_id=t.source_id AND r.turn_id=t.turn_id JOIN absent a ON a.source_id=t.source_id WHERE r.rank <= ?)`).run(...sourceIds,...sourceIds,absentSourceLimit);
      });
      transaction();
    },
    saveResult(r) {
      const itemKey = r.itemKey ?? "legacy";
      const error = r.error === undefined ? null : r.error || "Agent source import failed";
      db.transaction(() => {
        if (error === null) store.resolveItem(r.sourceId, r.conversationId, itemKey);
        else cachedStatement(db, "UPDATE scan_results SET active=0 WHERE source_id=? AND conversation_id=? AND item_key=? AND error IS NOT NULL").run(r.sourceId,r.conversationId,itemKey);
        db.prepare(`INSERT INTO scan_results(source_id,conversation_id,memory_id,error,item_key,attempt_id)
          SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM scan_results WHERE active=1 AND source_id=? AND conversation_id=? AND memory_id IS ? AND error IS ? AND item_key=?)`)
          .run(r.sourceId,r.conversationId,r.memoryId??null,error,itemKey,attemptId,r.sourceId,r.conversationId,r.memoryId??null,error,itemKey);
      })();
    },
    resultCount(sourceId) {
      return (db.prepare(`SELECT COUNT(*) AS count FROM scan_results WHERE active=1${sourceId ? " AND source_id=?" : ""}`).get(...(sourceId?[sourceId]:[])) as {count:number}).count;
    },
    results(sourceId,cursor,limit=100) {
      const safeLimit=Math.min(500,Math.max(1,Math.floor(limit)));
      const safeCursor=Number.isFinite(Number(cursor))&&Number(cursor)>=0?Math.floor(Number(cursor)):0;
      const rows=db.prepare(`SELECT id,source_id AS sourceId,conversation_id AS conversationId,memory_id AS memoryId,error FROM scan_results
        WHERE active=1 AND (? IS NULL OR source_id=?) AND id>? ORDER BY id LIMIT ?`).all(sourceId??null,sourceId??null,safeCursor,safeLimit) as Array<Record<string,unknown>>;
      return rows.map((row) => {
        const result={sourceId:String(row.sourceId),conversationId:String(row.conversationId),...(row.memoryId?{memoryId:String(row.memoryId)}:{}),...(row.error?{error:String(row.error)}:{})} as ScanStoredResult;
        Object.defineProperty(result,"cursor",{value:String(row.id),enumerable:false});
        return result;
      });
    },
    unresolvedSourceIds() {
      return (db.prepare("SELECT DISTINCT source_id FROM scan_results WHERE active=1 AND error IS NOT NULL").all() as Array<{source_id:string}>).map((row) => row.source_id);
    },
    unfinishedSourceIds() {
      return (db.prepare(`SELECT source_id FROM scan_source_state WHERE phase != 'done'
        UNION SELECT DISTINCT m.source_id FROM staged_messages m
        WHERE m.job_id=? AND NOT EXISTS (SELECT 1 FROM scan_source_state s WHERE s.source_id=m.source_id)`)
        .all(job.jobId) as Array<{ source_id: string }>).map(row => row.source_id);
    },
    errorDetails(sourceId) {
      return db.prepare("SELECT conversation_id AS conversationId,error AS reason FROM scan_results WHERE active=1 AND error IS NOT NULL AND source_id=? ORDER BY id LIMIT 500").all(sourceId) as Array<{conversationId:string;reason:string}>;
    },
    resultSummary(sourceId) {
      const row = db.prepare("SELECT COUNT(DISTINCT memory_id) AS memories, COALESCE(SUM(error IS NOT NULL),0) AS errors FROM scan_results WHERE active=1 AND source_id=?").get(sourceId) as { memories: number; errors: number };
      const conversations = (db.prepare("SELECT COUNT(*) AS count FROM conversation_meta WHERE source_id=?").get(sourceId) as { count: number }).count;
      return { ...row, conversations };
    },
    setWaitForProcessing() { db.prepare("INSERT OR REPLACE INTO scan_options VALUES ('waitForProcessing', 'true')").run(); },
    waitForProcessing() { return Boolean(db.prepare("SELECT 1 FROM scan_options WHERE key='waitForProcessing' AND value='true'").get()); },
    saveImportMemory(sourceId, memoryId) { cachedStatement(db, "INSERT OR IGNORE INTO scan_import_memories VALUES (?,?)").run(sourceId, memoryId); },
    *importMemoryPages(sourceId) {
      let cursor = "";
      for (;;) {
        const rows = db.prepare("SELECT memory_id FROM scan_import_memories WHERE source_id=? AND memory_id>? ORDER BY memory_id LIMIT 100").all(sourceId, cursor) as Array<{ memory_id: string }>;
        if (!rows.length) return;
        yield rows.map((row) => row.memory_id);
        cursor = rows[rows.length - 1]!.memory_id;
      }
    },
    importMemoryCount(sourceId) { return (db.prepare("SELECT COUNT(*) AS count FROM scan_import_memories WHERE source_id=?").get(sourceId) as { count: number }).count; },
    saveMeta(meta){db.prepare("UPDATE scan_meta SET job_id=@jobId,source_id=@sourceId,mode=@mode,phase=@phase,created_at=@createdAt,updated_at=@updatedAt,error=@error,completion=@completion WHERE id=1").run({...meta,error:meta.error??null,completion:meta.completion??null});},
    getMeta(){return (db.prepare("SELECT job_id AS jobId,source_id AS sourceId,mode,phase,created_at AS createdAt,updated_at AS updatedAt,error,attempt_id AS attemptId,attempt_started_at AS attemptStartedAt,completion FROM scan_meta WHERE id=1").get() as MemoryScanJobMeta|undefined)??null;},
    close(){db.close();},
    remove(){db.close(); rmSync(path,{force:true}); rmSync(`${path}-wal`,{force:true}); rmSync(`${path}-shm`,{force:true});}
  };
  return store;
}

function migrateStagedMessagesPrimaryKey(db: InstanceType<typeof Database>): void {
  ensureStagedJobIdColumn(db);
  const version = Number((db.prepare("SELECT version FROM schema_meta LIMIT 1").get() as { version?: number } | undefined)?.version ?? 0);
  if (version >= 3) return;
  if (!hasScanTable(db, "staged_messages")) {
    db.exec("UPDATE schema_meta SET version = 3");
    return;
  }
  const migrate = db.transaction(() => {
    db.exec(`
      CREATE TABLE staged_messages_v3 (
        job_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        workspace_path TEXT,
        git_root TEXT,
        raw_meta_json TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        PRIMARY KEY (job_id, source_id, conversation_id, message_id)
      );
      INSERT OR IGNORE INTO staged_messages_v3
        SELECT job_id, source_id, conversation_id, message_id, role, content, created_at, workspace_path, git_root, raw_meta_json, ordinal
        FROM staged_messages;
      DROP TABLE staged_messages;
      ALTER TABLE staged_messages_v3 RENAME TO staged_messages;
    `);
    db.exec("UPDATE schema_meta SET version = 3");
  });
  migrate();
}

function recoverPartialStagedMigration(db: InstanceType<typeof Database>): void {
  const leftover = hasScanTable(db, "staged_messages_v3");
  const current = hasScanTable(db, "staged_messages");
  if (leftover && current) db.exec("DROP TABLE staged_messages_v3");
  else if (leftover && !current && leftoverStagedTableIsComplete(db, "staged_messages_v3")) {
    db.exec("ALTER TABLE staged_messages_v3 RENAME TO staged_messages");
  } else if (leftover && !current) {
    db.exec("DROP TABLE staged_messages_v3");
  }
}

function leftoverStagedTableIsComplete(db: InstanceType<typeof Database>, tableName: string): boolean {
  const names = new Set((db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map((row) => row.name));
  return ["job_id", "source_id", "conversation_id", "message_id", "role", "content", "created_at", "raw_meta_json", "ordinal"]
    .every((column) => names.has(column));
}

function ensureStagedJobIdColumn(db: InstanceType<typeof Database>): void {
  if (!hasScanTable(db, "staged_messages") || scanTableHasColumn(db, "staged_messages", "job_id")) return;
  db.exec("ALTER TABLE staged_messages ADD COLUMN job_id TEXT NOT NULL DEFAULT ''");
}

function backfillEmptyStagedJobId(db: InstanceType<typeof Database>, jobId: string): void {
  if (!hasScanTable(db, "staged_messages") || !scanTableHasColumn(db, "staged_messages", "job_id")) return;
  db.prepare("UPDATE staged_messages SET job_id = ? WHERE job_id = '' OR job_id IS NULL").run(jobId);
}

function hasScanTable(db: InstanceType<typeof Database>, tableName: string): boolean {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tableName));
}

function scanTableHasColumn(db: InstanceType<typeof Database>, tableName: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).some((row) => row.name === column);
}

function rowToMessage(row: Record<string,unknown>): ConversationMessage { return { sourceId:String(row.sourceId), conversationId:String(row.conversationId), messageId:String(row.messageId), role:row.role as ConversationMessage["role"], content:String(row.content), createdAt:String(row.createdAt), workspacePath:row.workspacePath==null?null:String(row.workspacePath), gitRoot:row.gitRoot==null?null:String(row.gitRoot), rawMeta:JSON.parse(String(row.rawMetaJson)) as Record<string,unknown>, ordinal:Number(row.ordinal) }; }
