import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { cleanProjectMessage as cleanMessage, projectQueryContent, projectQuestionText, redactSecrets } from "@memmy/agent-source-core";
import { isStructuredProjectMemoryId } from "@memmy/local-api-contracts";
import type { CloudClient } from "../../adapters/outbound/cloud-client/types.js";
import { interleave, interleaveProjectHits } from "../../shared/project-search.js";
import { ProjectMemoryScope } from "./scope.js";
import { recordProjectCall } from "./activity.js";
import { ADD_TOKEN_LIMIT, addBatches, addEncoder, measuredJson, wireMessage } from "./linked-batches.js";
import { record, records, type HistoryImport, type LinkedMemoryTurn, type ManualProjectAdd, type ProjectAdd, type ProjectSearch, type Session, type TurnRead, type WorkspaceRead, type WorkspaceSearch } from "./contracts.js";

type Data = Record<string, unknown>;
type Account = { id: string; credential: string };
type Due = { account: string; project: string; submission: string; linked_conversation: string | null };
const DELIVERY_WORKERS = 8;
const LEGACY_UNKNOWN_CHECKS = 3;
type Submission = { session: Session & { turn_id: string }; body: Data; link?: { groupId: string | null; recovery?: boolean } };
type LinkedSessionAccess = (project: string, credential: string,
  identity: { sourceId: string; conversationId: string; groupId: string | null }) => Promise<"linked" | "paused" | "unlinked">;
const error = (code: string, message: string) => Object.assign(new Error(message), { code });
const codeOf = (e: unknown) => e instanceof Error && "code" in e ? String(e.code) : "memory_layer_unavailable";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const linkedSubmission = (session: Session, turn: string, project: string) =>
  hash([session.source, session.conversation_id, `linked:${turn}`, project]);
const rows = (value: unknown) => records.parse(value ?? []);
const PROJECT_GROUPS = ["topics", "decisions", "experiences", "timelines", "episodes", "messages"] as const;
export const conversationId = (s: Session) => s.conversation_id.startsWith(s.source + ":") ? s.conversation_id : s.source + ":" + s.conversation_id;
const accepted = (receipt?: Data) => Boolean(receipt?.task_id) || receipt?.status === "completed" || receipt?.status === "running";
const stopDelivery = (receipt?: Data) => accepted(receipt) || Boolean(receipt?.requires_review) || receipt?.error === "input_token_limit_exceeded";
const segment = (id: string) => {
  if (id === "." || id === "..") throw error("invalid_argument", "Invalid resource ID");
  return encodeURIComponent(id);
};

type AddMessage = ProjectAdd["messages"][number];

function cleanContent({ role, content }: AddMessage): AddMessage["content"] {
  if (typeof content === "string") return role === "user" ? projectQueryContent(content) : cleanMessage(content);
  // A quoted packet may open in one text part and end after an image in another.
  const packet: { open?: string } = {};
  const parts: typeof content = [];
  const images: string[] = [];
  for (const part of content) {
    if (part.type === "image_url") {
      if (!packet.open && !images.includes(part.image_url.url)) {
        images.push(part.image_url.url);
        parts.push(part);
      }
    } else {
      const start = images.length;
      const text = projectQuestionText(part.text, images, packet);
      if (text) parts.push({ type: "text", text });
      for (const url of images.slice(start)) parts.push({ type: "image_url", image_url: { url } });
    }
  }
  return parts.length ? parts : "";
}

function projectMessages<T extends AddMessage>(s: Session & { turn_id: string }, messages: T[],
  times?: { started: string; completed: string }) {
  return messages.map(({ message_id, ...message }, index) => ({
    ...message,
    chat_time: message.chat_time ?? (message.role === "user" ? times?.started : times?.completed),
    id: message_id ?? hash([s.source, s.conversation_id, s.turn_id, index])
  })).filter(message => message.content || message.role === "tool" || message.tool_calls?.length);
}

function linkedTurnStart(turn: LinkedMemoryTurn): string | undefined {
  return turn.messages.find(message => message.role === "user")?.chat_time
    ?? turn.messages.find(message => message.chat_time)?.chat_time;
}

function linkedMessages(turn: LinkedMemoryTurn, start: string | undefined) {
  let previous = start;
  // MemOS sorts each Add by chat_time. Resolve missing times and backward clock jumps so a tool result follows its call.
  return turn.messages.map(message => {
    const time = message.chat_time;
    if (time && (!previous || Date.parse(time) >= Date.parse(previous))) previous = time;
    return { ...message, content: cleanMessage(message.content), chat_time: previous };
  });
}

// Codex and Cursor use the same native turn ID in the hook and the reader.
// Normalize the hook payload before it enters the shared ordered queue.
function liveLinkedTurn(s: ProjectAdd, times: { started: string; completed: string }): LinkedMemoryTurn {
  const images: string[] = [];
  const messages = s.messages.map(m => {
    const content = cleanContent(m);
    const text = typeof content === "string" ? content : content.flatMap(part => {
      if (part.type === "text") return [part.text];
      images.push(part.image_url.url);
      return [];
    }).join("\n");
    return {
      ...m, content: redactSecrets(text),
      chat_time: m.chat_time ?? (m.role === "user" ? times.started : times.completed),
      tool_calls: m.tool_calls?.map(call => ({ ...call, function: {
        name: redactSecrets(call.function.name), arguments: redactSecrets(call.function.arguments)
      } }))
    };
  });
  return { id: s.submission_id, messages, images };
}

export class ProjectMemoryService {
  readonly scope: ProjectMemoryScope;
  private readonly pending = new Map<string, Promise<Data>>();
  private readonly recallLookups = new Map<string, Promise<Data[]>>();
  private linkedSessionAccess?: LinkedSessionAccess;
  private readLinkedTurns?: (session: Session) => Promise<LinkedMemoryTurn[]>;
  private readonly ready = new Map<string, Due>();
  private readonly workers = new Set<Promise<void>>();
  private taskAccess?: (project: string, credential: string, session: Session) => Promise<boolean>;

  setTaskAccess(check: NonNullable<ProjectMemoryService["taskAccess"]>) {
    this.taskAccess = check;
  }

  constructor(private db: DatabaseSync, private current: () => Account | null, private cloud: Pick<CloudClient, "projectMemory">, private localOnly = () => false) {
    this.scope = new ProjectMemoryScope(db);
  }

