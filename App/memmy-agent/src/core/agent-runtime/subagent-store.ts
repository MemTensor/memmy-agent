import { SessionManager, type Session } from "../session/manager.js";

export type SubagentState = "running" | "complete" | "failed" | "cancelled" | "interrupted";

export interface SubagentRecord {
  taskId: string;
  parentSessionKey: string;
  parentTurnId: string | null;
  label: string;
  task: string;
  state: SubagentState;
  channel: string;
  chatId: string;
  workspace: string;
  media: string[];
  readonlySkillRoots: string[];
  temperature: number | null;
  originMessageId: string | null;
  startedAt: string;
  updatedAt: string;
  report: string | null;
  consumed: boolean;
  resultTurnId?: string | null;
  /** Reports from a paused delegation stay on disk until its parent explicitly continues. */
  pausedByTurnId?: string | null;
  billingTurnId?: string;
}

/** Child conversations use the existing atomic session writer in their own directory. */
export class SubagentStore {
  private readonly sessions: SessionManager;
  private readonly records = new Map<string, Session>();

  constructor(root: string) {
    this.sessions = new SessionManager(root);
    for (const session of this.sessions.listSessionRecords()) {
      const record = session.metadata.subagent as SubagentRecord | undefined;
      if (!record || record.taskId !== session.key || typeof record.parentSessionKey !== "string") continue;
      this.records.set(record.taskId, session);
      if (record.state === "running") this.update(record.taskId, { state: "interrupted" });
    }
  }

  get(taskId: string): SubagentRecord | undefined {
    return this.records.get(taskId)?.metadata.subagent;
  }

  list(parentSessionKey?: string): SubagentRecord[] {
    return [...this.records.values()].map(session => session.metadata.subagent as SubagentRecord)
      .filter(record => parentSessionKey === undefined || record.parentSessionKey === parentSessionKey)
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.taskId.localeCompare(right.taskId));
  }

  messages(taskId: string): Record<string, any>[] {
    return structuredClone(this.records.get(taskId)?.messages ?? []);
  }

  deleteByParent(parentSessionKey: string): void {
    for (const record of this.list(parentSessionKey)) {
      this.sessions.hardDeleteSession(record.taskId);
      this.records.delete(record.taskId);
    }
  }

  create(record: SubagentRecord): void {
    const session = this.sessions.getOrCreate(record.taskId);
    session.metadata.subagent = record;
    this.sessions.save(session, { fsync: true });
    this.records.set(record.taskId, session);
  }

  update(taskId: string, update: Partial<SubagentRecord>, messages?: Record<string, any>[]): void {
    const session = this.records.get(taskId);
    if (!session) return;
    const previous = session.metadata.subagent;
    const previousMessages = session.messages;
    session.metadata.subagent = { ...previous, ...update, updatedAt: new Date().toISOString() };
    if (messages) session.messages = structuredClone(messages);
    try { this.sessions.save(session, { fsync: true }); }
    catch (error) {
      session.metadata.subagent = previous;
      session.messages = previousMessages;
      throw error;
    }
  }
}
