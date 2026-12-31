import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { projectQuestionText, redactSecrets } from "@memmy/agent-source-core";
import { interleaveProjectHits } from "../../shared/project-search.js";
import { currentSessionGroup, MAX_READ_MANY, type LocalSessionReader } from "../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { linkedSourceIds, type ExplicitSessionLink, sessionKey, type CollabLinks, type CollabService, type LinkCandidate } from "../collab-service.js";
import { id, type Session } from "./contracts.js";
import type { LinkedScopes } from "./scope.js";
import { conversationId, type ProjectMemoryService } from "./service.js";

const selectionSchema = z.object({
  groups: z.array(z.object({ sourceId: z.string(), groupId: z.string(), excluded: z.array(z.string()) })),
  sessions: z.array(z.object({ sourceId: z.string(), conversationId: z.string() }))
});
const legacySchema = z.object({ accountId: id, projectId: id, memoryLinks: selectionSchema.optional() });

interface Options {
  db: DatabaseSync;
  memory: ProjectMemoryService;
  collab: Pick<CollabService, "getLinks" | "listLocalSessions">;
  reader: LocalSessionReader;
  getCollabAccount(): { accountId: string; credential: string } | null;
  agentAccess(): Promise<{ granted: boolean; disabledAgents: readonly string[] }>;
  legacyProjectsDir?: string;
}

function selected(links: CollabLinks, identity: LinkCandidate): boolean {
  const group = links.groups.find(g => g.sourceId === identity.sourceId && g.groupId === identity.groupId);
  if (group) return !group.excluded.includes(identity.conversationId);
  return links.sessions.some(s => s.sourceId === identity.sourceId && s.conversationId === identity.conversationId);
}

export class LinkedProjectMemory {
  private running?: Promise<void>;
  private readonly migratedAccounts = new Set<string>();

  constructor(private readonly options: Options) {
    options.memory.scope.setLinkedScopes((account, session) => this.resolveScopes(account, session));
    options.memory.setLinkedTurnReader(async ({ source, conversation_id }) => {
      const batch = await options.reader.readMany({ sourceId: source, conversationIds: [conversation_id], projectMemory: true });
      const session = batch.sessions.find(s => s.sourceId === source && s.conversationId === conversation_id);
      return session?.turns.flatMap(turn => turn.projectMemory ? [turn.projectMemory] : []) ?? [];
    });
    options.memory.setLinkedSessionAccess(async (project, credential, identity) => {
      if (options.getCollabAccount()?.credential !== credential) return "paused";
      const access = await options.agentAccess();
      const links = await options.collab.getLinks(project);
      const { id: account, credential: activeCredential } = options.memory.account();
      if (activeCredential !== credential) return "paused";
      const saved = this.readSelection(account, project);
      // Requests staged by older versions already have consent. Every send still checks the current association.
      const allowed = (groupId: string | null) => {
        const candidate = { ...identity, groupId };
        return selected(links, candidate) && (!saved || selected(saved, candidate));
      };
      if (!allowed(identity.groupId)) return "unlinked";
      if (!access.granted || access.disabledAgents.includes(identity.sourceId)) return "paused";
      // A single-session grant survives a move or a missing transcript. A group grant must
      // still cover this exact thread, even when retrying a request staged by an older client.
      const excluded = [links, saved].some(selection => selection?.groups.some(group =>
        group.sourceId === identity.sourceId && group.excluded.includes(identity.conversationId)));
      if (allowed(null) && !excluded) return "linked";
      const groupId = await currentSessionGroup(options.reader, identity);
      if (groupId === undefined) return "paused";
      if (allowed(groupId)) return "linked";
      // Dropping queued turns must allow a later move back without another message.
      // Already accepted turns keep their receipts.
      options.db.prepare(`UPDATE project_memory_linked_projects
        SET checkpoints=json_remove(checkpoints, '$.' || json_quote(?)) WHERE account=? AND project=?`)
        .run(sessionKey(identity), account, project);
      return "unlinked";
    });
  }