  setLinkedSessionAccess(check: LinkedSessionAccess) {
    this.linkedSessionAccess = check;
  }

  setLinkedTurnReader(read: (session: Session) => Promise<LinkedMemoryTurn[]>) {
    this.readLinkedTurns = read;
  }

  account() {
    const account = this.current();
    if (!account) throw error("unauthorized", "Sign in to use project memory");
    return account;
  }

  hookAccount() {
    return this.localOnly() ? null : this.current();
  }

  private async request(account: Account, path: string, body?: Data) {
    if (this.localOnly()) throw error("forbidden", "Cloud memory is disabled in local-only mode");
    const active = this.current();
    if (active?.id !== account.id || active.credential !== account.credential) throw error("unauthorized", "Account changed");
    if (!this.cloud.projectMemory) throw error("memory_layer_unavailable", "Project memory gateway unavailable");
    const result = await this.cloud.projectMemory(account.credential, body ? "POST" : "GET", path, body);
    const after = this.current();
    if (this.localOnly() || after?.id !== account.id || after.credential !== account.credential) throw error("unauthorized", "Account changed");
    const parsed = record.safeParse(result);
    if (!parsed.success) throw error("memory_layer_unavailable", "Invalid project memory gateway response");
    return parsed.data;
  }

  async index(a: Account, s: Session, size: number, turn?: string) {
    this.scope.open(a.id, s);
    const projects = () => this.scope.projects(a.id, s, turn);
    const result = await this.readBatches(a, await projects(), "index", { size }, ["projects"], projects);
    return { projects: result.lists.projects!, degraded: result.degraded };
  }

