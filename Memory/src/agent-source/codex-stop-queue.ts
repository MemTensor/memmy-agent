import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  buildSourceTurnRequest,
  readCodexRollout,
  selectSourceTurn,
  type CodexPosition,
  type CodexReadWindow,
} from "@memmy/agent-source-core";
import { withProjectImages } from "@memmy/agent-source-core/project-image";
import type { SourceTurnCompleteRequest } from "../types.js";
import { MemoryServiceError } from "../utils/error.js";
import { createMemoryLogger } from "../logging/logger.js";
import { resolveCodexSessionsDirectory } from "./agent-paths.js";

const logger = createMemoryLogger("codex-stop");
const id = z.string().trim().min(1).max(512);
const stopSchema = z
  .object({
    conversationId: id,
    turnId: id,
    transcriptPath: z.string().max(8192).endsWith(".jsonl").refine(isAbsolute),
    status: z.enum(["succeeded", "failed"]),
    sessionId: id.optional(),
    recallTurnId: id.optional(),
    projectImagesEnabled: z.boolean().optional(),
    sourceMemoryIds: z.array(id).max(1024).optional(),
  })
  .strict();

type Stop = z.infer<typeof stopSchema>;
type Cursor = CodexPosition & { fileId: string; anchor: string };
type Job = { key: string; stop: string; attempts: number; created: number; project: string | null };
export type CodexRequest = SourceTurnCompleteRequest & { recallTurnId?: string };
type ProjectJob = { request: CodexRequest; rawTurnId: string };
export interface CodexDelivery {
  local(request: CodexRequest): Promise<{ rawTurnId: string } | "pending" | "rejected">;
  project(job: ProjectJob): Promise<boolean>;
  sessionsRoot?: string;
}

function requestFor(stop: Stop, turn: Parameters<typeof buildSourceTurnRequest>[0]): CodexRequest {
  return {
    ...buildSourceTurnRequest(turn, "hook"),
    adapterId: "memmy-codex-hook",
    namespace: { source: "codex", profileId: "default", sessionKey: stop.conversationId },
    sessionId: stop.sessionId,
    recallTurnId: stop.recallTurnId,
    sourceMemoryIds: stop.sourceMemoryIds,
  };
}

async function fingerprint(file: FileHandle, offset: number) {
  const bytes = Buffer.alloc(Math.min(256, offset));
  const read = await file.read(bytes, 0, bytes.length, offset - bytes.length);
  if (read.bytesRead !== bytes.length) throw new Error("rollout_changed");
  return createHash("sha256").update(bytes).digest("hex");
}

async function verifiedPath(root: string, path: string) {
  const [dir, resolved] = await Promise.all([realpath(root), realpath(path)]);
  const name = relative(dir, resolved);
  if (!name || name.split(sep)[0] === ".." || isAbsolute(name) || !resolved.endsWith(".jsonl")) {
    throw new MemoryServiceError("forbidden", "Expected a Codex session file");
  }
  return resolved;
}

/** Durable handoff from the short-lived Stop process. Only closed native turns
 * advance the cursor. The desktop owns further retries once it accepts Add. */
export class CodexStopQueue {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private scheduledAt = Infinity;
  private stopped = false;
  private initialized = false;
  private readonly root: string;
  private readonly unchanged = new Map<string, string>();

  constructor(
    private db: Database.Database,
    private delivery: CodexDelivery,
  ) {
    this.root = delivery.sessionsRoot ?? resolveCodexSessionsDirectory();
  }