  private async resolveScopes(account: string, native: Session): Promise<LinkedScopes> {
    const { db, memory, getCollabAccount, agentAccess, reader, collab } = this.options;
    const { source: sourceId, conversation_id: conversationId } = native;
    const result: LinkedScopes = new Map();
    if (sourceId === "memmy-agent" || sourceId === "memmy") return result;
    await this.restoreSelections();
    const rows = db.prepare("SELECT project,selection,revision FROM project_memory_linked_projects WHERE account=? ORDER BY project").all(account);
    const selections = rows.flatMap(row => {
      const saved = selectionSchema.parse(JSON.parse(String(row.selection)));
      if (!saved.groups.some(g => g.sourceId === sourceId) && !saved.sessions.some(s => s.sourceId === sourceId)) return [];
      const project = String(row.project);
      result.set(project, null);
      return [{ project, saved, revision: Number(row.revision) }];
    });
    // A v2 session without its host key cannot prove it is not excluded.
    // Folder-only manual lookups also cannot impersonate a linked thread.
    if (!selections.length || /^session_[\da-f]{20}$/u.test(conversationId) || conversationId.startsWith("manual:")) return result;
    const active = memory.account();
    const current = () => active.id === account && getCollabAccount()?.credential === active.credential
      && memory.account().credential === active.credential;
    const access = await agentAccess();
    if (!current() || !access.granted || access.disabledAgents.includes(sourceId)) return result;
    // The launch folder is only a hint for older Codex hosts without a membership index.
    const directory = native.cwd ?? (native.workspace_roots?.length === 1 ? native.workspace_roots[0]! : null);
    const needsGroup = selections.some(({ saved }) => saved.groups.some(g => g.sourceId === sourceId));
    const currentGroup = needsGroup ? await currentSessionGroup(reader, { sourceId, conversationId }, directory) : undefined;
    const identity = { sourceId, conversationId, groupId: currentGroup ?? null };
    await Promise.all(selections.map(async ({ project, saved, revision }) => {
      if (!selected(saved, identity)) return;
      const links = await collab.getLinks(project);
      if (!current() || !selected(links, identity)) return;
      if (currentGroup === undefined && [saved, links].some(selection => selection.groups.some(group =>
        group.sourceId === sourceId && group.excluded.includes(conversationId)))) return;
      const individual = { ...identity, groupId: null };
      result.set(project, { revision, groupId: selected(saved, individual) && selected(links, individual) ? null : identity.groupId });
    }));
    return result;
  }

  /** The picker calls this after saving the collaboration selection through its original route. */
  /** Save the picker's selection or add just the conversation named by the CLI. */
  async save(project: string, session?: Omit<ExplicitSessionLink, "projectId">): Promise<void> {
    const { id: account, credential } = this.options.memory.account();
    const collaborationAccount = this.options.getCollabAccount();
    const access = collaborationAccount?.credential === credential && await this.options.agentAccess();
    if (!access || !access.granted
      || (session && (session.accountId !== collaborationAccount?.accountId || access.disabledAgents.includes(session.sourceId)))) {
      throw Object.assign(new Error("Project memory cannot read linked sessions"), { code: "forbidden" });
    }
    const selection = await this.options.collab.getLinks(project);
    if (this.options.getCollabAccount()?.credential !== credential || this.options.memory.account().id !== account) {
      throw Object.assign(new Error("Account changed"), { code: "unauthorized" });
    }
    if (session) {
      const key = sessionKey(session);
      const currentLink = selection.sessions.find(link => sessionKey(link) === key);
      if (!currentLink) throw Object.assign(new Error("Session is no longer linked"), { code: "not_found" });
      const saved = this.readSelection(account, project) ?? { groups: [], sessions: [] };
      if (saved.sessions.some(link => sessionKey(link) === key)) return;
      saved.sessions.push(currentLink);
      this.options.db.prepare(`INSERT INTO project_memory_linked_projects(account,project,selection) VALUES(?,?,?)
        ON CONFLICT(account,project) DO UPDATE SET selection=excluded.selection`)
        .run(account, project, JSON.stringify(saved));
      return;
    }
    this.options.db.prepare(`INSERT INTO project_memory_linked_projects(account,project,selection) VALUES(?,?,?)
      ON CONFLICT(account,project) DO UPDATE SET selection=excluded.selection, checkpoints='{}', revision=revision+1
      WHERE project_memory_linked_projects.selection<>excluded.selection`)
      .run(account, project, JSON.stringify(selection));
  }

  sync(): Promise<void> {
    return this.running ??= this.scan().finally(() => { this.running = undefined; });
  }

