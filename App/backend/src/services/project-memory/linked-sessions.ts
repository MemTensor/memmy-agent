import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { MAX_READ_MANY, type LocalSessionReader } from "../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { linkedSessionKeys, sessionKey, type CollabLinks, type CollabService, type ExplicitSessionLink,
  type LinkCandidate } from "../collab-service.js";
import { id } from "./contracts.js";
import { conversationId, type ProjectMemoryService } from "./service.js";

const selectionSchema = z.object({
  groups: z.array(z.object({ sourceId: z.string(), groupId: z.string(), excluded: z.array(z.string()) })),
  sessions: z.array(z.object({ sourceId: z.string(), conversationId: z.string() }))
});
const legacySchema = z.object({ accountId: id, projectId: id, memoryLinks: selectionSchema });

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
  return linkedSessionKeys(links, [identity]).has(sessionKey(identity));
}

export class LinkedProjectMemory {
  private running?: Promise<void>;
  private readonly migratedAccounts = new Set<string>();

  constructor(private readonly options: Options) {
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
      // Individual picks follow the thread. Group links must still cover it at delivery time.
      if (identity.sourceId !== "codex" || allowed(null)) return "linked";
      const current = options.reader.codexAssignment?.(identity.conversationId);
      if (current === "unavailable") return "paused";
      if (current && current !== "legacy") {
        if (allowed(current.groupId)) return "linked";
      } else if (options.reader.indexedCodexSessions) {
        // Older Codex versions require the current working directory to resolve the group.
        const index = await options.reader.indexedCodexSessions();
        const session = index ? index.get(identity.conversationId)
          : (await options.reader.available({ sourceIds: ["codex"], limit: 500, fresh: true })).sessions
            .find(candidate => candidate.conversationId === identity.conversationId);
        if (!session) return "paused";
        if (allowed(session.group?.id ?? null)) return "linked";
      } else return "linked";
      // Dropping queued turns must allow a later move back without another message.
      // Already accepted turns keep their receipts.
      options.db.prepare(`UPDATE project_memory_linked_projects
        SET checkpoints=json_remove(checkpoints, '$.' || json_quote(?)) WHERE account=? AND project=?`)
        .run(sessionKey(identity), account, project);
      return "unlinked";
    });
  }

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
      ON CONFLICT(account,project) DO UPDATE SET selection=excluded.selection, checkpoints='{}'
      WHERE project_memory_linked_projects.selection<>excluded.selection`)
      .run(account, project, JSON.stringify(selection));
  }

  sync(): Promise<void> {
    return this.running ??= this.scan().finally(() => { this.running = undefined; });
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
      if (legacy.success && legacy.data.accountId === collaboration.accountId) {
        db.prepare("INSERT OR IGNORE INTO project_memory_linked_projects(account,project,selection) VALUES(?,?,?)")
          .run(account, legacy.data.projectId, JSON.stringify(legacy.data.memoryLinks));
      }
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
    const { sessions: recent } = await collab.listLocalSessions({ limit: 500, fresh: true });
    const failures: unknown[] = [];
    for (const row of projects) {
      if (getCollabAccount()?.credential !== credential) return;
      const project = String(row.project);
      const selection = selectionSchema.parse(JSON.parse(String(row.selection)));
      const checkpoints: Record<string, string> = JSON.parse(String(row.checkpoints));
      const links = await collab.getLinks(project);
      // A whole group also covers older tasks outside the picker's recent page.
      const useCodex = !access.disabledAgents.includes("codex")
        && [...selection.groups, ...selection.sessions].some(link => link.sourceId === "codex");
      const indexed = useCodex ? await reader.indexedCodexSessions?.() : null;
      const sessions = indexed ? [...recent.filter(s => s.sourceId !== "codex"), ...indexed.values()] : recent;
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
            const batch = await reader.readMany({ sourceId: source, conversationIds: ids.slice(i, i + MAX_READ_MANY), projectMemory: true });
            for (const session of batch.sessions) {
              const turns = session.turns.flatMap(turn => turn.projectMemory ? [turn.projectMemory] : []);
              if (await memory.queueLinkedTurns(project, credential, { source, conversation_id: session.conversationId },
                turns, session.group?.id ?? null, rejectedOnly.has(sessionKey(session)))) {
                // Codex's index timestamps can differ from the last event in the rollout.
                checkpoints[sessionKey(session)] = source === "codex"
                  ? indexed?.get(session.conversationId)?.updatedAt ?? session.updatedAt : session.updatedAt;
              }
            }
          } catch (e) {
            failures.push(e);
          }
        }
      }
      db.prepare("UPDATE project_memory_linked_projects SET checkpoints=? WHERE account=? AND project=? AND selection=?")
        .run(JSON.stringify(checkpoints), account, project, String(row.selection));
    }
    if (failures.length) throw new AggregateError(failures, "Could not sync linked project memory");
  }
}