  private init() {
    if (this.initialized) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS codex_stop_jobs (
        key TEXT PRIMARY KEY, session TEXT, stop TEXT, project TEXT, state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS codex_stop_due ON codex_stop_jobs(state,due);
      CREATE TABLE IF NOT EXISTS codex_rollout_cursors (
        conversation TEXT PRIMARY KEY, position TEXT NOT NULL, updated INTEGER NOT NULL
      );
    `);
    this.initialized = true;
  }

  start() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_stop_jobs'").get()) return;
    this.init();
    this.schedule(0);
  }

  async enqueue(input: unknown) {
    const parsed = stopSchema.safeParse(input);
    if (!parsed.success) throw new MemoryServiceError("invalid_argument", "Invalid Codex Stop notification");
    const stop = parsed.data;
    stop.transcriptPath = await verifiedPath(this.root, stop.transcriptPath);
    const key = createHash("sha256")
      .update(JSON.stringify([stop.conversationId, stop.turnId]))
      .digest("hex");
    this.init();
    const now = Date.now();
    const expired = now - 30 * 86400_000;
    this.db.prepare("DELETE FROM codex_stop_jobs WHERE stop IS NULL AND created < ?").run(expired);
    this.db.prepare("DELETE FROM codex_rollout_cursors WHERE updated < ?").run(expired);
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO codex_stop_jobs(key,session,stop,state,due,created)
      VALUES (?,?,?,'pending',?,?)`,
      )
      .run(key, stop.sessionId ?? null, JSON.stringify(stop), now + 40, now);
    this.schedule(40);
    return { status: inserted.changes ? "queued" : "existing" };
  }

  // SessionEnd can immediately follow Stop. Give local capture a bounded head
  // start without holding up Stop or waiting for a remote project submission.
  async waitForLocal(sessionId: string) {
    if (!this.initialized) return;
    const pending = this.db.prepare(
      "SELECT 1 FROM codex_stop_jobs WHERE session=? AND state='pending' AND project IS NULL",
    );
    const until = Date.now() + 2000;
    while (!this.stopped && pending.get(sessionId) && Date.now() < until) await sleep(25);
  }