  /** Collaboration access grants only explicitly associated threads, never personal memory or a bare cwd. */
  async codexPrompt(input: { conversation_id: string; cwd?: string; turn_id: string; query: string }) {
    const { memory } = this.options;
    const account = memory.hookAccount();
    if (!account) return [];
    const session = { source: "codex", conversation_id: input.conversation_id, cwd: input.cwd };
    const scopes = await this.resolveScopes(account.id, session);
    if (![...scopes.values()].some(Boolean)) return [];
    const query = redactSecrets(projectQuestionText(input.query)).trim();
    if (!query) return [];
    const result = await memory.search(account, {
      ...session, native_conversation_id: session.conversation_id, turn_id: "project:" + input.turn_id, query, limit: 5
    }, true);
    // Only textual evidence may cross the hook boundary. No tool traces, attachments or raw gateway response.
    const { decisions, ...other } = result.project_mem;
    // A space with only message hits must still get a turn before topics fill the hook's budget.
    const hits = [decisions ?? [], ...Object.values(other)].flat().flatMap(item => {
      if (item.role === "tool") return [];
      const conflicts = Array.isArray(item.conflicts) ? item.conflicts.flatMap(version =>
        typeof version?.content === "string" && version.content.trim() ? ["Conflicting decision: " + version.content] : []) : [];
      const text = [item.topic_name, item.content || item.topic_summary, item.task_intent, ...conflicts]
        .filter((v): v is string => typeof v === "string" && !!v.trim()).join(" ").trim();
      return text ? [{ project_id: item.project_id, text: text.slice(0, 1200) }] : [];
    });
    return [...new Set(interleaveProjectHits(hits).map(hit => hit.text))].slice(0, 5);
  }

  /** Stop is only a wakeup. Read completed native turns from the verified local transcript, never from stdin. */
  async codexStop(input: { conversation_id: string; cwd?: string }) {
    const { memory, reader } = this.options;
    const account = memory.hookAccount();
    if (!account) return false;
    const session = { source: "codex", ...input };
    const scopes = await this.resolveScopes(account.id, session);
    if (![...scopes.values()].some(Boolean)) return false;
    const batch = await reader.readMany({ sourceId: "codex", conversationIds: [input.conversation_id], projectMemory: true });
    const local = batch.sessions.find(s => s.sourceId === "codex" && s.conversationId === input.conversation_id);
    if (!local) return false;
    const turns = local.turns.flatMap(t => t.projectMemory ? [t.projectMemory] : []);
    if (!turns.length) return false;
    let queued = false;
    for (const [project, link] of scopes) {
      if (!link || (link.groupId && link.groupId !== local.group?.id)) continue;
      if (await memory.queueLinkedTurns(project, account.credential, session, turns, link.groupId)) queued = true;
    }
    return queued;
  }

  async restoreSelections(): Promise<void> {
    const { legacyProjectsDir, db, getCollabAccount, memory } = this.options;
    const collaboration = getCollabAccount();
    if (!legacyProjectsDir || !collaboration) return;
    const { id: account, credential } = memory.account();
    if (collaboration.credential !== credential || this.migratedAccounts.has(account)) return;
    const directories = await readdir(legacyProjectsDir, { withFileTypes: true }).catch(() => []);
    for (const directory of directories) {
      if (!directory.isDirectory()) continue;
      const contents = await readFile(join(legacyProjectsDir, directory.name, "links.json"), "utf8").catch(() => "");
      let data: unknown;
      try { data = JSON.parse(contents); } catch { continue; }
      const legacy = legacySchema.safeParse(data);
      if (!legacy.success || legacy.data.accountId !== collaboration.accountId) continue;
      // A saved memory selection (including an empty one) takes precedence
      // over older collaboration-only picks. Never infer a group from paths,
      // uploaded history, or the number of individually selected threads.
      const selection = legacy.data.memoryLinks ?? selectionSchema.safeParse(data).data;
      if (!selection || (!selection.groups.length && !selection.sessions.length && !legacy.data.memoryLinks)) continue;
      db.prepare("INSERT OR IGNORE INTO project_memory_linked_projects(account,project,selection) VALUES(?,?,?)")
        .run(account, legacy.data.projectId, JSON.stringify(selection));
    }
    this.migratedAccounts.add(account);
  }