  private async readBatches(a: Account, ids: string[], path: string, body: Data, fields: readonly string[], currentProjects?: () => Promise<string[]>) {
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += 20) batches.push(ids.slice(i, i + 20));
    type Result = { lists: Record<string, Data[]>; degraded: unknown[] };
    const merge = (batches: Result[]) => Object.fromEntries(fields.map(field => [field,
      interleave(batches.map(batch => batch.lists[field] ?? []))]));
    const read = async (project_ids: string[]): Promise<Result> => {
      try {
        const data = await this.request(a, path, { ...body, project_ids });
        const groups = path === "search" ? record.parse(data.project_mem) : data;
        const lists = Object.fromEntries(fields.map(field => [field,
          rows(groups[field]).filter(row => project_ids.includes(String(row.project_id)))]));
        const result = { lists, degraded: Array.isArray(data.degraded) ? data.degraded : [] };
        // Some gateways cap each category across the entire batch. Check spaces that
        // got no slot on a full page before applying the local result limit.
        if (path === "search" && project_ids.length > 1 && !result.degraded.length
          && Object.values(lists).some(items => items.length >= Number(body.limit))) {
          const seen = new Set(Object.values(lists).flat().map(item => String(item.project_id)));
          const missing = project_ids.filter(id => !seen.has(id));
          if (missing.length) {
            const extra = await Promise.all(missing.map(id => read([id])));
            return { lists: merge([result, ...extra]), degraded: extra.flatMap(r => r.degraded) };
          }
        }
        return result;
      } catch (e) {
        const code = codeOf(e);
        if (project_ids.length > 1 && (code === "forbidden" || code === "not_found")) {
          const allowed = await Promise.all(project_ids.map(id => read([id])));
          return { lists: merge(allowed), degraded: allowed.flatMap(r => r.degraded) };
        }
        return { lists: {}, degraded: project_ids.map(project_id => ({ project_id, code })) };
      }
    };
    const results = await Promise.all(batches.map(read));
    const current = ids.length && currentProjects ? await currentProjects() : ids;
    if (this.current()?.id !== a.id) return { lists: merge([]), degraded: ["account_changed"] };
    const lists = merge(results);
    for (const field of fields) lists[field] = lists[field]!.filter(row => current.includes(String(row.project_id)));
    return { lists, degraded: results.flatMap(r => r.degraded) };
  }

  private recallScope(a: Account, s: Session, turn: string, projects: string[]) {
    return hash([a.id, s.source, s.conversation_id, turn, [...projects].sort()]);
  }

  async validateRecall(a: Account, s: Session & { turn_ids: string[] }) {
    // Check the original binding IDs, including after the remote membership check.
    // One minimal index read per batch covers all retained turns. No semantic search.
    const turns = [...new Set(s.turn_ids)];
    const { projects } = await this.scope.resolve(a.id, s);
    const ids = [...new Set(turns.flatMap(turn => projects(turn)))];
    const read = () => this.readBatches(a, ids, "index", { size: 1 }, ["projects"]);
    let result = await read();
    if (result.degraded.length && result.degraded.every(item =>
      record.safeParse(item).data?.code === "memory_layer_unavailable")) {
      // Retry only transient errors, never a membership or account change.
      await new Promise(resolve => setTimeout(resolve, 150));
      result = await read();
    }
    const visible = new Set(result.lists.projects!.map(row => String(row.project_id)));
    const checked = await this.scope.resolve(a.id, s);
    return { scopes: turns.flatMap(turn => {
      const current = checked.projects(turn);
      return current.length && current.every(id => visible.has(id))
        ? [this.recallScope(a, s, turn, current)] : [];
    }) };
  }

  async searchWorkspace(a: Account, s: WorkspaceSearch) {
    // Resolve the folder locally. A standalone lookup needs no persistent session, turn or references.
    const session = s.conversation_id ? { source: s.source, conversation_id: s.conversation_id } : undefined;
    const allowed = () => this.scope.workspaceProjects(a.id, s.cwd, session);
    const found = await this.readBatches(a, await allowed(), "search", {
      conversation_id: conversationId(session ?? { source: s.source, conversation_id: randomUUID() }),
      query: s.query, limit: s.limit
    }, PROJECT_GROUPS, allowed);
    return {
      project_mem: Object.fromEntries(PROJECT_GROUPS.map(group => [group, interleaveProjectHits(found.lists[group]!).slice(0, s.limit)])),
      degraded: found.degraded
    };
  }

  // A topic summary can omit the decision and its conflicting versions. Read at
  // most one matching topic, within the same membership snapshot as the search.
  private async topicDecisions(a: Account, ids: string[], query: string, topics: Data[], index: Data[] | undefined) {
    const terms = new Set(query.toLowerCase().match(/[a-z][a-z0-9_-]{2,}|[\p{Script=Han}]{2,}/gu));
    if (!terms.size) return [];
    const match = (topic: Data) => {
      const title = String(topic.topic_name ?? "").toLowerCase();
      return [...terms].filter(term => title.includes(term)).length;
    };
    const best = (items: Data[]) => items.filter(t => ids.includes(String(t.project_id)) && match(t))
      .sort((a, b) => match(b) - match(a))[0];
    let topic = best(topics);
    if (!topic) {
      const projects = index ?? (await this.readBatches(a, ids, "index", { size: 8 }, ["projects"])).lists.projects!;
      topic = best(projects.flatMap(p => rows(p.topics).map(t => ({ ...t, project_id: p.project_id }))));
    }
    const id = topic?.id ?? topic?.topic_id;
    if (!topic || typeof id !== "string" || typeof topic.project_id !== "string") return [];
    const detail = await this.detail(a, "topics", id, topic.project_id);
    return rows(detail.decisions).flatMap(d => {
      if (typeof d.id !== "string" || typeof d.content !== "string" || (d.project_id && d.project_id !== topic.project_id)
          || (d.topic_id && d.topic_id !== id) || (d.space_id && d.space_id !== detail.space_id)) return [];
      return [{ ...d, project_id: topic.project_id, topic_id: id }];
    });
  }

  async search(a: Account, s: ProjectSearch, linkedOnly = false) {
    const started = Date.now();
    this.scope.open(a.id, s, true);
    const scope = await this.scope.resolve(a.id, s);
    const ids = scope.projects(s.turn_id, true, linkedOnly);
    const wantIndex = s.include_index && this.scope.needsIndex(a.id, s);
    const canReadTopic = (linkedOnly || s.include_index) && ids.length > 0;
    // Overlap the small topic index with a named-product lookup. A slow
    // search must not consume the entire prompt budget before the index read.
    const readIndex = wantIndex || (canReadTopic && /[a-z][a-z0-9_-]{2,}/i.test(s.query));
    // Search and index share one snapshot and a single current membership
    // check after both reads. Never rescan the agent's stores for each hit.
    const [found, index] = await Promise.all([
      this.readBatches(a, ids, "search", { conversation_id: conversationId(ids.some(id => scope.links.has(id)) ? scope.native : s),
        query: s.query, limit: s.limit }, PROJECT_GROUPS),
      readIndex ? this.readBatches(a, ids, "index", { size: 8 }, ["projects"]) : { lists: { projects: [] }, degraded: [] }
    ]);
    const canExpand = found.degraded.every(item => record.safeParse(item).data?.code === "memory_layer_unavailable");
    if (canReadTopic && canExpand && !found.lists.decisions!.length) {
      try {
        found.lists.decisions = await this.topicDecisions(a, ids, s.query, found.lists.topics!,
          readIndex ? index.lists.projects : undefined);
      } catch (cause) {
        // A failed detail read must leave the original search hits usable.
        found.degraded.push({ code: codeOf(cause) });
      }
    }
    const current = ids.length ? (await this.scope.projects(a.id, s, s.turn_id)).filter(id => ids.includes(id)) : [];
    if (wantIndex && current.length && !index.degraded.length) this.scope.markIndex(a.id, s, false);
    const visible = (list: Data[]) => list.filter(item => this.current()?.id === a.id && current.includes(String(item.project_id)));
    const projectMemory = Object.fromEntries(PROJECT_GROUPS.map(group => [
      group, interleaveProjectHits(visible(found.lists[group]!)).slice(0, s.limit)
    ]));
    // Ordinary turn recall is already logged by Memory. A project-only hook has no local turn.
    if (linkedOnly && current.length && this.current()?.credential === a.credential && !this.localOnly()) {
      const count = PROJECT_GROUPS.reduce((sum, key) => sum + projectMemory[key]!.length, 0);
      recordProjectCall(this.db, { account: a.id, source: s.source, conversation: conversationId(scope.native),
        operation: "search:" + hash([s.source, scope.native.conversation_id, s.turn_id]), tool: "memory_search",
        projects: current, count, started, status: found.degraded.length ? count ? "partial" : "failed" : "success" });
    }
    const remember = this.db.prepare(`INSERT OR IGNORE INTO project_memory_references
      (account,source,conversation,turn,project,memory,origin,kind) VALUES(?,?,?,?,?,?,?,?)`);
    const saveReference = (project: unknown, memory: unknown, kind: string, origin = "") => {
      if (typeof project !== "string" || typeof memory !== "string" || !memory) return;
      remember.run(a.id, s.source, s.conversation_id, s.turn_id, project, memory, origin, kind);
    };
    for (const group of PROJECT_GROUPS) for (const item of projectMemory[group]!) {
      if (group === "messages") {
        const origin = item.conversation_key ?? item.conversation_id;
        if (typeof origin === "string" && origin) saveReference(item.project_id, item.message_id, "message", origin);
      } else {
        saveReference(item.project_id, item.id ?? item.topic_id, "item");
      }
    }
    const indexedProjects = visible(index.lists.projects!);
    for (const project of indexedProjects) for (const topic of rows(project.topics)) {
      saveReference(project.project_id, topic.id ?? topic.topic_id, "item");
    }
    return {
      project_mem: projectMemory,
      ...(current.length ? { recall_scope: this.recallScope(a, s, s.turn_id, current) } : {}),
      ...(wantIndex ? { projects: indexedProjects } : {}), degraded: [...found.degraded, ...index.degraded]
    };
  }

  async importHistory(a: Account, s: HistoryImport) {
    const count = await addEncoder();
    const batches: AddMessage[][] = [];
    let size = 0;
    for (const m of [...s.messages].sort((x,y) => Date.parse(x.chat_time) - Date.parse(y.chat_time))) {
      const message = { ...m, content: cleanContent(m) };
      if (!message.content && message.role !== "tool" && !message.tool_calls?.length) continue;
      const n = count(measuredJson(message)) + 2;
      if (n > ADD_TOKEN_LIMIT) throw error("invalid_argument", `A history message exceeds ${ADD_TOKEN_LIMIT} tokens`);
      if (!batches.length || size + n > ADD_TOKEN_LIMIT) { batches.push([]); size = 0; }
      batches[batches.length - 1]!.push(message);
      size += n;
    }
    this.scope.open(a.id, s);
    const turn_id = "import:" + s.submission_id;
    await this.scope.projects(a.id, s, turn_id, true);
    const submissions: Data[] = [];
    for (const [i, messages] of batches.entries()) {
      const result = await this.add(a, { ...s, messages, turn_id, submission_id: hash([s.submission_id, i]) }, s.project_ids);
      submissions.push(...result.submissions);
    }
    return { submissions };
  }

  async add(a: Account, s: ProjectAdd, selected?: string[] | "manual") {
    // A completion cannot acquire projects bound since this turn started.
    const scope = await this.scope.resolve(a.id, s);
    const ids = scope.projects(s.turn_id).filter(id => !Array.isArray(selected) || selected.includes(id));
    if (!ids.length) return { submissions: [] };
    const key = [a.id, s.source, s.conversation_id, s.turn_id];
    const times = this.db.prepare("UPDATE project_memory_turns SET completed=coalesce(completed,?) WHERE account=? AND source=? AND conversation=? AND turn=? RETURNING started,completed")
      .get(new Date().toISOString(), ...key)!;
    const timestamps = { started: String(times.started), completed: String(times.completed) };
    const hooks = !selected && ids.some(id => scope.links.has(id));
    // Only forward a native completion for the thread whose prompt opened
    // this scope. The hook's recall turn ID may differ from the native ID.
    if (hooks && s.native_conversation_id && s.native_conversation_id !== scope.native.conversation_id) return { submissions: [] };
    // Claude's prompt and transcript message IDs can differ. Its transcript
    // provides the same IDs as the scanner, without guessing by text.
    const linkedTurns = !hooks ? [] : s.source === "codex" || s.source === "cursor"
      ? [liveLinkedTurn(s, timestamps)] : await this.readLinkedTurns?.(scope.native) ?? [];
    const messages = !hooks || ids.some(id => !scope.links.get(id))
      ? projectMessages(s, s.messages.map(m => ({ ...m, content: cleanContent(m) })), timestamps) : [];
    const submissions = await Promise.all(ids.map(async project_id => {
      if (!await this.canSubmitTask(a, project_id, s)) return null;
      const link = scope.links.get(project_id);
      if (link && hooks) {
        const start = s.messages.find(m => m.role === "user")?.chat_time;
        const turn = linkedTurns.find(t => t.id === s.submission_id)
          ?? (start && linkedTurns.find(t => linkedTurnStart(t) === start));
        if (!turn || !await this.queueLinkedTurns(project_id, a.credential, scope.native, [turn], link.groupId, "live")) return null;
        return this.deliverLinkedTurn(a, project_id, scope.native, turn.id);
      }
      if (!messages.length) return null;
      return this.submit(a, s, project_id, messages);
    }));
    if (this.current()?.id !== a.id) throw error("unauthorized", "Account changed");
    const visible = await this.scope.projects(a.id, s, s.turn_id);
    return { submissions: submissions.flat().filter((row): row is Data => row !== null && visible.includes(String(row.project_id))) };
  }

  private async deliverLinkedTurn(a: Account, project: string, session: Session, turn: string): Promise<Data | null> {
    const submission = linkedSubmission(session, turn, project);
    const receipt = this.db.prepare("SELECT result FROM project_memory_submissions WHERE account=? AND project=? AND submission=?");
    const head = this.db.prepare(`SELECT submission,retry_at FROM project_memory_submissions
      WHERE account=? AND project=? AND linked_conversation=? AND request IS NOT NULL ORDER BY rowid LIMIT 1`)
      .get(a.id, project, conversationId(session));
    // Only dispatch the head of this thread. Don't make a hook wait for
    // unrelated imports or bypass the queue's backoff and receipt checks.
    const firstPart = hash([submission, "part", 0]);
    if (head?.retry_at != null && (head.submission === submission || head.submission === firstPart) && Number(head.retry_at) <= Date.now()) {
      return this.sendSubmission(a, project, head.submission);
    }
    const result = receipt.get(a.id, project, submission) ?? receipt.get(a.id, project, firstPart);
    return result ? JSON.parse(String(result.result)) as Data : null;
  }

  private canSubmitTask(account: Account, project: string, session: Session) {
    if (this.taskAccess && (session.source === "memmy-agent" || session.source === "memmy")) {
      return this.taskAccess(project, account.credential, session);
    }
    return true;
  }

  async addManual(a: Account, input: ManualProjectAdd) {
    if (this.localOnly()) return { submissions: [] };
    const turn_id = `manual:${input.memory_id}`;
    const session = this.scope.workspaceSession(a.id, { source: input.source, conversation_id: input.conversation_id ?? turn_id });
    // A working directory supplied by the command must not override the scope of an open conversation.
    const scope = this.scope.hasLocation(a.id, session) ? session
      : { source: input.source, conversation_id: turn_id, cwd: input.cwd,
        native_conversation_id: input.source === "codex" ? input.conversation_id : undefined };
    this.scope.open(a.id, scope);
    await this.scope.projects(a.id, scope, turn_id, true);
    return this.add(a, {
      ...scope, turn_id, submission_id: turn_id,
      messages: [{ role: "user", content: input.content, chat_time: input.chat_time }]
    }, "manual");
  }

  /** Persist the whole snapshot in chat order before the first request can reach MemOS. */
  async queueLinkedTurns(project: string, credential: string, session: Session, turns: readonly LinkedMemoryTurn[],
    groupId: string | null, mode: "scan" | "live" | "rejected" = "scan"): Promise<boolean> {
    const account = this.account();
    if (account.credential !== credential || this.localOnly()) return false;
    const link = { groupId };
    const tokenizer = await addEncoder();
    if (await this.linkAccess(account, project, session, link) !== "linked") return false;
    if (this.current()?.credential !== credential || this.localOnly()) return false;
    // MemOS appends the next message_seq for each Add. Order the whole snapshot before sending the first turn.
    const ordered = turns.map(turn => ({ turn, start: linkedTurnStart(turn) }));
    ordered.sort((left, right) => (left.start ? Date.parse(left.start) : Infinity)
      - (right.start ? Date.parse(right.start) : Infinity));
    const conversation = conversationId(session);
    // A folder-bound hook may have written this turn before the user linked
    // the group. Its old submission key used the Memory runtime session ID.
    const aliases = new Set([session.conversation_id, session.source + "-memory-" + session.conversation_id]);
    for (const row of this.db.prepare(`SELECT conversation FROM project_memory_sessions
      WHERE account=? AND source=? AND native_conversation=?`).all(account.id, session.source, session.conversation_id)) {
      aliases.add(String(row.conversation));
    }
    const existing = this.db.prepare(`SELECT request IS NOT NULL AS pending,result,digest FROM project_memory_submissions
      WHERE account=? AND submission=? AND project=?`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { turn, start } of ordered) {
        const final = turn.messages.at(-1);
        if (final?.role !== "assistant" || !final.content.trim() || final.tool_calls) continue;
        const s = { ...session, turn_id: `linked:${turn.id}` };
        const envelope = {
          project_ids: [project], submission_id: linkedSubmission(session, turn.id, project),
          source: s.source, conversation_id: conversation
        };
        // A previous version may already have submitted the entire turn.
        // Never append new fragments to an accepted or uncertain original.
        const original = existing.get(account.id, envelope.submission_id, project);
        const receipt = original && JSON.parse(String(original.result));
        if (original?.pending || stopDelivery(receipt)) continue;
        if (!original && [...aliases].some(alias => {
          const old = existing.get(account.id, hash([session.source, alias, turn.id, project]), project);
          if (!old) return false;
          const result = JSON.parse(String(old.result));
          return old.pending || accepted(result) || result.status === "acceptance_unknown";
        })) continue;
        const messages = projectMessages(s, linkedMessages(turn, start));
        const reply = messages.at(-1);
        if (!messages.some(message => message.role === "user") || reply?.role !== "assistant"
          || !reply.content || reply.tool_calls?.length) continue;
        const prepared = messages.filter(message => message.role !== "tool" || message.content)
          .map((message, index) => message.role === "user"
            ? { ...message, content: projectQueryContent(message.content, index === 0 ? turn.images : undefined) }
            : message);
        const batches = addBatches({ ...envelope, messages: prepared }, tokenizer);
        if (batches.length > 1 && receipt?.status === "acceptance_unknown") continue;
        const partId = (index: number) => hash([envelope.submission_id, "part", index]);
        // A split snapshot was persisted atomically. A new split boundary must
        // never turn a previously delivered part into a fresh submission.
        const split = existing.get(account.id, partId(0), project);
        if (batches.length === 1 && split) continue;
        for (const [i, batch] of batches.entries()) {
          const body = { ...envelope, messages: batch };
          if (batches.length > 1) {
            body.submission_id = partId(i);
            if (split && !existing.get(account.id, body.submission_id, project)) continue;
          } else if (receipt?.error === "invalid_argument" && original?.digest !== hash(body)) {
            // The old text-only payload was definitively rejected. A corrected
            // file reference or multimodal payload needs a fresh idempotency key.
            body.submission_id = hash([envelope.submission_id, "corrected", hash(body)]);
          }
          this.queueSubmission(account, project, { session: s, link, body },
            { rejectedOnly: mode === "rejected" || receipt?.retry_rejected === 1 });
        }
      }
      // If the turn disappeared or its payload changed we cannot prove which
      // content this receipt covers. Keep it for review without a recurring scan.
      if (mode !== "live") this.db.prepare(`UPDATE project_memory_submissions
        SET result=json_set(json_remove(result, '$.retry_rejected'), '$.requires_review', json('true'))
        WHERE account=? AND project=? AND linked_conversation=?
          AND json_valid(result) AND json_extract(result, '$.retry_rejected')=1`).run(account.id, project, conversation);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  /** Scans and the retry timer share the same workers. Only put each conversation's head
   * in the ready list. After delivery its next turn joins the back of the list. */
  async retryPending(signal?: AbortSignal) {
    const a = this.current();
    if (!a || this.localOnly() || signal?.aborted) return;
    const due = this.db.prepare(`SELECT account,submission,project,linked_conversation FROM project_memory_submissions AS entry
      WHERE account=? AND retry_at<=? AND request IS NOT NULL
      AND (linked_conversation IS NULL OR rowid=(SELECT MIN(head.rowid) FROM project_memory_submissions AS head
        WHERE head.account=entry.account AND head.project=entry.project AND head.linked_conversation=entry.linked_conversation
        AND head.request IS NOT NULL)) ORDER BY retry_at,rowid`).all(a.id, Date.now()) as Due[];
    for (const row of due) this.schedule(row);
    const count = Math.min(DELIVERY_WORKERS - this.workers.size, this.ready.size);
    for (let i = 0; i < count; i++) {
      const worker = this.deliver(signal).finally(() => this.workers.delete(worker));
      this.workers.add(worker);
    }
    await Promise.all(this.workers);
  }

  private schedule(row: Due) {
    const key = JSON.stringify([row.account, row.submission, row.project]);
    if (!this.pending.has(key)) this.ready.set(key, row);
  }

  private async deliver(signal?: AbortSignal) {
    while (this.ready.size && !signal?.aborted) {
      const [key, row] = this.ready.entries().next().value!;
      this.ready.delete(key);
      const a = this.current();
      if (!a || row.account !== a.id || this.localOnly()) continue;
      const { project, submission, linked_conversation } = row;
      await this.sendSubmission(a, project, submission).catch(e => {
        console.warn("Project memory delivery failed", { project, submission, code: codeOf(e) });
      });
      if (!linked_conversation) continue;
      const head = this.db.prepare(`SELECT account,submission,project,linked_conversation,retry_at
        FROM project_memory_submissions WHERE account=? AND project=? AND linked_conversation=?
        AND request IS NOT NULL ORDER BY rowid LIMIT 1`).get(a.id, project, linked_conversation);
      if (head && head.submission !== submission && head.retry_at !== null && Number(head.retry_at) <= Date.now()) {
        this.schedule(head as Due);
      }
    }
  }

  private linkAccess(a: Account, project: string, session: Session, link: NonNullable<Submission["link"]>) {
    return this.linkedSessionAccess?.(project, a.credential, {
      sourceId: session.source, conversationId: session.conversation_id, groupId: link.groupId
    });
  }

  private async submit(a: Account, s: ProjectAdd, project: string, messages: ReturnType<typeof projectMessages>) {
    const session = { source: s.source, conversation_id: s.conversation_id, turn_id: s.turn_id };
    const submission = hash([s.source, s.conversation_id, s.submission_id, project]);
    const body = { project_ids: [project], submission_id: submission, source: s.source,
      conversation_id: conversationId(s), messages, domains: s.domains };
    const batches = addBatches(body, await addEncoder());
    if (batches.length === 1) {
      this.queueSubmission(a, project, { session, body: { ...body, messages: batches[0] } }, { digest: hash(body) });
      return [await this.sendSubmission(a, project, submission, true)];
    }

    // Keep the original identity and whole-request digest on part zero. An old
    // unsplit receipt must never be followed by a new set of fragments.
    const digest = hash(body);
    const lookup = this.db.prepare(`SELECT digest,result,linked_conversation,retry_at,request IS NOT NULL AS pending
      FROM project_memory_submissions WHERE account=? AND project=? AND submission=?`);
    const existing = lookup.get(a.id, project, submission);
    if (existing && existing.digest !== digest) throw error("conflict", "Submission ID already used with different messages");
    if (existing && !existing.linked_conversation) {
      const receipt = JSON.parse(String(existing.result));
      if (existing.pending || stopDelivery(receipt) || receipt.status === "acceptance_unknown") return [receipt];
    }

    // Use the ordered queue for this one Add. The bare hash cannot collide
    // with a linked source:conversation key. Authorization still uses session.
    const ids = batches.map((_, i) => i ? hash([submission, "part", i]) : submission);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [i, batch] of batches.entries()) {
        this.queueSubmission(a, project, { session, body: { ...body, submission_id: ids[i], messages: batch } },
          { group: submission, digest: i === 0 ? digest : undefined });
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }

    // Persist all parts before the first POST. Leave the tail queued behind
    // an uncertain or rate-limited head, including across a process restart.
    const results: Data[] = [];
    let blocked = false;
    for (const [i, id] of ids.entries()) {
      const row = lookup.get(a.id, project, id)!;
      const pending = this.pending.get(JSON.stringify([a.id, id, project]));
      if (!blocked && row.pending && (pending || Number(row.retry_at) <= Date.now())) {
        results.push(await this.sendSubmission(a, project, id, i === 0));
        blocked = Boolean(lookup.get(a.id, project, id)?.pending);
      } else {
        results.push(JSON.parse(String(row.result)));
        if (row.pending) blocked = true;
      }
    }
    return results;
  }

  private queueSubmission(a: Account, project: string, request: Submission,
    { rejectedOnly, group, digest = hash(request.body) }: { rejectedOnly?: boolean; group?: string; digest?: string } = {}): string {
    const { session, body, link } = request;
    const submission = String(body.submission_id);
    const key = [a.id, submission, project];
    const stored = this.db.prepare("SELECT digest,result,request,linked_conversation FROM project_memory_submissions WHERE account=? AND submission=? AND project=?").get(...key);
    const previous: Data | undefined = stored ? JSON.parse(String(stored.result)) : undefined;
    if (stored && stored.digest !== digest) {
      if (link) return submission;
      throw error("conflict", "Submission ID already used with different messages");
    }
    if (stopDelivery(previous)) return submission;
    // Unlinking removes pending bodies. Relinking an uncertain turn can only
    // restore the original payload for a fresh receipt check.
    if (link && (previous?.retry_rejected === 1 || (!rejectedOnly && previous?.status === "acceptance_unknown"))) {
      if (!stored || stored.request || stored.linked_conversation !== conversationId(session)) return submission;
      // Consume the upgrade marker and persist the lookup requirement together.
      // A crash or lost response must resume with GET under the original key.
      this.db.prepare(`UPDATE project_memory_submissions SET request=?, result=?, attempts=0, retry_at=0
        WHERE account=? AND submission=? AND project=? AND request IS NULL`).run(
        JSON.stringify({ ...request, link: { ...link, recovery: true } }),
        previous.status === "acceptance_unknown" ? String(stored.result)
          : JSON.stringify({ project_id: project, submission_id: submission, status: "acceptance_unknown" }), ...key);
      return submission;
    }
    // An associated session can be rescanned while its original snapshot is still in flight.
    if (link && (rejectedOnly || stored?.request
      || ["invalid_argument", "conflict"].includes(String(previous?.error)))) return submission;
    this.db.prepare(`INSERT INTO project_memory_submissions(account,submission,project,digest,result,request,retry_at,linked_conversation)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,submission,project) DO UPDATE SET request=excluded.request,
      retry_at=excluded.retry_at,linked_conversation=excluded.linked_conversation WHERE project_memory_submissions.request IS NULL`)
      .run(...key, digest, JSON.stringify({ project_id: project, submission_id: submission, status: "queued" }),
        JSON.stringify(request), Date.now(), link ? conversationId(session) : group ?? null);
    return submission;
  }

  private sendSubmission(a: Account, project: string, submission: string, taskChecked = false): Promise<Data> {
    const key = [a.id, submission, project];
    const pendingKey = JSON.stringify(key);
    const pending = this.pending.get(pendingKey);
    if (pending) return pending;
    const stored = this.db.prepare("SELECT result,request,attempts FROM project_memory_submissions WHERE account=? AND submission=? AND project=?").get(...key)!;
    const previous: Data = JSON.parse(String(stored.result));
    if (!stored.request) return Promise.resolve(previous);
    if (stopDelivery(previous)) {
      // A legacy row can still have a pending request alongside a final receipt.
      this.db.prepare("UPDATE project_memory_submissions SET request=NULL,retry_at=NULL WHERE account=? AND submission=? AND project=?").run(...key);
      return Promise.resolve(previous);
    }
    const { session, body, link } = JSON.parse(String(stored.request)) as Submission;
    const started = Date.now();
    const unknown = { project_id: project, submission_id: submission, status: "acceptance_unknown" };
    const save = (result: Data) => {
      const row = { ...result, project_id: project, submission_id: submission };
      const retry = !stopDelivery(result) && (result.status === "acceptance_unknown"
        || result.error === "rate_limited" || (Boolean(link) && result.error === "unauthorized"));
      const delay = Math.min(300_000, 5_000 * 2 ** Math.min(6, Number(stored.attempts)));
      this.db.prepare("UPDATE project_memory_submissions SET result=?, attempts=attempts+1, retry_at=CASE WHEN request IS NULL THEN NULL ELSE ? END, request=CASE WHEN ? THEN request ELSE NULL END WHERE account=? AND submission=? AND project=?")
        .run(JSON.stringify(row), retry ? Date.now() + delay : null, Number(retry), ...key);
      if (link || session.source === "codex") {
        recordProjectCall(this.db, { account: a.id, source: session.source, conversation: conversationId(session),
          operation: "add:" + submission + ":" + project, projects: [project], tool: "memory_add", started, count: accepted(result) ? 1 : 0,
          status: accepted(result) ? "accepted" : result.status === "failed" ? "failed" : "unknown" });
      }
      return row;
    };
    // A confirmed ambiguous write must never be POSTed again. Keep its receipt and
    // digest for review, but let later linked turns progress. Older gateways don't
    // distinguish an active write, so allow several successful lookups first.
    const unresolved = (receipt: Data, lookup: boolean) => {
      if (!link || receipt.status !== "acceptance_unknown") return save(unknown);
      const checks = !lookup || receipt.in_flight === true ? 0 : Number(previous.unknown_checks ?? 0) + 1;
      if (receipt.in_flight === false || checks >= LEGACY_UNKNOWN_CHECKS) {
        console.warn("Project memory submission needs review", { project, submission });
        return save({ ...unknown, requires_review: true });
      }
      return save({ ...unknown, unknown_checks: checks });
    };
    const authorized = async () => {
      if (!link) {
        // Queued submissions may predate a mode change (or the introduction of sharing modes).
        if ((taskChecked || await this.canSubmitTask(a, project, session))
          && (await this.scope.projects(a.id, session, session.turn_id)).includes(project)) {
          taskChecked = false;
          return true;
        }
        this.db.prepare("UPDATE project_memory_submissions SET request=NULL,retry_at=NULL WHERE account=? AND submission=? AND project=?").run(...key);
        return false;
      }
      const access = await this.linkAccess(a, project, session, link);
      if (access === "linked" && !this.localOnly() && this.current()?.credential === a.credential) return true;
      if (access === "unlinked") {
        this.db.prepare("UPDATE project_memory_submissions SET request=NULL,retry_at=NULL WHERE account=? AND project=? AND linked_conversation=?")
          .run(a.id, project, conversationId(session));
      } else {
        this.db.prepare("UPDATE project_memory_submissions SET retry_at=? WHERE account=? AND submission=? AND project=? AND request IS NOT NULL")
          .run(Date.now() + 10_000, ...key);
      }
      return false;
    };
    const run = async () => {
      let lookingUp = previous.status === "acceptance_unknown" || link?.recovery === true;
      try {
        if (lookingUp) {
          if (!await authorized()) return unknown;
          const status = await this.request(a, "submissions/" + segment(submission) + "?project_id=" + segment(project));
          if (((link?.recovery || status.project_id != null) && status.project_id !== project)
            || ((link?.recovery || status.submission_id != null) && status.submission_id !== submission)) {
            return save({ ...unknown, requires_review: true });
          }
          if (accepted(status)) return save(status);
          if (status.requires_review || (status.status === "not_accepted" && status.in_flight === true)
            || (link?.recovery && status.status !== "not_accepted" && status.status !== "acceptance_unknown")) {
            return save({ ...unknown, requires_review: true });
          }
          if (status.status !== "not_accepted") return unresolved(status, true);
          lookingUp = false;
        }
        if (!await authorized()) return unknown;
        const marked = this.db.prepare("UPDATE project_memory_submissions SET result=?,retry_at=? WHERE account=? AND submission=? AND project=? AND request IS NOT NULL")
          .run(JSON.stringify(unknown), Date.now() + 30_000, ...key);
        if (!marked.changes) return unknown;
        const messages = rows(body.messages).map(wireMessage);
        const result = await this.request(a, "add", { ...body, messages });
        return accepted(result) ? save(result) : unresolved(result, false);
      } catch (e) {
        const code = codeOf(e);
        if (lookingUp) {
          if (link?.recovery && (code === "not_found" || code === "forbidden")) return save({ ...unknown, requires_review: true });
          return save(previous);
        }
        if (code === "conflict" && !link) { save({ status: "failed", error: code }); throw e; }
        if (["invalid_argument", "input_token_limit_exceeded", "unauthorized", "forbidden", "not_found", "conflict", "rate_limited"].includes(code)) {
          return save({ status: "failed", error: code });
        }
        return save(unknown);
      }
    };
    const promise = run().finally(() => this.pending.delete(pendingKey));
    this.pending.set(pendingKey, promise);
    return promise;
  }

  async topics(a: Account, input: { project_id: string; page: number; size: number }) {
    const data = await this.request(a, "topics", input);
    const { topic_detail_list, ...page } = data;
    const topics = records.parse(topic_detail_list ?? data.topics);
    if (topics.some(t => t.project_id !== input.project_id)) throw error("not_found", "Project mismatch");
    return { page: input.page, size: input.size, ...page, topics };
  }

  async conversation(a: Account, input: { project_id: string; conversation_id: string }) {
    return this.request(a, "get/message", { ...input, message_limit_number: 200 });
  }

  async detail(a: Account, type: "topics" | "status", id: string, project?: string) {
    const data = await this.request(a, type + "/" + segment(id) + (project ? "?project_id=" + segment(project) : ""));
    if (type === "topics" && (data.project_id !== project || (data.id ?? data.topic_id) !== id)) throw error("not_found", "Topic unavailable");
    if (type === "status" && data.task_id !== id) throw error("not_found", "Task unavailable");
    return data;
  }

  async deleteTopic(a: Account, input: { project_id: string; topic_id: string }) {
    await this.request(a, "topics/delete", input);
    return { ok: true as const };
  }

  async readWorkspaceItem(a: Account, s: WorkspaceRead) {
    const session = s.conversation_id ? { source: s.source, conversation_id: s.conversation_id } : undefined;
    if (session && s.turn_id) {
      return this.readTurnItem(a, { ...session, turn_id: s.turn_id, memory_id: s.memory_id, project_id: s.project_id });
    }
    const allowed = async () => (await this.scope.workspaceProjects(a.id, s.cwd, session))
      .filter(project => !s.project_id || project === s.project_id);
    const item = await this.findScopedItem(a, s.memory_id, await allowed(), allowed);
    if (!item) throw error("not_found", "Project memory is unavailable in this workspace");
    return item;
  }

  private async findScopedItem(a: Account, id: string, projects: string[], allowed: () => Promise<string[]>) {
    const matches = await Promise.all(projects.map(async project => {
      try {
        return await this.item(a, project, id);
      } catch (cause) {
        if (codeOf(cause) !== "not_found" && codeOf(cause) !== "forbidden") throw cause;
        return undefined;
      }
    }));
    const current = await allowed();
    const visible = matches.filter(item => item && current.includes(String(item.project_id)));
    if (visible.length > 1) throw error("conflict", "Ambiguous project memory ID");
    return visible[0];
  }

  async readTurnItem(a: Account, s: TurnRead) {
    const allowed = () => this.scope.projects(a.id, s, s.turn_id);
    const scopedProjects = (await allowed()).filter(project => !s.project_id || project === s.project_id);
    if (!scopedProjects.length) throw error("not_found", "Item outside this turn's projects");
    const refs = this.db.prepare(`SELECT project,origin,kind FROM project_memory_references
      WHERE account=? AND source=? AND conversation=? AND turn=? AND memory=?`)
      .all(a.id, s.source, s.conversation_id, s.turn_id, s.memory_id)
      .filter(ref => scopedProjects.includes(String(ref.project)));
    if (refs.length > 1) throw error("conflict", "Ambiguous project reference; specify the source conversation and kind");
    const ref = refs[0];
    const project = ref ? String(ref.project) : s.project_id;
    if (!project && !s.source_read && isStructuredProjectMemoryId(s.memory_id)) {
      const item = await this.findScopedItem(a, s.memory_id, scopedProjects, allowed);
      if (item) return item;
    }
    if (!project) throw error("not_found", "Project memory ID is unavailable in this turn");
    const origin = ref?.origin ? String(ref.origin) : undefined;
    const kind = ref && ref.kind !== "item" ? String(ref.kind) : undefined;
    if (s.source_read && kind !== "window" && kind !== "message") throw error("not_found", "Source unavailable in this turn");
    if (!s.source_read) {
      const item = await this.item(a, project, s.memory_id, origin, kind).catch(async cause => {
        if (codeOf(cause) !== "not_found" || kind !== "message" || !origin || !s.recall_query || !(await allowed()).includes(project)) throw cause;
        return this.recallMessage(a, s, project, origin, s.recall_query);
      });
      if ((await allowed()).includes(project)) return item;
      throw error("not_found", "Item outside this turn's projects");
    }
    const source = s.source_read;
    if (kind === "window") {
      const item = await this.item(a, project, s.memory_id, origin, kind);
      const window = record.parse(item.content);
      if (!rows(window.source_refs).some(r => r.message_id === source.message_id && r.source_path === source.source_path)) {
        throw error("not_found", "Source is outside the window");
      }
    } else if (source.message_id !== s.memory_id) {
      throw error("not_found", "Source is outside the message");
    }
    const content = await this.request(a, "read-message", {
      project_id: project, conversation_key: origin, ...source
    });
    const returned = record.parse(content.source_ref);
    if (!(await allowed()).includes(project) || content.conversation_key !== origin || returned.message_id !== source.message_id ||
        returned.source_path !== source.source_path || returned.start !== source.start) {
      throw error("not_found", "Project source mismatch");
    }
    return { project_id: project, memory_id: s.memory_id, kind: "source", content };
  }

  private async recallMessage(a: Account, s: TurnRead, project: string, origin: string, query: string) {
    // Some MemOS search hits use IDs that the original-message store cannot
    // resolve. Reuse the original search, but return only the recorded match.
    const key = hash([a.id, a.credential, s.source, s.conversation_id, s.turn_id, project, query]);
    let lookup = this.recallLookups.get(key);
    if (!lookup) {
      lookup = this.request(a, "search", {
        project_ids: [project], conversation_id: conversationId(s), query, limit: 30
      }).then(data => rows(record.parse(data.project_mem).messages))
        .finally(() => this.recallLookups.delete(key));
      this.recallLookups.set(key, lookup);
    }
    const matches = (await lookup).filter(row => row.project_id === project && row.message_id === s.memory_id &&
      (row.conversation_key ?? row.conversation_id) === origin && typeof row.content === "string" && row.content.trim());
    if (matches.length !== 1) throw error("not_found", "Project recall message unavailable");
    const match = matches[0]!;
    return { project_id: project, memory_id: s.memory_id, kind: "message", content: match.content, chat_time: match.chat_time };
  }

  async item(a: Account, project: string, id: string, origin?: string, kind?: string) {
    const params = new URLSearchParams({ project_id: project });
    if (origin) params.set("source_conversation_id", origin);
    if (kind) params.set("kind", kind);
    const data = await this.request(a, "items/" + segment(id) + "?" + params);
    if (data.project_id !== project) throw error("not_found", "Project memory item unavailable");
    // The gateway adds project_id after authorizing the algorithm's single detail object.
    if (data.id === id && !origin && !kind && data.space_id && !data.memory_id) {
      let detailKind: string;
      if (data.item_type === "episode") detailKind = "episode";
      else if (Array.isArray(data.decisions)) detailKind = "topic";
      else if (typeof data.topic_id === "string" && typeof data.time === "string") {
        if (data.card) detailKind = "experience";
        else if (data.source) detailKind = "decision";
        else detailKind = "timeline";
      } else throw error("memory_layer_unavailable", "Invalid project memory detail");
      return { project_id: project, memory_id: id, kind: detailKind, content: data };
    }
    const content = record.safeParse(data.content);
    const source = data.conversation_key ?? (content.success ? content.data.conversation_key : undefined);
    if ((origin && origin !== source) || (kind && data.kind !== kind)) throw error("not_found", "Project evidence mismatch");
    if (data.memory_id !== id) throw error("not_found", "Project memory item unavailable");
    if (!("content" in data)) throw error("memory_layer_unavailable", "Missing project memory content");
    return data;
  }
}