  async dispose() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(ms: number) {
    const dueAt = Date.now() + ms;
    if (this.stopped || this.running || this.scheduledAt <= dueAt) return;
    this.scheduledAt = dueAt;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.scheduledAt = Infinity;
      this.running = this.drain()
        .catch((error) => {
          logger.warn("queue.failed", { code: (error as NodeJS.ErrnoException)?.code ?? "unexpected" });
        })
        .finally(() => {
          this.running = undefined;
          if (this.stopped || !this.db.open) return;
          const due = this.db.prepare("SELECT min(due) FROM codex_stop_jobs WHERE state='pending'").pluck().get();
          if (typeof due === "number") this.schedule(Math.max(0, due - Date.now()));
        });
    }, ms);
    this.timer.unref();
  }

  private finish(job: Job, state: string) {
    this.unchanged.delete(job.key);
    this.db
      .prepare("UPDATE codex_stop_jobs SET state=?,stop=NULL,session=NULL,project=NULL WHERE key=?")
      .run(state, job.key);
  }

  private active(job: Job) {
    return (
      !this.stopped && this.db.prepare("SELECT 1 FROM codex_stop_jobs WHERE key=? AND state='pending'").get(job.key)
    );
  }

  private async drain() {
    const jobs = this.db
      .prepare("SELECT * FROM codex_stop_jobs WHERE state='pending' AND due<=? ORDER BY created LIMIT 16")
      .all(Date.now()) as Job[];
    for (const job of jobs) {
      if (!this.active(job)) continue;
      try {
        if (Date.now() - job.created > 86400_000) {
          this.finish(job, "expired");
          continue;
        }
        if (await this.deliver(job)) continue;
      } catch (error) {
        logger.warn("capture.retry", {
          attempt: job.attempts,
          code: (error as NodeJS.ErrnoException)?.code ?? "unexpected",
        });
        if (error instanceof MemoryServiceError && ["forbidden", "invalid_argument"].includes(error.code)) {
          this.finish(job, "rejected");
          continue;
        }
      }
      const delay = Math.min(30000, 75 * 2 ** Math.min(9, job.attempts));
      this.db
        .prepare("UPDATE codex_stop_jobs SET attempts=attempts+1,due=? WHERE key=?")
        .run(Date.now() + delay, job.key);
    }
  }

  private async deliver(job: Job): Promise<boolean> {
    if (job.project) {
      if (!(await this.delivery.project(JSON.parse(job.project)))) return false;
      this.finish(job, "done");
      return true;
    }
    const stop: Stop = JSON.parse(job.stop);
    const path = await verifiedPath(this.root, stop.transcriptPath);
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile()) {
        this.finish(job, "invalid_file");
        return true;
      }
      const fileId = [stat.dev, stat.ino, stat.birthtimeMs].join(":");
      const signature = [fileId, stat.size, stat.mtimeMs].join(":");
      if (this.unchanged.get(job.key) === signature) return false;
      const saved = this.db
        .prepare("SELECT position FROM codex_rollout_cursors WHERE conversation=?")
        .pluck()
        .get(stop.conversationId);
      let previous: Cursor | undefined = typeof saved === "string" ? JSON.parse(saved) : undefined;
      if (
        previous &&
        (previous.fileId !== fileId ||
          previous.offset > stat.size ||
          previous.anchor !== (await fingerprint(file, previous.offset)))
      )
        previous = undefined;
      let window: CodexReadWindow = {
        previous,
        file,
        offset: previous?.offset ?? 0,
        end: stat.size,
        targetTurnId: stop.turnId,
      };
      const projects = stop.sessionId && stop.projectImagesEnabled ? new Set([stop.conversationId]) : undefined;
      const read = (range: CodexReadWindow) =>
        selectSourceTurn(readCodexRollout(path, undefined, undefined, projects, range), stop);
      let selected = await read(window);
      // A delayed Stop can arrive after another turn has advanced this conversation.
      // Only search the older prefix when the target was absent from the new rows.
      if (previous && selected.reason === "identity_unresolved" && !window.completed) {
        window = { file, offset: 0, end: previous.offset, targetTurnId: stop.turnId };
        selected = await read(window);
      }
      const { turn, reason } = selected;
      if (!this.active(job)) return true;
      if (reason === "turn_cancelled" || reason === "identity_conflict") {
        this.finish(job, reason);
        return true;
      }
      if (!turn || !window.completed) {
        this.unchanged.set(job.key, signature);
        return false;
      }
      if (
        (stop.status === "failed" && turn.status !== "failed") ||
        /^(?:\/)?memmy-resume(?:\s|$)|MEMMY_RESUME_COMMAND_ARGUMENTS:/u.test(turn.query.trim())
      ) {
        this.finish(job, "skipped");
        return true;
      }
      const position: Cursor = {
        ...window.completed,
        fileId,
        anchor: await fingerprint(file, window.completed.offset),
      };
      const request = requestFor(stop, turn);
      if (!this.active(job)) return true;
      const result = await this.delivery.local(request);
      if (result === "pending") return false;
      if (!this.active(job)) return true;
      // Only the pending project delivery needs the bytes. A retry must reuse
      // the original order without rereading the rollout or repeating local capture.
      const submit = result === "rejected" ? undefined : {
        request: withProjectImages(request, turn.projectImages), rawTurnId: result.rawTurnId,
      };
      this.db.transaction(() => {
        if (!previous || position.offset > previous.offset) {
          this.db
            .prepare("INSERT OR REPLACE INTO codex_rollout_cursors VALUES (?,?,?)")
            .run(stop.conversationId, JSON.stringify(position), Date.now());
        }
        if (submit) {
          this.db
            .prepare("UPDATE codex_stop_jobs SET project=?,attempts=0 WHERE key=?")
            .run(JSON.stringify(submit), job.key);
        } else this.finish(job, "rejected");
      })();
      if (submit) {
        if (!(await this.delivery.project(submit))) return false;
        this.finish(job, "done");
      }
      return true;
    } finally {
      await file.close();
    }
  }
}