  private readSelection(account: string, project: string): CollabLinks | undefined {
    const row = this.options.db.prepare("SELECT selection FROM project_memory_linked_projects WHERE account=? AND project=?")
      .get(account, project);
    return row ? selectionSchema.parse(JSON.parse(String(row.selection))) : undefined;
  }

  private async scan(): Promise<void> {
    const { collab, reader, memory, db, getCollabAccount, agentAccess } = this.options;
    const collaboration = getCollabAccount();
    if (!collaboration) return;
    const { id: account, credential } = memory.account();
    if (collaboration.credential !== credential) return;
    await this.restoreSelections();
    const access = await agentAccess();
    if (!access.granted) return;
    const projects = db.prepare("SELECT project,selection,checkpoints FROM project_memory_linked_projects WHERE account=?")
      .all(account);
    if (!projects.length) return;
    const configured = projects.map(row => ({ row, selection: selectionSchema.parse(JSON.parse(String(row.selection))) }));
    const sources = linkedSourceIds(configured.map(p => p.selection), access.disabledAgents);
    if (!sources.length) return;
    // All spaces share one source scan. A session can move without changing its original activity timestamp.
    let sessions = reader.linkedSessions
      ? await reader.linkedSessions(sources)
      : (await collab.listLocalSessions({ sourceIds: sources, limit: 500, fresh: true })).sessions;
    if (!reader.linkedSessions && sources.includes("codex")) {
      const indexed = await reader.indexedCodexSessions?.();
      if (indexed) sessions = [...sessions.filter(session => session.sourceId !== "codex"), ...indexed.values()];
    }
    const activity = new Map(sessions.map(session => [sessionKey(session), session.updatedAt]));
    const failures: unknown[] = [];
    for (const { row, selection } of configured) {
      if (getCollabAccount()?.credential !== credential) return;
      const project = String(row.project);
      const checkpoints: Record<string, string> = JSON.parse(String(row.checkpoints));
      const links = await collab.getLinks(project);
      const candidates = new Map<string, string[]>();
      const rejected = new Set(db.prepare(`SELECT DISTINCT linked_conversation FROM project_memory_submissions
        WHERE account=? AND project=? AND json_valid(result) AND json_extract(result, '$.retry_rejected')=1`)
        .all(account, project).map(item => item.linked_conversation));
      const rejectedOnly = new Set<string>();
      for (const session of sessions) {
        const identity = { ...session, groupId: session.group?.id ?? null };
        if (access.disabledAgents.includes(session.sourceId)) continue;
        const key = sessionKey(session);
        if (checkpoints[key] === session.updatedAt) {
          if (!rejected.size || !rejected.has(conversationId({ source: session.sourceId, conversation_id: session.conversationId }))) continue;
          rejectedOnly.add(key);
        }
        if (!selected(selection, identity) || !selected(links, identity)) continue;
        const ids = candidates.get(session.sourceId) ?? [];
        ids.push(session.conversationId);
        candidates.set(session.sourceId, ids);
      }
      for (const [source, ids] of candidates) {
        for (let i = 0; i < ids.length; i += MAX_READ_MANY) {
          try {
            const requested = ids.slice(i, i + MAX_READ_MANY);
            const batch = await reader.readMany({ sourceId: source, conversationIds: requested, projectMemory: true });
            for (const session of batch.sessions) {
              if (session.sourceId !== source || !requested.includes(session.conversationId)) continue;
              const turns = session.turns.flatMap(turn => turn.projectMemory ? [turn.projectMemory] : []);
              if (await memory.queueLinkedTurns(project, credential, { source, conversation_id: session.conversationId },
                turns, session.group?.id ?? null, rejectedOnly.has(sessionKey(session)) ? "rejected" : "scan")) {
                // Compare against the same index on the next scan, even if the transcript has a different time.
                checkpoints[sessionKey(session)] = activity.get(sessionKey(session)) ?? session.updatedAt;
              }
            }
          } catch (e) {
            failures.push(e);
          }
        }
      }
      // A concurrent delivery can invalidate a checkpoint after a move. Never put that checkpoint back.
      db.prepare("UPDATE project_memory_linked_projects SET checkpoints=? WHERE account=? AND project=? AND selection=? AND checkpoints=?")
        .run(JSON.stringify(checkpoints), account, project, String(row.selection), String(row.checkpoints));
    }
    if (failures.length) throw new AggregateError(failures, "Could not sync linked project memory");
  }
}
