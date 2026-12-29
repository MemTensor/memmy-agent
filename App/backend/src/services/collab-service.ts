/**
 * Online projects. Projects, members and associated sessions live in the Memmy cloud; this service signs those
 * requests with the person's account, reads local agent sessions through the Memory service when they associate
 * one, and reads a referenced session online for an agent.
 *
 * Collaboration tasks are kept in the cloud only: this computer keeps no copy of the body, so reading, linking
 * and searching all go to the cloud and none of them work offline.
 */
import type { Stats } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { interleave } from "../shared/project-search.js";
import { loadCollabAgents, submittedConversationId } from "./collab-added-agents.js";
import { locateRecordFile, readCoversSubmitted, readRecordFile, type RecordBinding, type RecordedTurn } from "./collab-record-file.js";
import type { ApiErrorCode } from "./error-envelope.js";
import { CLAUDE_CODE_SOURCE_ID } from "../adapters/outbound/agent-source/session-reference/claude-session-file.js";
import { ARCHIVED_SESSION_TEXT, currentSessionGroup, LocalSessionReadError, type LocalSessionReader } from "../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import {
  formatAdded,
  formatAlready,
  formatCurrentSessionMissing,
  formatNeedProject,
  formatNoDirectory,
  formatNoProjects,
  formatProjectProblem,
  formatSessionProblem,
  matchProjectName,
  pickAddCandidates,
  type SessionPick
} from "./collab-add-session.js";
import { createProjectDirectory, ensureDirectory } from "./project-directory.js";
import { MAX_COLLAB_INSTRUCTIONS_CHARS, collabInstructionsDirectoryKey, type CollabInstructionScope } from "@memmy/local-api-contracts";
import { instructionScopesFrom } from "./collab-instruction-scopes.js";
import type { CollabInstructionsService } from "./collab-instructions-service.js";
import type { ProjectInstructionsService } from "./project-instructions-service.js";

const CLOUD_TIMEOUT_MS = 20_000;
/** A delete slower than this is worth a log line: the cloud call and the links write are the only things in it. */
const SLOW_DELETE_MS = 2_000;
const UPLOAD_TIMEOUT_MS = 60_000;
/** Enough for every agent's recent sessions, so association sees the same pool as the picker. */
const MAX_LOCAL_SESSIONS = 500;
/** Sessions one cloud listing read returns at most, matching the cloud's own cap. */
const LISTED_SESSIONS_LIMIT = 500;
/**
 * The default used when no authorization is wired up: only assemblies and tests that do not involve authorization
 * reach it.
 */
const PERMISSIVE_AGENT_ACCESS = Object.freeze({ granted: true, disabledAgents: [] as readonly string[] });
/**
 * The message shown when reading other agents on this computer is not authorized; the UI and the command line share
 * it.
 */
const AGENT_ACCESS_REQUIRED_TEXT =
  "还没有授权在其他 Agent 中使用协作项目。在 Memmy 中打开「设置 → 偏好 → 协作项目」，授权后再试。";
/** How many sessions the @ menu lists before the person types anything. */
const CANDIDATE_LIMIT = 5;
/** The board's page size, so a long project does not render every session at once. */
export const SESSION_PAGE_SIZE = 10;
/**
 * Sessions uploaded in parallel. Reading one session from the Memory service dominates the cost — large agent
 * sessions take seconds — so a bounded pool keeps a bulk association from taking minutes.
 */
const UPLOAD_CONCURRENCY = 4;
const SESSION_DELETE_CONCURRENCY = 6;
/**
 * How long locating the record file may take; without an answer it stays unbound and the search continues in the
 * background.
 */
const RECORD_LOCATE_TIMEOUT_MS = 5_000;

/**
 * Locate the record file, waiting at most `RECORD_LOCATE_TIMEOUT_MS`; on timeout return null and keep searching in
 * the background.
 */
async function locateWithinDeadline(input: Parameters<typeof locateRecordFile>[0]): Promise<RecordBinding | null> {
  if (!input.skillDirectory.trim() && !input.sourcePath) return null;
  const work = locateRecordFile(input).catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), RECORD_LOCATE_TIMEOUT_MS);
    timer.unref?.();
  });
  const located = await Promise.race([work, deadline]);
  if (timer) clearTimeout(timer);
  return located;
}

/**
 * Sessions of one agent read together. An agent's store is read whole whichever session is asked for, so one batch
 * costs about what one session did; the cap bounds how many sessions one pass holds at once.
 */
const READ_MANY_CHUNK = 20;
const LINKS_FILE = "links.json";
/** Older Claude snapshots may mix files or omit the fork's copied history. */
const CLAUDE_TRANSCRIPT_REVISION = 2;
/**
 * The number of tasks each member can share within a project, delivered by the cloud with the project list
 * (`collab.limits.sessions-per-member`). The default matches the cloud's CollabLimits and is used only when an
 * old cloud returns nothing. New Memmy tasks and linked agent tasks share one quota: beyond it the oldest
 * interactions are replaced automatically, so an upload takes only the most recent ones, and anything older
 * would be cleaned up by the cloud anyway.
 */
const DEFAULT_SESSIONS_PER_MEMBER = 100;
/** Matches the cloud limits so an upload is never rejected for size. */
const MAX_UPLOAD_TURNS = 300;
const MAX_QUESTION_CHARS = 4_000;
const MAX_REPLY_CHARS = 8_000;
const MAX_STEPS_PER_TURN = 40;
/**
 * Fallback when a session has no title: completion notices an agent wrote back into the session are not things a
 * person asked, so skip them and take the first real question.
 */
const NOTIFICATION_TURN_PREFIXES = ["<timestamp>", "<system_notification>", "<task>"];
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{1,36}$/u;
/** Marks the sessions of Memmy's own tasks, which are not one of the external agent sources. */
export const MEMMY_SOURCE_ID = "memmy";
/** The ID ends at the path, the query, or whatever the person typed after pasting the link. */
const SESSION_LINK_PATTERN = /\/s\/([A-Za-z0-9-]{1,36})(?=[/?#\s]|$)/u;
/** An invite code alone, or inside the copied invite text: `…/i/<code>`. */
const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]{16,32}$/u;
const INVITE_LINK_PATTERN = /\/i\/([A-Za-z0-9_-]{16,32})(?=[/?#\s]|$)/u;
/** Turns `sessions read` prints in full by default; earlier turns are listed by their question. */
const OVERVIEW_TURNS = 5;
/** Turns printed on each side of the one asked for with `around`, or the first one `find` hits. */
const NEIGHBOUR_TURNS = 2;
/** Latest turns added after an excerpt from the middle, so the agent also sees where the session ended up. */
const EXCERPT_LATEST_TURNS = 3;
/** Turns of one `find` printed in full; the rest are only named. */
const MAX_FIND_TURNS = 5;
/** Earlier turns listed one line each; a longer session says how many more there are. */
const OUTLINE_LIMIT = 30;
const OUTLINE_QUESTION_CHARS = 80;
/**
 * The cloud returns at most this many. A search always asks for all of them: the same session shared to several
 * projects comes back once per project, and `since` filters afterwards, so a smaller page could come up short.
 */
const CLOUD_SEARCH_LIMIT = 20;
const DEFAULT_SEARCH_RESULTS = 5;
/**
 * How many hits one task may list, matching the cloud; beyond that, narrowing the query is more useful than reading
 * on.
 */
const MAX_SEARCH_HITS = 3;
/** How many local tasks `add` looks at in the working directory. The current one is among the newest. */
const ADD_CANDIDATE_LIMIT = 50;
/** Tasks reread to see whether a sentence from the conversation is in them. */
const ADD_HINT_READS = 8;
const SINCE_UNITS_MS: Record<string, number> = { h: 3_600_000, d: 86_400_000, w: 604_800_000 };

export class CollabError extends Error {
  constructor(readonly code: ApiErrorCode, message: string) {
    super(message);
    this.name = "CollabError";
  }
}

export interface CollabAccount {
  accountId: string;
  credential: string;
  /** The signed-in person's nickname, shown on their own sessions instead of a generic "you". */
  memberName?: string;
}

export interface CollabServiceOptions {
  cloudBaseUrl: string;
  getAccount: () => CollabAccount | null;
  /** Reads this machine's agent sessions, in this process; null when they cannot be read here. */
  localSessions: LocalSessionReader | null;
  /** Origin of session links; the cloud origin when absent. */
  linkBaseUrl?: string;
  /** Where this computer keeps each project's links file; ~/.memmy/projects by default. */
  projectsDir?: string;
  /** Memmy's own task sessions; ~/.memmy/workspace/sessions by default. */
  agentSessionsDir?: string;
  /**
   * The sidebar state file (`webui/sidebar-state.json`): it records which tasks were archived and which were renamed.
   * Archiving is only this person's local view, so it affects which tasks "choose tasks to sync" lists and nothing
   * about sharing. Defaulted from the memmy-agent data directory.
   */
  sidebarStatePath?: string;
  fetcher?: typeof fetch;
  now?: () => Date;
  /**
   * Codex's state database directory, used to translate a linked Codex project into the roots it covers; defaults to
   * ~/.codex.
   */
  codexHome?: string;
  /**
   * The local cache of a collaboration project's instructions. The cloud project is authoritative and this only keeps
   * a copy for injection to read: Memmy tasks and other agents' tasks in the project are injected from it. When it is
   * not provided, instructions only travel to and from the cloud.
   *
   * <p>It neither reads nor writes the local project's instruction file: that one belongs to a folder and has nothing
   * to do with collaboration projects.</p>
   */
  collabInstructions?: CollabInstructionsService;
  /**
   * The instructions of the local project. Writing happens in one direction only: when the project owner stops
   * sharing (deletes the cloud project), the collaboration project's background and rules are written back into this
   * folder as the creator's local project instructions. Nothing is written back when it is not provided.
   */
  projectInstructions?: ProjectInstructionsService;
  /**
   * The current login mode. API Key mode (byok) does not connect to the cloud, so collaboration projects are unusable
   * on this machine: the account session may still hold credentials from the last login, but projects, members and
   * sharing are all treated as signed out.
   */
  userMode?: () => string;
  /**
   * The authorization for "use collaboration projects in other agents". Reading other agents' history, syncing in the
   * background and joining tasks from inside an agent all need it. When it is not provided it is treated as granted,
   * which only applies to assemblies and tests that do not involve authorization.
   */
  agentAccess?: () => Promise<{ granted: boolean; disabledAgents: readonly string[] }>;
}

/**
 * Where the background and rules end up when sharing stops: `saved` means they were written as the local project's
 * instructions, `none` means there was nothing or nowhere to write back.
 */
export type CollabInstructionsHandover = "saved" | "none";

/** Why the demo ended: the user finished it, left the guide, skipped all three steps, or left the page it ran on. */
export type DemoEndReason = "finished" | "exited" | "skipped" | "left";

export interface CollabProject {
  id: string;
  name: string;
  role: string;
  memberCount: number;
  sessionCount: number;
  createdAt: string | null;
  /**
   * The local Memmy project this online project runs tasks in, or null before it is bound. It is what lets an
   * online project behave like a local one: tasks, sessions and the sidebar's expandable task list.
   */
  localProjectId: string | null;
  /** The full project instructions; members can only read them. An empty string when nothing is set. */
  instructions: string;
  /** Whether you receive assist requests in this project; false when an old cloud returns nothing. */
  acceptAssist: boolean;
  /**
   * Members who turned on receiving assist requests (including you). Only the project list carries this and the
   * single-project endpoints do not, in which case it is an empty array. The requester's agent uses it to know whom
   * to ask in which project.
   */
  assistReceivers: Array<{ userId: string; name: string; mine: boolean }>;
  /**
   * The new-user guide demo: only projects with a demo in progress carry it. When the cloud returns null or nothing,
   * the project is treated as ordinary; the desktop does not decide "is this a demo project" on its own and trusts
   * no hardcoded account or nickname.
   */
  demo: CollabDemoView | null;
}

/** The demo members in a project and the current step. */
export interface CollabDemoView {
  active: boolean;
  memberUserId: string;
  memberName: string;
  step: string | null;
}

/** A knowledge base linked to the project: only a reference, whose name follows renames of the knowledge base. */
export interface CollabKnowledgeBase {
  id: string;
  name: string;
  /**
   * This base was linked by the local user: you can unlink it, while other people's can only be unlinked by the
   * owner or an admin.
   */
  mine: boolean;
  /**
   * The nickname of the person who linked it: for a base another member linked, the UI has to say who did; null when
   * an old cloud returns nothing.
   */
  addedByName: string | null;
}

/** The knowledge base card in project settings: the list plus how many more can still be added. */
export interface CollabKnowledgeView {
  canManage: boolean;
  maxBases: number;
  bases: CollabKnowledgeBase[];
}

export interface CollabProjectSession {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  lastQuestion: string;
  memberName: string;
  /**
   * Account id of the member who shared this task. A section loads more rows of one person by this id rather than
   * by nickname, which two members can share. Null when an old cloud does not send it.
   */
  memberId: string | null;
  mine: boolean;
  source: string;
  turnCount: number;
  lastActiveAt: string | null;
  /**
   * When a single task exceeds the cloud capacity limit only the most recent rounds are kept, and the details
   * carry this flag; the list does not carry it and treats it as false.
   */
  trimmed: boolean;
  /** The link a member pastes into another agent. */
  link: string;
  /**
   * What the copy-link action puts on the clipboard: the Memmy prefix, the task name in corner brackets, then the
   * link.
   */
  shareText: string;
  /**
   * The conversation id of this task if you created it with Memmy on this computer (= the chatId in the session
   * file name); null for other members' tasks and for other agents' tasks. The board uses it to open the task in
   * a real session page instead of only a read-only panel.
   */
  conversationId?: string | null;
}

export interface SessionListOptions {
  /**
   * A keyword search runs over the whole project, not the members already loaded: the board pages members, so a
   * filter over the current window would miss hits further down.
   */
  query?: string;
  /** "All members" / "You" / "Other members": who shared the session decides what the page contains. */
  member?: "me" | "others";
  /** Zero-based index of the first session to return; used when a section loads more rows of one member. */
  offset?: number;
  /** Page size for one member's section. */
  limit?: number;
  /** How many members one window carries: the board asks for 50 first and 10 more per click. */
  members?: number;
  /** Rows per member in that window; the board shows five. */
  perMember?: number;
  /** Members to skip, in the same order the cloud returns them (you first, then most recent). */
  offsetMembers?: number;
  /** One member's own section: when set, only this person's sessions are read, from `offset` for `limit`. */
  memberId?: string;
  /** The project's most recent N sessions, not five per member: used where the caller needs one ordered list. */
  recent?: number;
}

export interface CollabSessionPage {
  project: CollabProject;
  /** The page only; `total` counts the sessions in this page. */
  sessions: CollabProjectSession[];
  total: number;
  /** Sessions each member has in this project, keyed by userId; the board turns this into "N more". */
  memberCounts?: Record<string, number>;
  /** Members carried so far (skipped plus this window): the next "more members" ask starts here. */
  membersLoaded?: number;
  membersTotal?: number;
  /** Whether members beyond the window still exist. */
  hasMoreMembers?: boolean;
  /** One member's section: that person's total and whether rows remain after this page. */
  memberTotal?: number;
  hasMore?: boolean;
  /** Rows per member the cloud used for this window, so the board does not assume five. */
  sessionsPerMemberRow?: number;
  /** The cloud quota for the board's hints, sent with the list; an old cloud omits it and the page keeps its fallback. */
  limits?: { sessionsPerMember?: number };
}

export interface CollabSessionTurn {
  question: string;
  reply: string;
  steps: string[];
  startedAt: string;
}

/** The agent's project or workspace a session belongs to, or its directory. */
export interface LocalSessionGroup {
  id: string;
  label: string;
  path: string | null;
}

export interface LocalAgentSession {
  sourceId: string;
  agentName: string;
  conversationId: string;
  title: string;
  lastQuestion: string;
  workspacePath: string | null;
  group: LocalSessionGroup | null;
  updatedAt: string;
  turnCount: number;
  /** The body exists only in a compressed archive: it can be listed, and its body is decompressed on read. */
  compressed?: boolean;
}

/** A whole group associated with a project, sessions that appear in it later included. */
export interface CollabGroupLink {
  sourceId: string;
  groupId: string;
  /** Sessions of the group the person unchecked. */
  excluded: string[];
}

/** A session associated on its own. */
export interface CollabSessionLink {
  sourceId: string;
  conversationId: string;
}

/** What this computer associates with one project. Kept on this computer, since groups are local directories. */
export interface CollabLinks {
  groups: CollabGroupLink[];
  sessions: CollabSessionLink[];
}

/** The fields association rules look at; a session that is no longer listed keeps the group it was uploaded with. */
export interface LinkCandidate {
  sourceId: string;
  conversationId: string;
  groupId: string | null;
}

export interface CollabSyncResult {
  uploaded: number;
  removed: number;
  /** Uploads that failed; the next automatic sync retries them. */
  failed: number;
  /** Sessions queued for upload; the board shows their progress as they arrive. */
  started?: number;
}

/** Upload progress for one project, so the board can show sessions arriving instead of blocking a dialog. */
export interface CollabSyncProgress {
  running: boolean;
  total: number;
  completed: number;
  failed: number;
}

export interface CollabSessionDeletion {
  removed: string[];
  failed: { id: string; message: string }[];
}

export type CollabRole = "owner" | "admin" | "member";
/** Who gets in with a link: anyone at once, or after an owner or admin approves. */
export type CollabJoinMode = "direct" | "approval";

export interface CollabMember {
  userId: string;
  name: string;
  role: CollabRole;
  /** The signed-in person, labelled "(you)". */
  mine: boolean;
  joinedAt: string | null;
  /** Whether this member receives assist requests in this project; false when an old cloud returns nothing. */
  acceptAssist: boolean;
  /**
   * True for the demo member's row: the member list shows an official mark from it, not from a userId or a nickname.
   * 
   */
  demo: boolean;
}

export interface CollabJoinRequest {
  userId: string;
  name: string;
  /** Whose link the person applied through. */
  inviterName: string;
  createdAt: string | null;
}

/**
 * Join requests waiting for your review, with the project attached: the inviter's Memmy pops them up on screen.
 *
 * <p>A person may be owner or admin of several projects, so the list spans projects; the cloud only returns the
 * projects they can review.</p>
 */
export interface CollabManagedJoinRequest extends CollabJoinRequest {
  projectId: string;
  projectName: string;
}

export interface CollabMembers {
  project: CollabProject;
  joinMode: CollabJoinMode;
  /** Owners and admins set the join mode, review requests, and change or remove other members. */
  canManage: boolean;
  members: CollabMember[];
  /** Waiting for review; empty for members, who cannot review. */
  requests: CollabJoinRequest[];
}

export interface CollabInvite {
  code: string;
  link: string;
  /** What the copy-invite-link action puts on the clipboard. */
  shareText: string;
}

/** What the join dialog shows before the person decides. */
export interface CollabInvitePreview {
  code: string;
  projectId: string;
  projectName: string;
  inviterName: string;
  memberCount: number;
  /** The first few members, drawn as avatars on the project card. */
  memberNames: string[];
  joinMode: CollabJoinMode;
  /** Already in the project, waiting for review, or neither. */
  status: "none" | "pending" | "member";
}

export interface CollabJoinResult {
  /** In at once, waiting for review, or already a member. */
  status: "joined" | "pending" | "member";
  projectId: string;
  /** The project when the person is in it; null while the request waits. */
  project: CollabProject | null;
}

/** What one upload put in the cloud, and when. */
interface SyncedSession {
  cloudSessionId: string;
  updatedAt: string;
  groupId: string | null;
  /**
   * The local record file bound when a task is submitted by an agent the user added. When present, the file is
   * authoritative: after it changes it is re-read with the bound reading mode and uploaded again; when it is gone,
   * syncing stops and the content stays in the project.
   */
  source?: RecordBinding;
  /**
   * The title the listing reported when this session was uploaded. Absent on records written before titles came
   * from the agent itself, which is what makes the next sync refresh them.
   */
  title?: string;
  /** Revision of the Claude collaboration reader used to produce this snapshot. */
  claudeTranscriptRevision?: number;
}

export type TaskShareMode = "project_info" | "full_task";

interface StoredLinks extends CollabLinks {
  projectId: string;
  accountId: string;
  /** The local Memmy project bound to this online project, once the person created it. */
  localProjectId: string | null;
  /** New three-state sharing choices, keyed by Memmy conversation id. Missing entries retain legacy behavior. */
  taskModes: Record<string, TaskShareMode>;
  /** Default for newly created tasks in this project; absent on old links means full_task. */
  defaultTaskMode?: TaskShareMode;
  /** Full transcripts only. Older desktop versions read this list to decide what to upload. */
  sharedSessions: string[];
  /** Memmy tasks deleted from the project, so the next sync does not upload them again. */
  removedSessions: string[];
  /** Where this project's tasks run when the person picked no folder; named after the project. */
  workingDirectory: string | null;
  /**
   * The person picked `workingDirectory` when they applied to join. Such a folder may already hold their own files
   * and projects, so the project made for it later must be a record of its own over that folder.
   */
  directoryChosen: boolean;
  /** Last upload of each session, by session key. */
  synced: Record<string, SyncedSession>;
  /**
   * Why the previous upload did not finish, and when that happened. It is cleared after one success. It answers
   * only "why can't I see it although it is shared" and takes no part in the sync decision.
   */
  lastUploadError?: { message: string; at: string };
}

/** What one upload pass did: the counts, and the sessions it stored for the links file. */
interface UploadOutcome {
  result: CollabSyncResult;
  synced: Record<string, SyncedSession>;
}

/**
 * The result of reading a session ahead of time: the body, gone from this computer, only in a compressed archive,
 * or not read ahead (a separate read is needed).
 *
 * <p>"Unreadable" and "missing" have to stay apart: the former means Codex compressed an old session into
 * `.jsonl.zst` that cannot be opened, so the task is still there and only its content cannot be read, and telling
 * the user "not found" makes them think the task is gone. A session the person archived in Codex is reported as
 * missing instead, because Codex itself stops showing it.</p>
 */
type PreloadedSession = Record<string, unknown> | "missing" | "unreadable" | null;

export interface CollabSessionReference {
  session: CollabProjectSession;
  /**
   * Handed to the agent: source and the turns the view asks for. It is read online and never written to this
   * computer, so an agent that needs more asks again with another view.
   */
  text: string;
}

/**
 * Which turns `sessions read` prints inline. An empty view is the overview: the latest turns in full and one line
 * per earlier turn. At most one field is set; turn numbers are the ones the saved file shows.
 */
export interface SessionView {
  turns?: { from: number; to: number };
  /** One turn with its neighbours, plus the latest turns. */
  around?: number;
  /** Turns containing this text, to check a screenshot against the session. */
  find?: string;
  all?: boolean;
}

/**
 * A join request the current user has submitted and is still waiting to be reviewed. Not a member yet, shown
 * separately in the sidebar.
 */
export interface CollabApplication {
  projectId: string;
  projectName: string;
  createdAt: string | null;
}

/**
 * A join request that has been reviewed. The cloud writes the result back into the request row; the desktop then
 * gives one clear verdict instead of letting "pending" silently disappear from the sidebar.
 */
export interface CollabApplicationDecision {
  projectId: string;
  projectName: string;
  status: "approved" | "rejected";
  decidedAt: string | null;
}

/** One task submitted by an agent the user added: a title plus all rounds. */
export interface SubmittedTask {
  agentName: string;
  title: string;
  turns: Array<{ question: string; reply: string; at?: string }>;
  /**
   * The record file the agent named explicitly; without one, Memmy searches that agent's config directory for the
   * original text.
   */
  sourcePath?: string;
}

export interface ExplicitSessionLink extends CollabSessionLink {
  accountId: string;
  projectId: string;
}

export interface CollabService {
  listProjects(): Promise<{
    projects: CollabProject[];
    applications?: CollabApplication[];
    /**
     * An old cloud has no such column: the field is absent, meaning the result is unavailable, so the desktop shows
     * nothing.
     */
    decisions?: CollabApplicationDecision[];
    /**
     * The maximum number of online projects one account may create; an old cloud does not return it. The desktop
     * uses it to say up front that only a local project can be created.
     */
    maxOwnedProjects?: number;
    /**
     * The cloud's verdict that this account may go through the new-user guide once more; when an old cloud omits the
     * field it is treated as unavailable.
     */
    demoEligible?: boolean;
  }>;
  /**
   * Creates the cloud project and prepares the directory its tasks run in: the person's chosen folder, or a
   * managed folder when none was chosen, so a task always has a working directory.
   */
  /**
   * Creates the cloud project. `demo` is sent only when the desktop believes this is the person's first shared
   * project: whether the demo really starts is decided by the cloud, so sending it does not guarantee one.
   *
   * `localProjectId` makes creation repeatable: when this local project is already bound to a cloud project that
   * still exists, that one is reused instead of creating another; a new project is created with it and the cloud
   * dedupes on it. The binding is written before returning, so the caller does not have to send it again.
   */
  createProject(
    name: string,
    directory?: string,
    options?: { demo?: boolean; localProjectId?: string }
  ): Promise<{ project: CollabProject; localDirectory: string }>;
  /** The demo heartbeat and step reporting; in the returned project view `demo` is null once the demo has ended. */
  demoHeartbeat(projectId: string, step: "1" | "2" | "3" | "finish"): Promise<{ demo: CollabDemoView | null }>;
  /** End the demo: the cloud removes the demo members from the project immediately; idempotent. */
  demoEnd(projectId: string, reason: DemoEndReason): Promise<{ ok: true }>;
  /** Records which local Memmy project runs this online project's tasks. */
  bindLocalProject(projectId: string, localProjectId: string): Promise<{ ok: true }>;
  /**
   * Makes sure the project has a project memory space. A project created before this existed has none; the cloud
   * queues one and builds it in the background, so opening the board never waits on it. `queued` says whether this
   * call is what put it in the queue.
   */
  ensureMemorySpace(projectId: string): Promise<{ queued: boolean }>;
  /**
   * The Memmy project this cloud project corresponds to on this computer; null while unbound. When Memmy executes a
   * member assist it creates the task here.
   */
  localProjectIdFor(projectId: string): Promise<string | null>;
  /**
   * Agent usage in the local link records: which agents this project has linked (groups / sessions / synced), and
   * when each agent last synced across all projects. Executor candidates for member assist are ranked by it; it reads
   * only the links file, never the agents' records.
   */
  agentUsage(projectId: string): Promise<{ project: Record<string, string | null>; recent: Record<string, string | null> }>;
  /**
   * Which collaboration project a working directory belongs to; null when it belongs to none. Knowledge base search
   * uses it to turn the directory a session lives in into a project and to fold that project's knowledge bases into
   * the search.
   */
  cloudProjectForDirectory(directory: string): Promise<string | null>;
  /** Projects explicitly linked to this agent session or its linked group. */
  projectsForAgentSession(sourceId: string, conversationId: string): Promise<CollabProject[]>;
  /**
   * The directory a project's tasks run in, created on demand; lets an older project gain a working project.
   * `name` names the managed folder after the project instead of its generated id.
   */
  ensureWorkingDirectory(projectId: string, name?: string, directory?: string): Promise<{ localDirectory: string; chosen: boolean }>;
  /**
   * One page of a project's sessions, newest activity first. A `query` keeps the sessions whose title, last
   * question or member name matches any keyword, which is what the board's search box and the @ menu use.
   */
  listSessions(projectId: string, options?: SessionListOptions): Promise<CollabSessionPage>;
  /** A session with its turns, read from the cloud; nothing is written to this computer. */
  readSessionDetail(sessionId: string): Promise<{ session: CollabProjectSession; turns: CollabSessionTurn[] }>;
  /**
   * Sessions the person can reference from a message, limited to one online project: a reference stays inside the
   * project the task belongs to. No query returns the most recent `limit` sessions, which is what the @ menu shows
   * before typing.
   */
  candidateSessions(projectId: string, input?: { query?: string; limit?: number }): Promise<{ sessions: CollabProjectSession[] }>;
  listLocalSessions(input: { query?: string; sourceIds?: string[]; limit?: number; fresh?: boolean }): Promise<{
    sessions: LocalAgentSession[];
    refreshing: boolean;
  }>;
  getLinks(projectId: string): Promise<CollabLinks>;
  /**
   * Agents added on this computer: the name the person typed and the skills folder they were added with.
   * The add dialog lists them so they can be removed; no other surface reads this list.
   */
  listAddedAgents(): Promise<Array<{ sourceId: string; name: string; skillDirectory: string }>>;
  /**
   * Saves what this computer associates and queues the new sessions. It returns before the upload finishes so the
   * person can keep working; `getSyncProgress` reports the rest.
   *
   * {@code knownSessions} are sessions the caller has already read (the one the command line just read by id): the
   * upload does not have to recognise it again from a list snapshot.
   */
  saveLinks(
    projectId: string,
    links: CollabLinks,
    options?: { knownSessions?: readonly LocalAgentSession[] }
  ): Promise<CollabSyncResult>;
  /** How far the queued upload for this project has come. */
  getSyncProgress(projectId: string): Promise<CollabSyncProgress>;
  /**
   * The Memmy sessions of the project's local folder, each saying whether the project includes it. Sharing a
   * project uploads only the included ones; the rest stay on this computer.
   */
  listProjectTasks(projectId: string): Promise<{ tasks: ProjectTaskSession[]; defaultTaskMode: TaskShareMode }>;
  /**
   * Saves which of those sessions the project includes and queues what is missing. Unchecked sessions are taken
   * out of the project, both from the cloud and from later uploads.
   */
  saveProjectTasks(projectId: string, included: readonly string[], shareMode?: TaskShareMode): Promise<CollabSyncResult>;
  /** Whether a Memmy task is shared in this project; the switch next to the input shows the current state from it. */
  getTaskSharing(projectId: string, conversationId: string): Promise<TaskSharing>;
  /** The legacy boolean route is retained; optional shareMode is the new three-state extension. */
  setTaskSharing(projectId: string, conversationId: string, shared: boolean, shareMode?: TaskShareMode): Promise<TaskSharing & { started: number }>;
  /**
   * Shares the Memmy task in progress with the collaboration project it belongs to, for `memmy-project session
   * share`. When sharing is not on for the project, or the task belongs to no project, only the message to show
   * the user is returned.
   */
  shareCurrentTask(input: { conversationId: string; shared: boolean; project?: string }): Promise<{ text: string }>;
  /**
   * Deletes the project in the cloud and drops this computer's binding. The local project is kept, so the tasks
   * that ran in it stay on this computer.
   *
   * <p>`instructions` tells the UI where the background and rules went: `saved` means they were written as the local
   * project's instructions, `none` means there was nothing or nowhere to write back.</p>
   */
  deleteProject(projectId: string): Promise<{ ok: true; instructions: CollabInstructionsHandover }>;
  /** Uploads sessions that appeared in associated groups or changed since their last upload. Never removes any. */
  syncLinkedSessions(): Promise<CollabSyncResult>;
  /**
   * Uploads only this computer's Memmy tasks, which need no agent scan. Opening a board uses this so the list
   * appears at once, even while the Memory service is busy indexing other agents. `projectId` keeps it to the
   * board being opened instead of every project this computer has.
   */
  syncProjectTasks(projectId?: string): Promise<CollabSyncResult>;
  removeSession(projectId: string, sessionId: string): Promise<{ ok: true }>;
  removeSessions(projectId: string, sessionIds: readonly string[]): Promise<CollabSessionDeletion>;
  /**
   * Search the session's projects, or all memberships when unbound. A session shared to several
   * projects is listed once with all their names; `sinceMs` keeps the ones active within that window.
   */
  searchSessions(input: SessionSearchInput): Promise<{
    sessions: SessionSearchHit[];
    projects?: Array<{ id: string; name: string; failed: boolean }>;
  }>;
  /** Reads a referenced session from the cloud; a `view` picks the turns to print. Nothing is saved locally. */
  readSession(reference: string, view?: SessionView): Promise<CollabSessionReference>;
  /**
   * Adds the agent's current local task to one project, as that one session and not the whole workspace.
   * A project name that is not exact, or a task that cannot be told apart, only produces the next command.
   */
  addCurrentSession(input: {
    project?: string;
    cwd?: string;
    hint?: string;
    /** The conversation this command is running inside, when the agent exposes it. */
    sourceId?: string;
    conversationId?: string;
    /**
     * The task content an agent the user added submitted itself: Memmy cannot read its local record, so the agent
     * assembles all rounds. When the agent and the first question match, the same task is overwritten instead of
     * adding another.
     */
    submission?: SubmittedTask;
  }): Promise<{ text: string; ok?: true; linkedSession?: ExplicitSessionLink }>;
  /** Who is in the project and how people join it; owners and admins also get the requests waiting for them. */
  listMembers(projectId: string): Promise<CollabMembers>;
  /**
   * Join requests waiting for your review, across projects in one call. The inviter's Memmy polls it and pops it
   * up on screen: the request is submitted from another computer and there is no push channel on this one.
   */
  joinRequests(): Promise<CollabManagedJoinRequest[]>;
  /** The person's own invite link to the project; any member may invite. */
  createInvite(projectId: string): Promise<CollabInvite>;
  setJoinMode(projectId: string, joinMode: CollabJoinMode): Promise<{ joinMode: CollabJoinMode }>;
  /** Renames the project in the cloud, which is what every member's list reads. Owners only, enforced there. */
  renameProject(projectId: string, name: string): Promise<{ project: CollabProject }>;
  /**
   * Saves the project instructions in the cloud (owners and admins, enforced there) and keeps this computer's copy
   * in step, so the tasks started here follow them. `directory` is the local project's folder: the board knows it and
   * passes it, so the copy lands where this computer's tasks read it.
   */
  updateInstructions(projectId: string, text: string, directory?: string): Promise<{ project: CollabProject }>;
  /**
   * The knowledge bases linked to the project. Linking only brings those bases into this project's task search; the
   * originals still follow the knowledge base's own sharing settings.
   */
  knowledge(projectId: string): Promise<CollabKnowledgeView>;
  addKnowledge(projectId: string, baseId: string): Promise<CollabKnowledgeView>;
  removeKnowledge(projectId: string, baseId: string): Promise<CollabKnowledgeView>;
  approveRequest(projectId: string, userId: string): Promise<{ member: CollabMember }>;
  rejectRequest(projectId: string, userId: string): Promise<{ ok: true }>;
  setMemberRole(projectId: string, userId: string, role: Exclude<CollabRole, "owner">): Promise<{ member: CollabMember }>;
  removeMember(projectId: string, userId: string): Promise<{ ok: true }>;
  /**
   * Leaves the project. Like a deleted project, the local project stays with this person's tasks; the binding and
   * any session copy an older version left on this computer go.
   */
  leaveProject(projectId: string): Promise<{ ok: true }>;
  /** Reads a pasted invite link (or its copied text) for the join dialog. */
  previewInvite(reference: string): Promise<{ invite: CollabInvitePreview }>;
  /**
   * Joins through an invite. A chosen `directory` is kept for the project, so the local project made once the person
   * is in — now, or after approval — runs its tasks there. `nickname` is optional: when given, the account's nickname
   * is changed along with the join. Duplicate names are allowed.
   */
  joinProject(reference: string, directory?: string, nickname?: string): Promise<CollabJoinResult>;
}

export interface SessionSearchInput {
  session?: { sourceId: string; conversationId: string };
  query?: string;
  member?: string;
  project?: string;
  limit?: number;
  sinceMs?: number;
  /**
   * A window such as `30d` is passed to the cloud unchanged: it has to apply before paging in the cloud, otherwise
   * body hits push recent tasks out.
   */
  since?: string;
}

/**
 * A round where the keyword hit: the round number is written directly as `taskId#round`, and the snippet explains
 * why it matched.
 */
export interface SessionTurnHit {
  turnNo: number;
  snippet: string;
}

/** A search result: one session, with every project it is shared to. */
export interface SessionSearchHit extends CollabProjectSession {
  projectNames: string[];
  /** Empty when the cloud did not search the body; the old single-line format is used then. */
  hits: SessionTurnHit[];
}

/** One Memmy session of a project's local folder, as the sync picker lists it. */
export interface ProjectTaskSession {
  conversationId: string;
  title: string;
  lastQuestion: string;
  updatedAt: string;
  turnCount: number;
  /** Selected for project information or full task sharing. */
  included: boolean;
  /** How the task participates; old callers only use `included` and `synced`. */
  shareMode?: TaskShareMode;
  /** Already uploaded at least once. */
  synced: boolean;
  /**
   * Archived in the sidebar. Archiving is only a local view: these tasks are not listed under "choose tasks to
   * sync", but the share state, the cloud copy and the project's sync statistics still count them.
   */
  archived: boolean;
}

/** The share state of a Memmy task in that project; `shared` stays for old clients. */
export interface TaskSharing {
  /** Legacy Boolean: true only when a complete task is shared. */
  shared: boolean;
  /** Without a mode, the legacy shared flag determines participation. */
  shareMode?: TaskShareMode;
  synced: boolean;
}

/** Restrict background indexing to agents with an actual saved selection. */
export function linkedSourceIds(selections: readonly CollabLinks[], disabled: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const selection of selections) {
    for (const { sourceId } of [...selection.groups, ...selection.sessions]) {
      if (sourceId !== MEMMY_SOURCE_ID && !disabled.includes(sourceId)) ids.add(sourceId);
    }
  }
  return [...ids];
}

/** Identifies a local session across agents. */
export function sessionKey(session: { sourceId: string; conversationId: string }): string {
  return `${session.sourceId}\u0000${session.conversationId}`;
}

function parseSessionKey(key: string): { sourceId: string; conversationId: string } {
  const separator = key.indexOf("\u0000");
  return { sourceId: key.slice(0, separator), conversationId: key.slice(separator + 1) };
}

/**
 * Which of the candidates the links cover, as session keys. A whole-group link covers every session of that agent's
 * group except the excluded ones; a session link covers that one session.
 */
export function linkedSessionKeys(links: CollabLinks, candidates: readonly LinkCandidate[]): Set<string> {
  const keys = new Set(links.sessions.map(sessionKey));
  for (const candidate of candidates) {
    const group = links.groups.find((link) => link.sourceId === candidate.sourceId && link.groupId === candidate.groupId);
    if (group && !group.excluded.includes(candidate.conversationId)) keys.add(sessionKey(candidate));
  }
  return keys;
}

/**
 * Whether a Memmy task is shared with this project: tasks you turned on manually and those uploaded before
 * this version both count. Deleted tasks are no longer shared even if they were uploaded before.
 */
export function taskShareMode(stored: Pick<StoredLinks, "removedSessions" | "sharedSessions" | "synced" | "taskModes">, conversationId: string): TaskShareMode | null {
  if (stored.removedSessions.includes(conversationId)) return null;
  const explicit = stored.taskModes?.[conversationId];
  if (explicit === "project_info" || explicit === "full_task") return explicit;
  // A legacy shared task was always visible in full, including when the mode file did not exist yet.
  if (stored.sharedSessions.includes(conversationId)
    || Boolean(stored.synced[sessionKey({ sourceId: MEMMY_SOURCE_ID, conversationId })])) return "full_task";
  return null;
}

export function isTaskShared(stored: Pick<StoredLinks, "removedSessions" | "sharedSessions" | "synced" | "taskModes">, conversationId: string): boolean {
  return taskShareMode(stored, conversationId) !== null;
}

function taskModeSharesFullTask(stored: Pick<StoredLinks, "removedSessions" | "sharedSessions" | "synced" | "taskModes">, conversationId: string): boolean {
  return taskShareMode(stored, conversationId) === "full_task";
}

/**
 * Whether a session belongs to this project. This is the single verdict shared by share, add and knowledge:
 * Memmy's own tasks are judged by the share list (sharing means it is in the project and it need not be written
 * into the session links), while other agents' sessions are judged by a separate link or by the group of their
 * directory. Writing the rule twice produces "share says it is shared in the project while knowledge says it is
 * not linked".
 */
export function sessionInProject(
  links: StoredLinks,
  identity: { sourceId: string; conversationId: string; groupId?: string | null }
): boolean {
  const key = sessionKey(identity);
  const covered = linkedSessionKeys(links, [{
    sourceId: identity.sourceId,
    conversationId: identity.conversationId,
    groupId: identity.groupId ?? null
  }]);
  if (covered.has(key)) return true;
  return identity.sourceId === MEMMY_SOURCE_ID && isTaskShared(links, identity.conversationId);
}

/** Extracts a session ID from a pasted Memmy session link, the copied share text, or a bare ID. */
export function parseSessionReference(reference: string): string | null {
  const trimmed = reference.trim();
  if (SESSION_ID_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return SESSION_LINK_PATTERN.exec(trimmed)?.[1] ?? null;
}

/**
 * The task name inside the share text. A task title is the member's first sentence and is often an imperative
 * ("check the local codex version"); the share text writes it as a quoted task name, so readers and other agents
 * can tell that it names this task rather than asks for something to be done. Corner brackets inside the title
 * move one level up (see the escapes below), and line breaks and repeated spaces collapse into one space,
 * otherwise they would cut the outer quotes short.
 */
export function shareTaskName(title: string): string {
  return (title ?? "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/「/gu, "『")
    .replace(/」/gu, "』");
}

/**
 * The line the copy-link action puts on the clipboard: the task name first, the link after, the name wrapped in
 * corner brackets and kept apart from the requirements the user adds themselves.
 */
export function shareTextFor(title: string, link: string): string {
  const name = shareTaskName(title);
  return name ? `【Memmy】共享任务「${name}」 ${link}` : `【Memmy】共享任务 ${link}`;
}

/** Extracts the code from a pasted invite link, the copied invite text, or a bare code. */
export function parseInviteReference(reference: string): string | null {
  const trimmed = reference.trim();
  if (INVITE_CODE_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return INVITE_LINK_PATTERN.exec(trimmed)?.[1] ?? null;
}

export type CollabCloudRequest = (
  path: string,
  init?: { method?: string; body?: unknown; timeoutMs?: number }
) => Promise<Record<string, unknown>>;

/** `/api/collab` requests signed with the person's account; the payload's `data` on success. */
/** Resolves after `ms`, for a wait that must not outlast the person's patience. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * What to tell someone who cannot use a shared project. API Key mode has no cloud account to share through,
 * so asking them to "log in" would only send them looking for a switch that is already off.
 */
function accountRequiredMessage(options: Pick<CollabServiceOptions, "userMode">): string {
  return options.userMode?.() === "byok"
    ? "协作项目需要登录 Memmy 账号；当前是 API Key 模式，项目与任务只保存本机。"
    : "请先登录 Memmy 后使用协作项目";
}

export function createCollabCloudRequest(
  options: Pick<CollabServiceOptions, "cloudBaseUrl" | "getAccount" | "fetcher" | "userMode">
): CollabCloudRequest {
  const fetcher = options.fetcher ?? globalThis.fetch;
  return async (path, init = {}) => {
    const account = options.getAccount();
    if (!account) {
      throw new CollabError("unauthorized", accountRequiredMessage(options));
    }
    let response: Response;
    try {
      response = await fetcher(`${options.cloudBaseUrl.replace(/\/+$/u, "")}/api/collab${path}`, {
        method: init.method ?? "GET",
        redirect: "error",
        signal: AbortSignal.timeout(init.timeoutMs ?? CLOUD_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${account.credential}`,
          ...(init.body === undefined ? {} : { "content-type": "application/json" })
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body)
      });
    } catch {
      throw new CollabError("memory_layer_unavailable", "暂时无法连接 Memmy 云端，请稍后重试。");
    }
    const payload = record(await response.json().catch(() => ({})));
    if (!response.ok || (typeof payload.code === "number" && payload.code !== 0)) {
      const cloudCode = typeof payload.code === "number" && payload.code !== 0 ? payload.code : null;
      // The cloud reports some failures with an empty message; the code is what makes them diagnosable.
      const code = cloudCode === null ? "" : `云端返回错误码 ${cloudCode}`;
      // The quota limit has to be explainable by the UI on its own ("this time only a local project was created"), so
      // it is mapped from the cloud error code rather than from the HTTP status.
      const mapped = cloudCode === null ? undefined : LOCAL_CODE_BY_CLOUD_CODE[cloudCode];
      throw new CollabError(mapped ?? errorCode(response.status), text(payload.message) || code || "协作项目请求未完成");
    }
    return record(payload.data);
  };
}

export function createCollabService(options: CollabServiceOptions): CollabService {
  const fetcher = options.fetcher ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const memmyHome = process.env.MEMMY_HOME?.trim() || join(homedir(), ".memmy");
  const projectsDir = options.projectsDir ?? join(memmyHome, "projects");
  /** Working directories for online projects that did not choose a folder, next to the project links. */
  const onlineWorkdirRoot = join(dirname(projectsDir), "online-projects");
  const agentSessionsDir = options.agentSessionsDir ?? join(memmyHome, "workspace", "sessions");
  const sidebarStatePath = options.sidebarStatePath ?? join(resolveAgentDataDir(memmyHome), "webui", "sidebar-state.json");
  const linkBase = (options.linkBaseUrl?.trim() || safeOrigin(options.cloudBaseUrl)).replace(/\/+$/u, "");
  const cloud = createCollabCloudRequest(options);

  /** Reads this machine's agent sessions; a session or agent that is gone reads as not found. */
  async function readLocal<T>(read: (reader: LocalSessionReader) => Promise<T>): Promise<T> {
    if (!options.localSessions) {
      throw new CollabError("memory_layer_unavailable", "无法读取本机任务，请重启 Memmy 后重试。");
    }
    try {
      return await read(options.localSessions);
    } catch (error) {
      if (error instanceof LocalSessionReadError) throw new CollabError(error.code, error.message);
      throw new CollabError("internal", "读取本机任务失败");
    }
  }

  function requireAccount(): CollabAccount {
    const account = options.getAccount();
    if (!account) {
      throw new CollabError("unauthorized", accountRequiredMessage(options));
    }
    return account;
  }

  /**
   * Reading other agents' tasks needs a separate authorization: the memory side's "scan existing agent
   * conversations" does not cover it, because this one syncs the selected tasks to the members.
   */
  async function requireAgentAccess(): Promise<{ disabledAgents: readonly string[] }> {
    const access = await (options.agentAccess?.() ?? PERMISSIVE_AGENT_ACCESS);
    if (!access.granted) throw new CollabError("forbidden", AGENT_ACCESS_REQUIRED_TEXT);
    return access;
  }

  /** The message shown when not authorized; both the UI and the command line use this sentence. */
  function agentAccessRequiredText(): string {
    return AGENT_ACCESS_REQUIRED_TEXT;
  }

  /**
   * One window of a project's sessions, shared by the board and the @ menu.
   *
   * <p>The cloud pages by member: a window carries so many members with a few rows each, and a section asks again
   * for its own next rows. Nothing is sliced here: the old code fetched every session and filtered locally, which
   * made the cloud's window pointless.</p>
   */
  async function listSessions(projectId: string, options: SessionListOptions = {}): Promise<CollabSessionPage> {
    const account = requireAccount();
    const stored = await readLinks(projectId, account.accountId);
    if (options.query) return searchInProject(projectId, options.query, stored);
    const params = new URLSearchParams();
    if (options.members !== undefined) params.set("members", String(options.members));
    if (options.perMember !== undefined) params.set("perMember", String(options.perMember));
    if (options.offsetMembers !== undefined) params.set("offsetMembers", String(options.offsetMembers));
    if (options.memberId !== undefined) params.set("member", options.memberId);
    if (options.recent !== undefined) params.set("recent", String(options.recent));
    if (options.offset !== undefined) params.set("offset", String(options.offset));
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const suffix = params.toString();
    const data = await cloud(`/projects/${encodeURIComponent(projectId)}/sessions${suffix ? `?${suffix}` : ""}`);
    // The board reuses this project to refresh the sidebar, so the binding has to come with it.
    const sessions = list(data.sessions).map((raw) => withLocalConversation(stored, withLink(raw)));
    return {
      project: { ...toProject(data.project), localProjectId: stored.localProjectId },
      sessions,
      total: sessions.length,
      ...(isRecord(data.memberCounts) ? { memberCounts: memberCountsOf(data.memberCounts) } : {}),
      ...(typeof data.membersLoaded === "number" ? { membersLoaded: data.membersLoaded } : {}),
      ...(typeof data.membersTotal === "number" ? { membersTotal: data.membersTotal } : {}),
      ...(typeof data.hasMoreMembers === "boolean" ? { hasMoreMembers: data.hasMoreMembers } : {}),
      ...(typeof data.memberTotal === "number" ? { memberTotal: data.memberTotal } : {}),
      ...(typeof data.hasMore === "boolean" ? { hasMore: data.hasMore } : {}),
      ...(typeof data.sessionsPerMemberRow === "number" ? { sessionsPerMemberRow: data.sessionsPerMemberRow } : {}),
      ...(isRecord(data.limits) ? { limits: data.limits } : {})
    };
  }

  /**
   * Keyword search inside one project. The range is the whole project rather than the members already loaded, so a
   * hit on a member below the window still shows up. An old cloud ignores `projectId`, so the result is filtered here
   * as well, and the project is read separately when the reply does not carry it.
   */
  async function searchInProject(projectId: string, query: string, stored: StoredLinks): Promise<CollabSessionPage> {
    const params = new URLSearchParams();
    params.set("q", searchKeywords(query).join(" "));
    params.set("projectId", projectId);
    params.set("limit", String(CLOUD_SEARCH_LIMIT));
    const data = await cloud(`/sessions/search?${params.toString()}`);
    const found = list(data.sessions)
      .map((raw) => withLocalConversation(stored, withLink(raw)))
      .filter((session) => session.projectId === projectId);
    const project = data.project === undefined
      ? await projectOf(projectId, stored)
      : { ...toProject(data.project), localProjectId: stored.localProjectId };
    return {
      project,
      sessions: found,
      total: found.length,
      ...(isRecord(data.limits) ? { limits: data.limits } : {})
    };
  }

  /** The project for a page whose reply did not carry it: read once from the list instead of a second sessions call. */
  async function projectOf(projectId: string, stored: StoredLinks): Promise<CollabProject> {
    const data = await cloud("/projects");
    const listed = list(data.projects).map(toProject).find((project) => project.id === projectId);
    if (!listed) throw new CollabError("not_found", "这个项目不在云端列表里。");
    return { ...listed, localProjectId: stored.localProjectId };
  }

  /** Member totals arrive as an object keyed by the numeric userId; validate each entry rather than trusting it. */
  function memberCountsOf(raw: Record<string, unknown>): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const [memberId, value] of Object.entries(raw)) {
      if (typeof value === "number" && Number.isFinite(value)) counts[memberId] = value;
    }
    return counts;
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  async function addedCollabAgents(): Promise<Array<{ sourceId: string; name: string; skillDirectory: string }>> {
    const agents = await loadCollabAgents();
    return agents.map((agent) => ({
      sourceId: agent.sourceId,
      name: agent.displayName,
      skillDirectory: agent.skillDirectory
    }));
  }

  async function listLocalSessions(input: { query?: string; sourceIds?: string[]; limit?: number; fresh?: boolean }) {
    const access = await requireAgentAccess();
    const data = await readLocal((reader) => reader.available({
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.sourceIds === undefined ? {} : { sourceIds: input.sourceIds }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      fresh: input.fresh === true
    }));
    // An agent turned off in settings is not listed even when it was read: this list is exactly what the user can see
    // and tick.
    const sessions = data.sessions
      .filter((session) => !access.disabledAgents.includes(session.sourceId))
      .map(toLocalSession);
    return { sessions, refreshing: data.refreshing };
  }

  const hasLinkedIndex = Boolean(options.localSessions?.linkedSessions);

  async function listForSync(selections: readonly CollabLinks[]): Promise<LocalAgentSession[]> {
    const reader = options.localSessions;
    if (!reader?.linkedSessions) return (await listLocalSessions({ limit: MAX_LOCAL_SESSIONS })).sessions;
    const access = await requireAgentAccess();
    const ids = linkedSourceIds(selections, access.disabledAgents);
    return ids.length ? reader.linkedSessions(ids) : [];
  }

  /** Upload progress per project, kept in memory: the board polls it while sessions arrive. */
  const syncProgress = new Map<string, CollabSyncProgress>();

  /**
   * The number of tasks each member can share in a project, delivered with the project list; the default is used
   * when an old cloud returns nothing.
   */
  let sessionsPerMember = DEFAULT_SESSIONS_PER_MEMBER;

  /**
   * Records the quota the cloud delivered; when an old cloud omits the field the previous value is kept and uploads
   * continue unaffected.
   */
  function noteSessionsPerMember(data: Record<string, unknown>): void {
    const value = data.sessionsPerMember;
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) sessionsPerMember = Math.floor(value);
  }

  function reportProgress(projectId: string, patch: Partial<CollabSyncProgress>): void {
    const current = syncProgress.get(projectId) ?? { running: false, total: 0, completed: 0, failed: 0 };
    syncProgress.set(projectId, { ...current, ...patch });
  }

  /** Serialize a project's uploads and board deletions so an in-flight upload cannot recreate a removed task. */
  const projectSessionWrites = new Map<string, Promise<unknown>>();

  function writeProjectSessions<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = projectSessionWrites.get(projectId) ?? Promise.resolve();
    const run = previous.then(task, task);
    projectSessionWrites.set(projectId, run);
    const cleanUp = () => {
      if (projectSessionWrites.get(projectId) === run) projectSessionWrites.delete(projectId);
    };
    void run.then(cleanUp, cleanUp);
    return run;
  }

  function enqueueUpload(projectId: string, task: () => Promise<void>): void {
    void writeProjectSessions(projectId, task).catch(() => undefined);
  }

  /** Saving links and reading them back take this lock; one at a time keeps the file consistent. */
  let queue: Promise<unknown> = Promise.resolve();
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Syncs take this lane instead of the lock: two of them would otherwise upload the same session twice. Uploads
   * inside one sync still run in parallel, and the lock is only taken to read and to record results.
   */
  let syncLane: Promise<unknown> = Promise.resolve();
  function serializedSync<T>(task: () => Promise<T>): Promise<T> {
    const run = syncLane.then(task, task);
    syncLane = run.catch(() => undefined);
    return run;
  }

  /** The share state of one task in the project, read by the switch next to the input. */
  function taskSharingOf(stored: StoredLinks, conversationId: string): TaskSharing {
    const mode = taskShareMode(stored, conversationId);
    return {
      // Keep the old field stable: only a complete task was `shared` in the old contract.
      shared: mode === "full_task",
      ...(mode && stored.taskModes[conversationId] ? { shareMode: mode } : {}),
      synced: Boolean(stored.synced[sessionKey({ sourceId: MEMMY_SOURCE_ID, conversationId })])
    };
  }

  // Keep the legacy upload list limited to full tasks. A board removal never deletes memory sources.
  async function saveTaskChoices(stored: StoredLinks, choices: Map<string, TaskShareMode | null>): Promise<number> {
    const listing = createListingReader(stored.projectId);
    const full = new Set(stored.sharedSessions);
    const excluded = new Set(stored.removedSessions);
    function apply(id: string, mode: TaskShareMode | null) {
      if (mode === "full_task") full.add(id);
      else full.delete(id);
      if (mode === null) excluded.add(id);
      else excluded.delete(id);
      if (mode === "project_info") stored.taskModes[id] = mode;
      else delete stored.taskModes[id];
    }
    function updateLists() {
      stored.sharedSessions = [...full];
      stored.removedSessions = [...excluded];
    }

    let removed = 0;
    const pending = new Map<string, TaskShareMode | null>();
    for (const [id, mode] of choices) {
      const key = sessionKey({ sourceId: MEMMY_SOURCE_ID, conversationId: id });
      const synced = stored.synced[key];
      if (mode === "full_task" || !synced) {
        pending.set(id, mode);
        continue;
      }
      if (requireAccount().accountId !== stored.accountId) throw new CollabError("unauthorized", "账号已切换");
      await deleteCloudSession(stored.projectId, synced.cloudSessionId, listing);
      delete stored.synced[key];
      apply(id, mode);
      // Persist each removal before the next network call. New shares wait until all deletes succeed.
      updateLists();
      await writeLinks(stored);
      removed++;
    }
    for (const [id, mode] of pending) apply(id, mode);
    updateLists();
    return removed;
  }

  /** A new draft may not have a session file yet. Its first message uses this saved choice. */
  function applyTaskSharing(
    projectId: string,
    accountId: string,
    conversationId: string,
    shared: boolean,
    requestedMode?: TaskShareMode
  ): Promise<TaskSharing & { started: number }> {
    const save = () => exclusive(async () => {
      const stored = await readLinks(projectId, accountId);
      const localProjectId = stored.localProjectId;
      if (!localProjectId) throw new CollabError("not_found", "这个项目里没有这条任务");

      const tasks = await listMemmyTaskSessions(localProjectId);
      if (!tasks.some((task) => task.conversationId === conversationId)) {
        const records = await readSessionRecords(join(agentSessionsDir, `websocket_${conversationId}.jsonl`));
        if (records && (records.projectId !== localProjectId || records.conversationId !== conversationId)) {
          throw new CollabError("not_found", "这个项目里没有这条任务");
        }
        if (records) tasks.push(toMemmyTaskSession(records));
      }

      const before = taskShareMode(stored, conversationId);
      const mode = shared ? requestedMode ?? before ?? stored.defaultTaskMode ?? "full_task" : null;
      await saveTaskChoices(stored, new Map([[conversationId, mode]]));
      await writeLinks(stored);
      const pending = mode === "full_task" ? sessionsToUpload(stored, tasks) : [];
      if (pending.length) {
        syncProgress.set(projectId, { running: true, total: pending.length, completed: 0, failed: 0 });
        enqueueUpload(projectId, () => runUpload(projectId, accountId));
      }
      return { ...taskSharingOf(stored, conversationId), started: pending.length };
    });
    // Let a pending upload finish recording its cloud ID before removing that board copy.
    return !shared || requestedMode === "project_info" ? writeProjectSessions(projectId, save) : save();
  }

  /**
   * The tasks to upload: those inside this project that are uploaded for the first time or whose content changed.
   * Only the most recent N interactions are taken (N is the quota the cloud delivers), since older ones would be
   * cleaned up by the cloud anyway. Memmy's own tasks also need sharing turned on; the rest stay local.
   */
  function sessionsToUpload(stored: StoredLinks, local: readonly LocalAgentSession[]): LocalAgentSession[] {
    const covered = linkedSessionKeys(stored, linkCandidates(stored, local));
    const inScope = local.filter((session) => session.sourceId === MEMMY_SOURCE_ID
      ? taskModeSharesFullTask(stored, session.conversationId)
      : covered.has(sessionKey(session)));
    return inScope
      // Sessions that survive only compressed are included: the body is decompressed on demand before the upload (see
      // the compressed reading in local-session-reader). Sessions the person archived in Codex never reach this list,
      // and an already shared one keeps its cloud copy instead of being uploaded again.
      .sort((left, right) => (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0))
      .slice(0, sessionsPerMember)
      .filter((session) => {
        const synced = stored.synced[sessionKey(session)];
        const staleClaudeSnapshot = session.sourceId === CLAUDE_CODE_SOURCE_ID
          && (synced?.claudeTranscriptRevision ?? 0) < CLAUDE_TRANSCRIPT_REVISION;
        // A retitled session needs a new upload even when its turns did not change: the board shows the title.
        return !synced || staleClaudeSnapshot || isNewer(session.updatedAt, synced.updatedAt) || session.title !== synced.title;
      });
  }

  /**
   * Uploads what the project still owes the cloud. The network part runs without the links lock and reports what
   * it stored instead of writing it: a slow upload must not hold someone else's save, and merging the result into
   * a fresh read keeps whatever that save changed.
   */
  async function uploadPending(
    stored: StoredLinks,
    local: readonly LocalAgentSession[],
    onProgress?: (result: CollabSyncResult) => void
  ): Promise<UploadOutcome> {
    const result: CollabSyncResult = { uploaded: 0, removed: 0, failed: 0 };
    const synced: Record<string, SyncedSession> = {};
    const pending = sessionsToUpload(stored, local);
    const preload = preloadSessions(pending);
    let next = 0;
    let fatal: unknown = null;

    // A small pool: progress stays per-session while the agents' batches load side by side.
    const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, pending.length) }, async () => {
      for (;;) {
        if (fatal) return;
        const index = next;
        if (index >= pending.length) return;
        next += 1;
        const session = pending[index]!;
        try {
          const cloudSessionId = await uploadSession(stored, session, await preload(session));
          if (cloudSessionId === null) continue;
          synced[sessionKey(session)] = {
            cloudSessionId,
            updatedAt: session.updatedAt,
            groupId: session.group?.id ?? null,
            // The listed title is what the next sync compares against, so a retitled session uploads once more.
            title: session.title,
            ...(session.sourceId === CLAUDE_CODE_SOURCE_ID ? { claudeTranscriptRevision: CLAUDE_TRANSCRIPT_REVISION } : {})
          };
          result.uploaded += 1;
        } catch (error) {
          if (error instanceof CollabError && (error.code === "unauthorized" || error.code === "forbidden")) {
            fatal = error;
            return;
          }
          result.failed += 1;
        }
        onProgress?.(result);
      }
    });
    await Promise.all(workers);
    if (fatal) throw fatal;
    return { result, synced };
  }

  /** Records what an upload stored, merged into a fresh read so a save made meanwhile is not lost. */
  async function recordUploaded(projectId: string, accountId: string, synced: Record<string, SyncedSession>): Promise<void> {
    if (!Object.keys(synced).length) return;
    await exclusive(async () => {
      const latest = await readLinks(projectId, accountId);
      for (const [key, entry] of Object.entries(synced)) {
        const { sourceId, conversationId } = parseSessionKey(key);
        if (sourceId === MEMMY_SOURCE_ID && !taskModeSharesFullTask(latest, conversationId)) continue;
        latest.synced[key] = entry;
      }
      await writeLinks(latest);
    });
  }

  /**
   * Uploads whatever this project still owes the cloud. It reads the links again, so a selection saved while an
   * earlier upload was running is picked up too, and its own list is what the progress counts against.
   */
  /**
   * The listed sessions plus any the caller already holds, with the held one winning. A session added by name is
   * known before it reaches the list (that snapshot may be up to fifteen seconds old), so counting only the list
   * would leave the one just added waiting for the next scan before it uploads.
   */
  function withKnownSessions(listed: readonly LocalAgentSession[], known: readonly LocalAgentSession[]): LocalAgentSession[] {
    if (!known.length) return [...listed];
    const byKey = new Map(known.map((session) => [sessionKey(session), session]));
    const merged = listed.map((session) => byKey.get(sessionKey(session)) ?? session);
    for (const session of known) {
      if (!merged.some((item) => sessionKey(item) === sessionKey(session))) merged.push(session);
    }
    return merged;
  }

  async function runUpload(projectId: string, accountId: string, known: readonly LocalAgentSession[] = []): Promise<void> {
    const stored = await readLinks(projectId, accountId);
    const local = await listForSync([stored]).catch(() => []);
    const candidates = [...withKnownSessions(local, known), ...await projectTaskSessions(stored)];
    const pending = sessionsToUpload(stored, candidates);
    syncProgress.set(projectId, { running: true, total: pending.length, completed: 0, failed: 0 });

    try {
      const { result, synced } = await uploadPending(stored, candidates, (progress) => {
        reportProgress(projectId, { completed: progress.uploaded + progress.failed, failed: progress.failed });
      });
      // Merge only what was uploaded: another save may have changed groups or exclusions in the meantime.
      await recordUploaded(projectId, accountId, synced);
      const latest = await readLinks(projectId, accountId);
      // This round finished, so the previous error no longer holds; otherwise it would stay on screen forever.
      if (latest.lastUploadError) {
        await exclusive(async () => {
          const cleared = await readLinks(projectId, accountId);
          if (!cleared.lastUploadError) return;
          delete cleared.lastUploadError;
          await writeLinks(cleared);
        }).catch(() => undefined);
      }
      // Still running only for sessions selected meanwhile; one that failed here waits for the next sync, and
      // counting it would leave the board showing an upload that is not happening.
      const attempted = new Set(pending.map(sessionKey));
      const remaining = sessionsToUpload(latest, candidates).filter((session) => !attempted.has(sessionKey(session)));
      reportProgress(projectId, {
        running: remaining.length > 0,
        total: result.uploaded + result.failed,
        completed: result.uploaded + result.failed,
        failed: result.failed
      });
    } catch (error) {
      // An upload failure used to only flip running back to false: failures that never heal on their own, such
      // as an expired login or removal from the project, showed up as "shared successfully but never visible" with
      // not one line in the log. A trace is left now and the reason is written into links, so list and share can
      // say that the last sync failed.
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Project ${projectId} upload did not complete: ${message}`);
      // Write to disk before flipping the state: by the time the board or the command line sees that it is no longer
      // uploading, the reason is readable and there is no gap.
      await exclusive(async () => {
        const latest = await readLinks(projectId, accountId);
        latest.lastUploadError = { message, at: new Date().toISOString() };
        await writeLinks(latest);
      }).catch(() => undefined);
      reportProgress(projectId, { running: false });
    }
  }

  /**
   * Reads the pending sessions of each agent in batches, each started when a worker first needs one of its sessions
   * and shared by the others. A session resolves to its record, "missing" when the agent no longer has it, or null
   * when its batch could not be read, which leaves it to a read of its own.
   */
  function preloadSessions(pending: readonly LocalAgentSession[]): (session: LocalAgentSession) => Promise<PreloadedSession> {
    const chunkOf = new Map<string, string[]>();
    const bySource = new Map<string, string[]>();
    for (const session of pending) {
      if (session.sourceId === MEMMY_SOURCE_ID) continue;
      const ids = bySource.get(session.sourceId) ?? [];
      ids.push(session.conversationId);
      bySource.set(session.sourceId, ids);
    }
    for (const [sourceId, ids] of bySource) {
      for (let start = 0; start < ids.length; start += READ_MANY_CHUNK) {
        const chunk = ids.slice(start, start + READ_MANY_CHUNK);
        for (const id of chunk) chunkOf.set(sessionKey({ sourceId, conversationId: id }), chunk);
      }
    }
    const loads = new Map<string[], Promise<Map<string, PreloadedSession> | null>>();
    return async (session) => {
      const chunk = chunkOf.get(sessionKey(session));
      if (!chunk) return null;
      let load = loads.get(chunk);
      if (!load) {
        load = readLocal((reader) => reader.readMany({ sourceId: session.sourceId, conversationIds: chunk, linked: true }))
          .then((data) => {
            const byId = new Map<string, PreloadedSession>(data.sessions.map((raw) => [raw.conversationId, record(raw)] as const));
            // An implementation without the unreadable field (the cloud memory service) reports nothing unreadable
            // and falls back to the old missing handling.
            for (const conversationId of data.unreadable ?? []) byId.set(conversationId, "unreadable");
            return byId;
          })
          // A failed batch: its sessions are read one by one instead.
          .catch(() => null);
        loads.set(chunk, load);
      }
      const loaded = await load;
      if (!loaded) return null;
      return loaded.get(session.conversationId) ?? "missing";
    };
  }

  /**
   * Rereads one session so the upload carries its latest turns; one session per request stays inside the cloud's
   * size limit.
   */
  async function uploadSession(
    stored: StoredLinks,
    session: LocalAgentSession,
    preloaded: PreloadedSession = null
  ): Promise<string | null> {
    const { projectId } = stored;
    if (session.sourceId === MEMMY_SOURCE_ID) {
      // Memmy's own tasks are not an external agent source; their turns live in this agent's session files.
      const task = await readMemmyTask(session.conversationId);
      if (!stored.localProjectId || task.projectId !== stored.localProjectId || task.conversationId !== session.conversationId) return null;
      return putCloudSession(projectId, MEMMY_SOURCE_ID, session.conversationId, task.title, task.updatedAt, task.turns);
    }
    if (preloaded === "missing") {
      throw new CollabError("not_found", "本机已找不到该任务");
    }
    if (preloaded === "unreadable") {
      throw new CollabError("toolkit_unsupported", ARCHIVED_SESSION_TEXT);
    }
    const local = preloaded
      ?? record(await readLocal((reader) => reader.read({ sourceId: session.sourceId, conversationId: session.conversationId, linked: true })));
    // A move or a change in selection can happen while preloading a batch. Independent picks follow the thread.
    if ((local.sourceId && local.sourceId !== session.sourceId)
      || (local.conversationId && local.conversationId !== session.conversationId)) return null;
    if ((await requireAgentAccess()).disabledAgents.includes(session.sourceId)) return null;
    const latest = await readLinks(projectId, stored.accountId);
    if (!sessionInProject(latest, { ...session, groupId: null })) {
      const observed = toGroup(local.group)?.id ?? null;
      if (local.group !== undefined && !sessionInProject(latest, { ...session, groupId: observed })) return null;
      const groupId = await currentAgentGroup(session, local);
      if (!sessionInProject(latest, { ...session, groupId })) return null;
    }
    if (requireAccount().accountId !== stored.accountId) return null;
    const turns = list(local.turns).slice(-MAX_UPLOAD_TURNS).map((raw) => {
      if (session.sourceId !== "codex") return toUploadTurn(raw);
      const turn = toTurn(raw);
      // Extract before clipping: attachment metadata can fill the entire cloud preview.
      const question = turn.question.trim().replace(/^# (?:Files mentioned by the user|Response annotations):[\s\S]*?^## My request:[ \t]*\r?\n/imu, "");
      return toUploadTurn({ ...turn, question: question.replace(/(?:\s*\[image \d+\])+\s*$/iu, "") });
    });
    // The listing includes names from Agent indexes that the transcript alone may lack.
    const title = session.title.trim() || text(local.title);
    return putCloudSession(projectId, session.sourceId, session.conversationId, title, isoOrNull(local.updatedAt), turns);
  }

  /**
   * Memmy's own tasks that belong to one local project. The agent records the project on each session, so a bound
   * online project can upload exactly its own tasks and nothing else on this computer.
   */
  async function listMemmyTaskSessions(localProjectId: string): Promise<LocalAgentSession[]> {
    const entries = await readdir(agentSessionsDir, { withFileTypes: true }).catch(() => []);
    const sessions: LocalAgentSession[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const path = join(agentSessionsDir, entry.name);
      const records = await readSessionRecords(path);
      if (!records) continue;
      if (records.projectId !== localProjectId) continue;
      sessions.push(toMemmyTaskSession(records));
    }
    return sessions;
  }

  /** The Memmy tasks of the bound project, when this project has one. */
  async function projectTaskSessions(stored: StoredLinks): Promise<LocalAgentSession[]> {
    return stored.localProjectId ? listMemmyTaskSessions(stored.localProjectId) : [];
  }

  /**
   * How this task looks in the sidebar: whether it is archived and what it was renamed to.
   *
   * <p>Archiving and renaming are written only into this person's local `sidebar-state.json`, never back into the
   * session file, so "choose tasks to sync", which reads the session files, does not see them. Without reading this,
   * the dialog would list tasks the sidebar already hides and show the old titles. A missing, unreadable or malformed
   * file is treated as "nothing archived, nothing renamed": the worst case is a few extra rows and stale titles.</p>
   */
  async function readSidebarTaskView(): Promise<{ archived: Set<string>; titles: Map<string, string> }> {
    const raw = await readFile(sidebarStatePath, "utf8").catch(() => null);
    if (!raw) return { archived: new Set(), titles: new Map() };
    let parsed: Record<string, unknown>;
    try {
      parsed = record(JSON.parse(raw));
    } catch {
      return { archived: new Set(), titles: new Map() };
    }
    const conversationIdOf = (key: unknown) => text(key).startsWith("websocket:") ? text(key).slice("websocket:".length) : "";
    const archived = new Set<string>();
    for (const key of list(parsed.archived_keys)) {
      const conversationId = conversationIdOf(key);
      if (conversationId) archived.add(conversationId);
    }
    const titles = new Map<string, string>();
    for (const [key, value] of Object.entries(record(parsed.title_overrides))) {
      const conversationId = conversationIdOf(key);
      const title = text(value).trim();
      if (conversationId && title) titles.set(conversationId, title);
    }
    return { archived, titles };
  }

  async function readMemmyTask(conversationId: string): Promise<MemmySessionRecords> {
    const records = await readSessionRecords(join(agentSessionsDir, `websocket_${conversationId}.jsonl`));
    if (!records) {
      throw new CollabError("not_found", "无法读取该 Memmy 任务");
    }
    return { ...records, turns: records.turns.slice(-MAX_UPLOAD_TURNS).map(toUploadTurn) };
  }

  async function putCloudSession(
    projectId: string,
    source: string,
    sourceSessionId: string,
    title: string,
    lastActiveAt: string | null,
    turns: CollabSessionTurn[]
  ): Promise<string> {
    const data = await cloud(`/projects/${encodeURIComponent(projectId)}/sessions`, {
      method: "PUT",
      timeoutMs: UPLOAD_TIMEOUT_MS,
      body: { sessions: [{ source, sourceSessionId, title, lastActiveAt, turns }] }
    });
    const id = text(record(list(data.sessions)[0]).id);
    if (!id) throw new CollabError("not_found", "云端未共享该任务。");
    return id;
  }

  /**
   * The project's cloud sessions, read once per save. `complete` means the list holds every session the project
   * reports, so an id that is missing from it really is gone rather than on a later page.
   */
  interface CloudSessionListing {
    ids: Set<string>;
    complete: boolean;
  }

  async function readCloudSessionListing(projectId: string): Promise<CloudSessionListing | null> {
    // One flat list of the project's most recent sessions, not the board's member window: `complete` is decided by
    // comparing this against `project.sessionCount`, and a window of five rows per member would never match.
    const data = await cloud(`/projects/${encodeURIComponent(projectId)}/sessions?recent=${LISTED_SESSIONS_LIMIT}`);
    const project = record(data.project);
    if (text(project.id) !== projectId || !Array.isArray(data.sessions)) return null;
    const listed = data.sessions.map((item) => text(record(item).id));
    if (listed.some((id) => !id)) return null;
    const ids = new Set(listed);
    const complete = typeof project.sessionCount === "number"
      && project.sessionCount === listed.length && ids.size === listed.length;
    return { ids, complete };
  }

  /** One read per save, so a batch of stale local records does not ask the cloud again for each one. */
  function createListingReader(projectId: string): () => Promise<CloudSessionListing | null> {
    let pending: Promise<CloudSessionListing | null> | null = null;
    return () => {
      pending ??= readCloudSessionListing(projectId).catch(() => null);
      return pending;
    };
  }

  /**
   * Removes one cloud session. A local record the cloud already dropped (quota eviction, an earlier save) is
   * skipped instead of sent as a delete that the cloud answers with a refusal. Older clouds report a missing
   * session as 403, so only a complete listing can prove it is gone; a real permission refusal keeps its error.
   */
  async function deleteCloudSession(
    projectId: string,
    cloudSessionId: string,
    listing?: () => Promise<CloudSessionListing | null>
  ): Promise<void> {
    if (listing) {
      const known = await listing();
      if (known?.complete && !known.ids.has(cloudSessionId)) return;
    }
    try {
      await cloud(`/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(cloudSessionId)}`, { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof CollabError && (error.code === "forbidden" || error.code === "not_found"))) throw error;
      // Read again rather than reuse the cached list: the refusal may follow another delete in this batch.
      const current = await readCloudSessionListing(projectId).catch((cause: unknown) => {
        // Losing the project or the membership explains the refusal better than the delete's own message.
        if (cause instanceof CollabError && (cause.code === "not_found" || cause.code === "unauthorized")) throw cause;
        return null;
      });
      if (!current?.complete || current.ids.has(cloudSessionId)) throw error;
    }
  }

  /** Clear confirmed removals in one links write so the next sync keeps them out of the project. */
  async function forgetRemovedSessions(projectId: string, accountId: string, sessionIds: ReadonlySet<string>): Promise<void> {
    if (!sessionIds.size) return;
    await exclusive(async () => {
      const stored = await readLinks(projectId, accountId);
      const entries = Object.entries(stored.synced).filter(([, synced]) => sessionIds.has(synced.cloudSessionId));
      if (!entries.length) return;
      const removedKeys = new Set(entries.map(([key]) => key));
      stored.sessions = stored.sessions.filter((link) => !removedKeys.has(sessionKey(link)));
      for (const [key, synced] of entries) {
        const { sourceId, conversationId } = parseSessionKey(key);
        delete stored.synced[key];
        if (sourceId === MEMMY_SOURCE_ID) {
          stored.sharedSessions = stored.sharedSessions.filter(id => id !== conversationId);
          delete stored.taskModes[conversationId];
          if (!stored.removedSessions.includes(conversationId)) stored.removedSessions.push(conversationId);
        }
        const group = stored.groups.find((link) => link.sourceId === sourceId && link.groupId === synced.groupId);
        if (group && !group.excluded.includes(conversationId)) group.excluded.push(conversationId);
      }
      await writeLinks(stored);
    });
  }

  function linksPath(projectId: string): string {
    return join(projectsDir, safeSegment(projectId), LINKS_FILE);
  }

  async function readLinks(projectId: string, accountId: string): Promise<StoredLinks> {
    const stored = parseStoredLinks(await readFile(linksPath(projectId), "utf8").catch(() => ""));
    // Links saved by another account on this computer are not this person's.
    return stored && stored.projectId === projectId && stored.accountId === accountId
      ? stored
      : { projectId, accountId, localProjectId: null, taskModes: {}, sharedSessions: [], removedSessions: [], workingDirectory: null, directoryChosen: false, groups: [], sessions: [], synced: {} };
  }

  async function readAllLinks(accountId: string): Promise<StoredLinks[]> {
    const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
    const all: StoredLinks[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const stored = parseStoredLinks(await readFile(join(projectsDir, entry.name, LINKS_FILE), "utf8").catch(() => ""));
      // A bound project syncs its Memmy tasks even when no other agent sessions are associated.
      // Records that only write a working directory are scanned too: duplicate binding detection has to see them and
      // release them.
      if (stored?.accountId === accountId && (stored.groups.length || stored.sessions.length || stored.localProjectId || stored.workingDirectory)) all.push(stored);
    }
    return all;
  }

  /**
   * One local project corresponds to one online project per account at a time: detach it from any other online
   * project first. The caller has to call this inside the exclusive lock so nothing else slips in between the two
   * writes.
   */
  async function releaseOtherBindings(accountId: string, localProjectId: string, keepProjectId: string): Promise<void> {
    for (const other of await readAllLinks(accountId)) {
      if (other.localProjectId !== localProjectId || other.projectId === keepProjectId) continue;
      other.localProjectId = null;
      await writeLinks(other);
    }
  }

  /**
   * The online project this local project is already shared to, asked from the cloud directly: the binding only
   * counts when the cloud still has that row, otherwise what is handed out cannot be opened.
   */
  async function projectBoundTo(accountId: string, localProjectId: string): Promise<{ project: CollabProject; localDirectory: string } | null> {
    const bound = (await readAllLinks(accountId)).filter((stored) => stored.localProjectId === localProjectId);
    if (!bound.length) return null;
    const data = await cloud("/projects");
    const projects = list(data.projects).map(toProject);
    for (const stored of bound) {
      const project = projects.find((candidate) => candidate.id === stored.projectId);
      if (project) return { project: { ...project, localProjectId }, localDirectory: stored.workingDirectory ?? "" };
    }
    return null;
  }

  async function writeLinks(stored: StoredLinks): Promise<void> {
    const path = linksPath(stored.projectId);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
    await rename(temporary, path);
  }

  /**
   * Forgets this computer's binding to a project the person is no longer in, after it was deleted or they left.
   * Only the binding goes: the local project and its sessions remain usable as a plain local project, and the
   * folder is remembered so rejoining runs there again. The write is queued behind any upload already running, so
   * a later read of the links never sees the old binding again.
   */
  async function releaseBinding(projectId: string, accountId: string, reason: "delete" | "leave"): Promise<void> {
    const stored = await readLinks(projectId, accountId);
    stored.localProjectId = null;
    stored.groups = [];
    stored.sessions = [];
    stored.synced = {};
    stored.taskModes = {};
    delete stored.defaultTaskMode;
    stored.sharedSessions = [];
    stored.removedSessions = [];
    await exclusive(() => writeLinks(stored)).catch((error: unknown) => {
      console.warn(`Project links not cleared after ${reason}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /**
   * Copies a project's cloud instructions to this computer, where its tasks read them, and caches the project
   * name, members, background and rules together with the session units they cover.
   *
   * <p>A project without background and rules is cached as well: agents in its linked directories use this entry
   * to learn which collaboration project the current directory belongs to. A write failure must not fail the cloud
   * call that carried the data: the board still shows it and the next read of the project list tries again.</p>
   */
  async function rememberInstructions(input: {
    project: Pick<CollabProject, "id" | "name" | "instructions">;
    scopes: readonly CollabInstructionScope[];
    /** Sent only when the member list is already at hand; when omitted, the members recorded last time are kept. */
    members?: readonly string[] | null;
  }): Promise<void> {
    if (!options.collabInstructions) return;
    // No local link at all (no working directory and no agent unit chosen): nothing should be injected into this
    // directory anyway, so no entry is created.
    if (!input.scopes.length) return;
    try {
      await options.collabInstructions.remember({
        projectId: input.project.id,
        scopes: input.scopes,
        text: input.project.instructions,
        name: input.project.name,
        ...(input.members ? { members: input.members } : {})
      });
    } catch (error) {
      console.warn(`Project instructions not cached for ${input.project.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Refresh only the project name and members: used when data is already at hand, such as a member list, and does
   * not rewrite background and rules.
   */
  async function rememberProjectInfo(
    projectId: string,
    info: { name?: string | null; members?: readonly string[] | null }
  ): Promise<void> {
    if (!options.collabInstructions) return;
    try {
      await options.collabInstructions.updateProjectInfo(projectId, info);
    } catch (error) {
      console.warn(`Project name or members not cached for ${projectId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * What this project's instructions cover: Memmy's own folder, every associated Agent unit (Claude Code folders,
   * Cursor workspaces, Codex projects), and any session associated on its own.
   */
  function instructionScopes(stored: StoredLinks): CollabInstructionScope[] {
    return instructionScopesFrom(stored, options.codexHome ? { codexHome: options.codexHome } : {});
  }

  /**
   * When the links change the scope follows: newly linked agent groups immediately carry the existing instructions
   * and unlinked ones stop carrying them; when there is no entry yet, one is created.
   */
  async function updateInstructionScopes(projectId: string, stored: StoredLinks): Promise<void> {
    if (!options.collabInstructions) return;
    const scopes = instructionScopes(stored);
    if (!scopes.length) return forgetInstructions(projectId);
    try {
      await options.collabInstructions.updateScopes(projectId, scopes);
    } catch (error) {
      console.warn(`Project instruction scopes not updated for ${projectId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Leaving a project drops the cache: the instructions belong to that cloud project and the person was not its
   * owner, so there is nothing of theirs to keep here. Stopping the share goes through
   * `handOverInstructions` instead.
   */
  async function forgetInstructions(projectId: string): Promise<void> {
    if (!options.collabInstructions) return;
    try {
      await options.collabInstructions.forget(projectId);
    } catch (error) {
      console.warn(`Project instructions not cleared for ${projectId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * When sharing stops (the cloud project is deleted), the background and rules are handed over to the creator's
   * local project: the cloud project is gone, but these are still this folder's rules and its tasks go on
   * following them.
   *
   * <p>The cloud copy overwrites it directly: while sharing, this was maintained only on the board (in the cloud),
   * and the local copy is whatever was left before sharing. The project itself moves on, so keeping the old
   * version would mean nothing (explicitly required by the user on 2026-10-29).</p>
   */
  async function handOverInstructions(directory: string | null, text: string): Promise<CollabInstructionsHandover> {
    const value = text.trim();
    if (!value || !directory || !options.projectInstructions) return "none";
    try {
      await options.projectInstructions.saveLocal(directory, value);
      return "saved";
    } catch (error) {
      console.warn(`Project instructions not kept locally for ${directory}: ${error instanceof Error ? error.message : String(error)}`);
      return "none";
    }
  }

  /**
   * Projects the person is still in, so a sync stops sending sessions to one they were removed from. When the
   * cloud cannot answer, every project is kept: a failed listing must not look like being removed everywhere.
   *
   * Once removed or after leaving, the cloud has already deleted this person's tasks in those two projects: this
   * computer drops the links, stops syncing and clears caches left by older versions; the local projects, tasks
   * and files are kept. Rejoining does not restore the deleted tasks automatically.
   */
  /**
   * Drops the links of projects a listing no longer has for this account.
   *
   * Being removed by the owner, stopping the share on another computer, or an interrupted unshare leaves this
   * computer pointing at a project the cloud no longer has. The sidebar then lists the local project as a plain one
   * (the badge comes from the cloud list) while the removal guard reads the leftover and refuses to remove it,
   * naming a "stop sharing" entry the interface does not show. Every successful listing passes its ids here, so the
   * leftover is cleared as soon as the list is read, whatever the agent-access setting is.
   *
   * @param accountId The account whose stray links are cleared.
   * @param joinedIds Project ids the cloud still lists for that account.
   */
  async function pruneLeftProjects(accountId: string, joinedIds: ReadonlySet<string>): Promise<void> {
    for (const stored of await readAllLinks(accountId)) {
      if (joinedIds.has(stored.projectId)) continue;
      try {
        await releaseBinding(stored.projectId, stored.accountId, "leave");
        await forgetInstructions(stored.projectId);
        await rm(join(projectsDir, safeSegment(stored.projectId), "sessions"), { recursive: true, force: true });
      } catch (error) {
        console.warn(`Project links not cleared after leaving ${stored.projectId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async function stillJoined(projects: StoredLinks[], accountId: string): Promise<StoredLinks[]> {
    if (!projects.length) return projects;
    const data = await cloud("/projects").catch(() => null);
    // A failed listing must not look like being removed everywhere: keep every project and clear nothing.
    if (!data) return projects;
    noteSessionsPerMember(record(data));
    const joined = new Set(list(data.projects).map((project) => text(record(project).id)));
    await pruneLeftProjects(accountId, joined);
    return projects.filter((stored) => joined.has(stored.projectId));
  }

  function requireInviteCode(reference: string): string {
    const code = parseInviteReference(reference);
    if (!code) {
      throw new CollabError("invalid_argument", "无法识别的邀请链接。请向项目成员重新获取。");
    }
    return code;
  }

  function withLink(raw: unknown): CollabProjectSession {
    const session = record(raw);
    const id = text(session.id);
    const title = text(session.title);
    // The link points at the cloud service landing page ({@code <origin>/api/s/<id>}): `/api` is the backend
    // context path, and without it the request never reaches the page, so the reader only sees Tomcat's 404. The
    // page explains how to read this task with `memmy-project session read`, and the body itself never appears
    // on the web; an agent should not open it but take the ID after `/api/s/` and read it as the skill rules say.
    const link = `${linkBase}/api/s/${id}`;
    const mine = session.mine === true;
    return {
      id,
      projectId: text(session.projectId),
      projectName: text(session.projectName),
      title,
      lastQuestion: text(session.lastQuestion),
      // On your own sessions your nickname is what other members see, so show the same name here.
      memberName: (mine ? options.getAccount()?.memberName?.trim() : "") || text(session.memberName),
      // Account ids are strings throughout: snowflake ids do not survive a round trip through a JS number.
      memberId: session.memberId === undefined || session.memberId === null ? null : String(session.memberId),
      mine,
      source: text(session.source),
      turnCount: number(session.turnCount),
      lastActiveAt: nullableText(session.lastActiveAt),
      trimmed: session.trimmed === true,
      link,
      shareText: shareTextFor(title, link)
    };
  }

  /**
   * The conversation id of your own Memmy task: the cloud does not return the source session id, but the local
   * links.json records the session behind every cloud copy, so one reverse lookup by cloud id is enough. Tasks
   * of other members or other agents stay null.
   */
  function withLocalConversation(stored: StoredLinks, session: CollabProjectSession): CollabProjectSession {
    if (!session.mine) return session;
    const entry = Object.entries(stored.synced).find(([, synced]) => synced.cloudSessionId === session.id);
    if (!entry) return session;
    const { sourceId, conversationId } = parseSessionKey(entry[0]);
    if (session.source === MEMMY_SOURCE_ID) return { ...session, conversationId };
    // Earlier clients recorded the sidebar title but uploaded the transcript fallback.
    const title = entry[1].title?.trim();
    if (sourceId !== session.source || !title || title === session.title) return session;
    return { ...session, title, shareText: shareTextFor(title, session.link) };
  }

  /**
   * What the cloud found inside the turns, as `taskId#round` plus a quote. Missing in replies from a cloud that
   * only looked at titles and questions, which the command prints as one line the way it used to.
   */
  function withSearchHits(session: CollabProjectSession, raw: unknown): SessionSearchHit {
    const hits = list(record(raw).hits)
      .map((hit) => ({ turnNo: number(record(hit).turnNo), snippet: text(record(hit).snippet) }))
      .filter((hit) => hit.turnNo > 0)
      .slice(0, MAX_SEARCH_HITS);
    return { ...session, projectNames: [], hits };
  }

  /**
   * Collaboration tasks are kept in the cloud only. Older versions wrote referenced tasks into each project's
   * sessions directory; those leftovers are cleaned up at startup and nothing new is written afterwards. A failed
   * cleanup does not affect later use.
   */
  async function removeLegacySessionCaches(): Promise<void> {
    const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) =>
      rm(join(projectsDir, entry.name, "sessions"), { recursive: true, force: true }).catch(() => undefined)
    ));
  }
  void removeLegacySessionCaches();

  /**
   * Questions of these tasks, one read per agent. The title and the latest question are already known; the read
   * adds the earlier ones. An agent that is gone contributes only what the list already had.
   */
  async function questionText(sessions: readonly LocalAgentSession[]): Promise<Map<string, string>> {
    const textOf = new Map(sessions.map((session) => [sessionKey(session), squash(`${session.title}\n${session.lastQuestion}`)]));
    const bySource = new Map<string, LocalAgentSession[]>();
    for (const session of sessions) {
      const group = bySource.get(session.sourceId) ?? [];
      group.push(session);
      bySource.set(session.sourceId, group);
    }
    await Promise.all([...bySource].map(async ([sourceId, group]) => {
      try {
        const data = await readLocal((reader) => reader.readMany({
          sourceId,
          conversationIds: group.map((session) => session.conversationId)
        }));
        for (const full of data.sessions) {
          textOf.set(
            sessionKey({ sourceId, conversationId: full.conversationId }),
            squash([full.title, ...full.turns.map((turn) => turn.question)].join("\n"))
          );
        }
      } catch (error) {
        if (error instanceof CollabError && (error.code === "not_found" || error.code === "invalid_argument")) return;
        throw error;
      }
    }));
    return textOf;
  }

  /** The named conversation, from the fresh list or a direct read. Null when Memmy has not seen it. */
  /**
   * The named conversation, read directly, with the list as the fallback. The agent already says which session
   * it is, so reading that one file (a second or two) beats listing every store's most recent thirty (several
   * seconds) for an answer only one of them is needed for.
   *
   * The list is used only when a direct read fails: when an agent moved its storage, or the session is no longer
   * in its records, candidates are then listed by working directory. Callers that need group information (to judge
   * whole-group linking) add one more step: when the record read back carries no group, the list is consulted again.
   */
  async function sessionByIdentity(
    sourceId: string,
    conversationId: string,
    options: { needGroup?: boolean } = {}
  ): Promise<LocalAgentSession | null> {
    try {
      const full = await readLocal((reader) => reader.read({ sourceId, conversationId }));
      // The identity comes from the caller: the record read back only overrides it when it carries a value,
      // otherwise the session key would be built as undefined:xxx, a name that never reaches links and never
      // gets uploaded.
      const session: LocalAgentSession = {
        sourceId: full.sourceId || sourceId,
        agentName: full.agentName || sourceId,
        conversationId: full.conversationId || conversationId,
        title: full.title,
        lastQuestion: full.lastQuestion,
        workspacePath: full.workspacePath,
        group: full.group,
        updatedAt: full.updatedAt,
        turnCount: full.turns.length
      };
      if (!options.needGroup || full.group !== undefined) return session;
    } catch (error) {
      if (!(error instanceof CollabError && error.code === "not_found")) throw error;
      if (options.needGroup) return null;
    }
    const listed = await readLocal((reader) => reader.available({ sourceIds: [sourceId], limit: ADD_CANDIDATE_LIMIT, fresh: true }));
    return listed.sessions.map(toLocalSession)
      .find((session) => session.sourceId === sourceId && session.conversationId === conversationId) ?? null;
  }

  async function currentAgentGroup(
    session: { sourceId: string; conversationId: string }, preloaded?: Record<string, unknown>
  ): Promise<string | null> {
    const { sourceId, conversationId } = session;
    const reader = options.localSessions;
    if (!reader) return null;
    if (reader.groupForSession || (sourceId === "codex" && (reader.codexAssignment || reader.indexedCodexSessions))) {
      return await currentSessionGroup(reader, session) ?? null;
    }
    // Older readers return the current group on read, or only on the listing.
    if (!preloaded) return (await sessionByIdentity(sourceId, conversationId, { needGroup: true }))?.group?.id ?? null;
    if (preloaded.group !== undefined) return toGroup(preloaded.group)?.id ?? null;
    const listing = await reader.available({ sourceIds: [sourceId], limit: MAX_LOCAL_SESSIONS, fresh: true });
    return listing.sessions.find(s => sessionKey(s) === sessionKey(session))?.group?.id ?? null;
  }

  // null means an unbound conversation can use the usual account-wide task search.
  // An empty list means its project access was disabled or explicitly excluded.
  async function sessionProjectScope(
    sourceId: string, conversationId: string, purpose: "tasks" | "knowledge"
  ): Promise<CollabProject[] | null> {
    const account = requireAccount();
    const ownTask = purpose === "tasks" && sourceId === MEMMY_SOURCE_ID;
    if (!ownTask && (await requireAgentAccess()).disabledAgents.includes(sourceId)) return [];
    const projects = list((await cloud("/projects")).projects).map(toProject);
    const records = await Promise.all(projects.map(async project => ({ project, links: await readLinks(project.id, account.accountId) })));
    // A previous upload cannot establish current ownership after a sidebar move.
    const needsGroup = records.some(({ links }) => links.groups.some(group => group.sourceId === sourceId));
    const groupId = needsGroup ? await currentAgentGroup({ sourceId, conversationId }) : null;
    const linked = records.filter(({ links }) => sessionInProject(links, { sourceId, conversationId, groupId }));
    if (linked.length) return linked.map(({ project }) => project);
    const excluded = records.some(({ links }) => links.groups.some(group => group.sourceId === sourceId
      && group.groupId === groupId && group.excluded.includes(conversationId)));
    return excluded ? [] : null;
  }

  /**
   * The task this command is running inside, when the agent did not name it. One task in the directory is that
   * one, unless a sentence was given and it is not in the task. Several tasks need a sentence that is in exactly
   * one of them.
   */
  async function chooseAddSession(candidates: readonly LocalAgentSession[], hint: string): Promise<SessionPick | { kind: "one"; session: LocalAgentSession }> {
    if (!candidates.length) return { kind: "none" };
    const shown = candidates.slice(0, ADD_HINT_READS);
    if (!hint) {
      return candidates.length === 1
        ? { kind: "one", session: candidates[0]! }
        : { kind: "many", sessions: shown, reason: "need-hint" };
    }
    const needle = squash(hint);
    const listed = (session: LocalAgentSession) => squash(`${session.title}\n${session.lastQuestion}`).includes(needle);
    const fast = shown.filter(listed);
    if (fast.length === 1) return { kind: "one", session: fast[0]! };
    if (fast.length > 1) return { kind: "many", sessions: fast, reason: "ambiguous" };
    const textOf = await questionText(shown);
    const matched = shown.filter((session) => (textOf.get(sessionKey(session)) ?? "").includes(needle));
    if (candidates.length === 1) {
      return matched.length === 1 ? { kind: "one", session: matched[0]! } : { kind: "unmatched", session: candidates[0]! };
    }
    if (matched.length === 1) return { kind: "one", session: matched[0]! };
    if (!matched.length) return { kind: "many", sessions: shown, reason: "miss" };
    return { kind: "many", sessions: matched, reason: "ambiguous" };
  }

  /**
   * A task submitted by an agent the user added: all rounds are uploaded together, and the same first question
   * overwrites the same task. After the upload, this task's local record file is searched for by the submitted
   * original text: when it is found it is bound and synced from the file afterwards; when it is not found (or
   * not within 5 seconds) the user is told to say "update to project" in that agent later.
   */
  async function addSubmittedTask(
    projects: Awaited<ReturnType<CollabService["listProjects"]>>["projects"],
    project: string,
    submission: SubmittedTask
  ): Promise<{ text: string; ok?: true }> {
    const title = submission.title.trim();
    const turns = submission.turns.filter((turn) => turn.question.trim() || turn.reply.trim());
    if (!project) {
      return { text: "已收到任务内容，还没有加入。请带上项目名称和同样的 --file 再运行。" };
    }
    if (!turns.length) return { text: "任务内容里没有可加入的轮次，请整理后重试。" };
    const matched = matchProjectName(projects, project);
    if (matched.kind !== "exact") return { text: formatProjectProblem(matched, project, turns[0]!.question) };
    const known = (await loadCollabAgents()).find((agent) => agent.displayName === submission.agentName.trim());
    const sourceId = known?.sourceId ?? "submitted";
    const conversationId = submittedConversationId(submission.agentName, turns[0]!.question);
    const updatedAt = new Date().toISOString();
    const cloudSessionId = await putCloudSession(
      matched.project.id,
      sourceId,
      conversationId,
      title,
      updatedAt,
      turns.map((turn) => toUploadTurn({
        question: turn.question,
        reply: turn.reply,
        steps: [],
        startedAt: turn.at?.trim() || updatedAt
      }))
    );
    const account = requireAccount();
    const key = sessionKey({ sourceId, conversationId });
    let replaced = false;
    await exclusive(async () => {
      const stored = await readLinks(matched.project.id, account.accountId);
      if (!stored.sessions.some((link) => sessionKey(link) === key)) {
        stored.sessions.push({ sourceId, conversationId });
      } else {
        replaced = true;
      }
      stored.synced[key] = { cloudSessionId, updatedAt, groupId: null, title };
      await writeLinks(stored);
    });

    // Locating waits at most 5 seconds: the search may be slow and the user should not wait for it. When it does not
    // arrive in time the search continues in the background and binds once found.
    const located = known
      ? await locateWithinDeadline({
        skillDirectory: known.skillDirectory,
        submitted: turns,
        ...(submission.sourcePath?.trim() ? { sourcePath: submission.sourcePath.trim() } : {})
      })
      : null;
    const bound = located ? await bindRecordFile(matched.project.id, account.accountId, key, located, title, turns) : false;
    if (!located) {
      void locateWithinDeadline({
        skillDirectory: known?.skillDirectory ?? "",
        submitted: turns,
        ...(submission.sourcePath?.trim() ? { sourcePath: submission.sourcePath.trim() } : {})
      }).then(async (late) => {
        if (!late) return;
        await bindRecordFile(matched.project.id, account.accountId, key, late, title, turns).catch(() => undefined);
      }).catch(() => undefined);
    }
    const count = String(turns.length);
    if (bound) {
      return {
        ok: true,
        text: [
          replaced
            ? `已更新项目「${matched.project.name}」中的任务「${title}」，共 ${count} 轮。`
            : `已把任务「${title}」加入「${matched.project.name}」，共 ${count} 轮。`,
          "之后这条任务的新内容会自动同步到项目。"
        ].join("\n")
      };
    }
    return {
      ok: true,
      text: replaced
        ? `已更新项目「${matched.project.name}」中的任务「${title}」，共 ${count} 轮。`
        : [
            `已把任务「${title}」加入「${matched.project.name}」，共 ${count} 轮。`,
            "Memmy 读不到这条任务的本地记录，之后要更新，在这里说「更新到项目」。"
          ].join("\n")
    };
  }

  /**
   * Bind the record file: replace the content from the file first (keeping the title the agent submitted), then
   * write the binding into the link record.
   */
  async function bindRecordFile(
    projectId: string,
    accountId: string,
    key: string,
    binding: RecordBinding,
    title: string,
    submitted: RecordedTurn[]
  ): Promise<boolean> {
    const info = await stat(binding.path).catch(() => null);
    if (!info?.isFile()) return false;
    const fileTurns = await readRecordFile(binding.path, binding.reader).catch(() => []);
    if (!fileTurns.length || !readCoversSubmitted(fileTurns, submitted)) return false;
    const after = await stat(binding.path).catch(() => null);
    if (!after || !sameRecordFile(info, after)) return false;
    binding.identity = recordIdentity(info, fileTurns);
    const { sourceId, conversationId } = parseSessionKey(key);
    const latest = await readLinks(projectId, accountId);
    if (!latest.sessions.some(s => sessionKey(s) === key) || options.getAccount()?.accountId !== accountId) return false;
    try {
      const cloudSessionId = await putCloudSession(
        projectId,
        sourceId,
        conversationId,
        title,
        new Date().toISOString(),
        fileTurns.map((turn) => toUploadTurn({
          question: turn.question,
          reply: turn.reply,
          steps: [],
          startedAt: turn.at ?? new Date().toISOString()
        }))
      );
      await exclusive(async () => {
        const stored = await readLinks(projectId, accountId);
        const entry = stored.synced[key];
        // The task may have been deleted: no binding is written then, so no record points at a deleted task.
        if (!entry) return;
        entry.cloudSessionId = cloudSessionId;
        entry.updatedAt = new Date().toISOString();
        entry.source = binding;
        await writeLinks(stored);
      });
      return true;
    } catch {
      return false;
    }
  }

  function sameRecordFile(before: Stats, after: Stats): boolean {
    return before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs && before.size === after.size;
  }

  function recordIdentity(info: Stats, turns: RecordedTurn[]): string {
    // A path can be reused, and a log can be overwritten in place. Keep only a digest of the first question.
    return submittedConversationId([info.dev, info.ino, info.birthtimeMs].join("/"), turns.find(t => t.question)?.question ?? "");
  }

  /**
   * Tasks with a bound record: when the file changes it is re-read with the bound reading mode and uploaded
   * again; when the file is gone, syncing stops and the content stays in the project. The title stays the one
   * from submission and is not replaced by the title inside the file.
   */
  async function syncBoundRecords(projectId: string, accountId: string, skipSourceIds: readonly string[] = []): Promise<{ uploaded: number; failed: number }> {
    const stored = await readLinks(projectId, accountId);
    if (!Object.values(stored.synced).some((entry) => entry.source)) return { uploaded: 0, failed: 0 };
    let uploaded = 0;
    let failed = 0;
    const changed = new Map<string, string>();
    for (const [key, synced] of Object.entries(stored.synced)) {
      const binding = synced.source;
      if (!binding || !stored.sessions.some(s => sessionKey(s) === key)) continue;
      const original = JSON.stringify(synced);
      // An agent turned off in settings no longer has its record file read: tasks already in the project are kept and
      // only updates pause.
      if (skipSourceIds.includes(parseSessionKey(key).sourceId)) continue;
      const info = await stat(binding.path).catch(() => null);
      if (!info?.isFile()) {
        delete synced.source;
        changed.set(key, original);
        continue;
      }
      if (binding.identity && info.mtimeMs === binding.mtimeMs) continue;
      const turns = await readRecordFile(binding.path, binding.reader).catch(() => []);
      if (!turns.length) continue;
      const { sourceId, conversationId } = parseSessionKey(key);
      const after = await stat(binding.path).catch(() => null);
      if (!after || !sameRecordFile(info, after)) continue;
      const identity = recordIdentity(info, turns);
      if (!binding.identity) {
        // Legacy records used the agent name and original question as the session identity.
        if (binding.mtimeMs && Math.floor(info.birthtimeMs) > Math.floor(binding.mtimeMs)) continue;
        const agent = (await loadCollabAgents()).find(item => item.sourceId === sourceId);
        if (!agent || !turns.some(t => submittedConversationId(agent.displayName, t.question) === conversationId)) continue;
        binding.identity = identity;
        changed.set(key, original);
        if (info.mtimeMs === binding.mtimeMs) continue;
      }
      if (binding.identity !== identity) continue;
      const latest = await readLinks(projectId, accountId);
      if (!latest.sessions.some(s => sessionKey(s) === key) || options.getAccount()?.accountId !== accountId
        || JSON.stringify(latest.synced[key]) !== original) continue;
      try {
        synced.cloudSessionId = await putCloudSession(
          stored.projectId,
          sourceId,
          conversationId,
          synced.title ?? turns[0]?.question ?? "",
          new Date().toISOString(),
          turns.map((turn) => toUploadTurn({
            question: turn.question,
            reply: turn.reply,
            steps: [],
            startedAt: turn.at ?? new Date().toISOString()
          }))
        );
        synced.updatedAt = new Date().toISOString();
        binding.mtimeMs = info.mtimeMs;
        uploaded += 1;
        changed.set(key, original);
      } catch {
        failed += 1;
      }
    }
    if (changed.size) await exclusive(async () => {
      // A slow upload must not undo an unlink or a new selection saved while it ran.
      const latest = await readLinks(projectId, accountId);
      for (const [key, original] of changed) {
        if (JSON.stringify(latest.synced[key]) === original) latest.synced[key] = stored.synced[key]!;
      }
      await writeLinks(latest);
    });
    return { uploaded, failed };
  }

  return {
    async listProjects() {
      const account = requireAccount();
      const data = await cloud("/projects");
      // The quota arrives with the project list: it is recorded on every listing, so a full sync does not wait for it.
      noteSessionsPerMember(record(data));
      const projects = list(data.projects).map(toProject);
      // The same listing tells this computer which shared projects it is no longer in; clearing them here keeps the
      // sidebar from listing a leftover as a plain local project that cannot be removed.
      await pruneLeftProjects(account.accountId, new Set(projects.map((project) => project.id)));
      // Each project's local working project is recorded on this computer, next to its session links.
      const bound = await Promise.all(projects.map(async (project) => {
        const stored = await readLinks(project.id, account.accountId);
        // The list is read at every launch, so this is where members pick up instructions the owner changed.
        // The project name is cached along: the list carries no member details, so members are filled in only when
        // the list is at hand (see listMembers).
        await rememberInstructions({ project, scopes: instructionScopes(stored) });
        return { ...project, localProjectId: stored.localProjectId };
      }));
      // An old cloud without this list leaves the field empty, so the desktop keeps the request it just recorded
      // locally and one refresh does not wipe "pending".
      // Demo eligibility travels with the list too: the cloud decides who may go through the guide, and both entry
      // points on the desktop rely on it.
      const demoEligible = typeof data.demoEligible === "boolean" ? { demoEligible: data.demoEligible } : {};
      if (!Array.isArray(data.applications)) return { projects: bound, ...demoEligible };
      const decisions = Array.isArray(data.decisions)
        ? list(data.decisions).map(toDecision).filter((decision): decision is CollabApplicationDecision => decision !== null)
        : undefined;
      return {
        projects: bound,
        applications: list(data.applications).map(toApplication),
        ...(decisions ? { decisions } : {}),
        ...(typeof data.maxOwnedProjects === "number" ? { maxOwnedProjects: data.maxOwnedProjects } : {}),
        ...demoEligible
      };
    },

    async createProject(name, directory, options) {
      const account = requireAccount();
      const localProjectId = options?.localProjectId?.trim() || "";
      // Idempotent: when this local project was already shared and both the cloud project and the binding still
      // exist, that one is reused.
      // Without this step, a cloud project that still exists while the local record was lost (a timed-out response, a
      // failed file write) turns the next share click into a second project with the same name.
      const reused = localProjectId ? await projectBoundTo(account.accountId, localProjectId) : null;
      if (reused) return reused;
      const data = await cloud("/projects", {
        method: "POST",
        body: {
          name,
          ...(options?.demo ? { demo: true } : {}),
          // The cloud dedupes on (owner, localProjectId): when a retry arrives after a lost response, the same
          // project comes back.
          ...(localProjectId ? { localProjectId } : {})
        }
      });
      const project = toProject(data.project);
      const localDirectory = await prepareWorkingDirectory(onlineWorkdirRoot, project.name, directory);
      // The directory and the binding are written inside the same lock: a failure in between leaves no orphan with a
      // cloud project this computer does not know about, so it is not bound again as a new project on the next
      // launch.
      await exclusive(async () => {
        if (localProjectId) await releaseOtherBindings(account.accountId, localProjectId, project.id);
        const stored = await readLinks(project.id, account.accountId);
        stored.workingDirectory = localDirectory;
        // When the cloud comes back with the same key (the retry hit the deduplication), this project originally
        // belonged to this local project.
        if (localProjectId) stored.localProjectId = localProjectId;
        await writeLinks(stored);
      });
      return { project: { ...project, localProjectId: localProjectId || null }, localDirectory };
    },

    async ensureWorkingDirectory(projectId, name, directory) {
      const account = requireAccount();
      return exclusive(async () => {
        const stored = await readLinks(projectId, account.accountId);
        // A project created earlier keeps the folder it already had, so its tasks stay where they were.
        const existing = directory ? undefined : stored.workingDirectory;
        // Without a name (an old cloud that sent none) the id is the only label left for the folder.
        const localDirectory = existing
          ?? await prepareWorkingDirectory(onlineWorkdirRoot, name?.trim() || projectId, directory);
        if (!stored.workingDirectory) {
          stored.workingDirectory = localDirectory;
          await writeLinks(stored);
          // Once the working directory is in place the project has a scope on this computer: the entry is created or
          // updated immediately, so tasks under it know from the first round which collaboration project they belong
          // to without waiting for the next list sync.
          await updateInstructionScopes(projectId, stored);
        }
        return { localDirectory, chosen: Boolean(directory) || (Boolean(existing) && stored.directoryChosen) };
      });
    },

    async bindLocalProject(projectId, localProjectId) {
      const account = requireAccount();
      return exclusive(async () => {
        // One local project corresponds to one online project at a time. Rebinding releases the old one first:
        // otherwise two projects with the same name hold it, a lookup by name finds several candidates, and the
        // command line gets stuck asking for the full name.
        await releaseOtherBindings(account.accountId, localProjectId, projectId);
        const stored = await readLinks(projectId, account.accountId);
        stored.localProjectId = localProjectId;
        await writeLinks(stored);
        return { ok: true as const };
      });
    },

    async ensureMemorySpace(projectId) {
      // Fire-and-forget on the cloud side: it only queues the space for a project that has none, so a failure here
      // must never keep the board from opening. The caller decides what to do with `queued`.
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/memory-space/ensure`, { method: "POST", body: {} });
      return { queued: data.queued === true };
    },

    async localProjectIdFor(projectId) {
      const account = requireAccount();
      return (await readLinks(projectId, account.accountId)).localProjectId;
    },

    async agentUsage(projectId) {
      const account = requireAccount();
      const project = linkUsage(await readLinks(projectId, account.accountId));
      const recent: Record<string, string | null> = {};
      for (const stored of await readAllLinks(account.accountId)) {
        for (const [sourceId, at] of Object.entries(linkUsage(stored))) {
          recent[sourceId] = laterIso(recent[sourceId] ?? null, at);
        }
      }
      return { project, recent };
    },

    /**
     * Directory → collaboration project: the links file of each local project is read and matched by working
     * directory.
     *
     * <p>{@code readAllLinks} is not used here: it only picks projects that still owe the cloud something (bound
     * or with sessions chosen), while a project that was just created and synced nothing should still bring its
     * knowledge bases into search. The number of directories is on the order of local projects, so the cost is
     * negligible.</p>
     */
    async cloudProjectForDirectory(directory) {
      const account = options.getAccount();
      const key = collabInstructionsDirectoryKey(directory);
      if (!account || !key) return null;
      const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const stored = parseStoredLinks(await readFile(join(projectsDir, entry.name, LINKS_FILE), "utf8").catch(() => ""));
        if (!stored || stored.accountId !== account.accountId || !stored.workingDirectory) continue;
        if (collabInstructionsDirectoryKey(stored.workingDirectory) === key) return stored.projectId;
      }
      return null;
    },

    async projectsForAgentSession(sourceId, conversationId) {
      return await sessionProjectScope(sourceId, conversationId, "knowledge") ?? [];
    },

    listSessions,

    async candidateSessions(projectId, input = {}) {
      const limit = input.limit ?? CANDIDATE_LIMIT;
      // A keyword here searches the whole project, not the member window the board loaded; take the first `limit`.
      if (input.query) {
        const page = await listSessions(projectId, { query: input.query, limit });
        return { sessions: page.sessions.slice(0, limit) };
      }
      // Without a keyword the @ menu wants the project's most recent tasks, not five per member: this reads
      // straight in that order instead of going through the member window.
      const account = requireAccount();
      const stored = await readLinks(projectId, account.accountId);
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/sessions?recent=${limit}`);
      return { sessions: list(data.sessions).map((raw) => withLocalConversation(stored, withLink(raw))) };
    },

    async readSessionDetail(sessionId) {
      // Same payload the reference reads, and the reader stays a viewer.
      const data = record((await cloud(`/sessions/${encodeURIComponent(sessionId)}`)).session);
      const session = withLink(data);
      if (session.mine && session.projectId) {
        const stored = await readLinks(session.projectId, requireAccount().accountId);
        return { session: withLocalConversation(stored, session), turns: list(data.turns).map(toTurn) };
      }
      return { session, turns: list(data.turns).map(toTurn) };
    },



    listLocalSessions,

    listAddedAgents: addedCollabAgents,

    async getLinks(projectId) {
      const account = requireAccount();
      const stored = await readLinks(projectId, account.accountId);
      return { groups: stored.groups, sessions: stored.sessions };
    },

    saveLinks(projectId, links, options) {
      const account = requireAccount();
      return exclusive(async () => {
        const stored = await readLinks(projectId, account.accountId);
        // Linked tasks are matched again against local tasks, which is another operation that reads other agents.
        await requireAgentAccess();
        const { sessions: listed } = await listLocalSessions({ limit: MAX_LOCAL_SESSIONS });
        // When the command line has already read that session it is passed along: the snapshot takes up to 15 seconds
        // to refresh, and relying on it alone would push the task just added past the next sync.
        const known = options?.knownSessions ?? [];
        const local = withKnownSessions(listed, known);
        const tasks = await projectTaskSessions(stored);
        const candidates = linkCandidates(stored, [...local, ...tasks]);
        // Both sides are judged on the same candidates, so only what the person changed is removed.
        const before = linkedSessionKeys(stored, candidates);
        const after = linkedSessionKeys(links, candidates);
        const listing = createListingReader(projectId);
        let removed = 0;
        for (const key of before) {
          const synced = stored.synced[key];
          if (after.has(key) || !synced) continue;
          await deleteCloudSession(projectId, synced.cloudSessionId, listing);
          delete stored.synced[key];
          const { sourceId, conversationId } = parseSessionKey(key);
          const candidate = candidates.find((item) => sessionKey(item) === key);
          stored.sessions = stored.sessions.filter((link) => sessionKey(link) !== key);
          for (const group of stored.groups) {
            if (group.sourceId === sourceId && (group.groupId === synced.groupId || group.groupId === candidate?.groupId)
              && !group.excluded.includes(conversationId)) group.excluded.push(conversationId);
          }
          // Persist each confirmed deletion and exclusion to prevent background sync recreating it.
          await writeLinks(stored);
          removed += 1;
        }
        stored.groups = links.groups;
        stored.sessions = links.sessions;
        // When the linked agent groups change, the scope of the existing instructions follows.
        await updateInstructionScopes(projectId, stored);

        // The selection is saved before any upload, so closing the board or the app never loses it.
        const pending = sessionsToUpload(stored, [...local, ...tasks]);
        await writeLinks(stored);
        // Old members of a group may be absent from the picker. Discover them off the save path.
        if (!pending.length && !(stored.groups.length && hasLinkedIndex)) {
          syncProgress.delete(projectId);
          return { uploaded: 0, removed, failed: 0 };
        }

        syncProgress.set(projectId, { running: true, total: pending.length, completed: 0, failed: 0 });
        enqueueUpload(projectId, () => runUpload(projectId, account.accountId, known));
        return { uploaded: 0, removed, failed: 0, started: pending.length };
      });
    },

    async getSyncProgress(projectId) {
      return syncProgress.get(projectId) ?? { running: false, total: 0, completed: 0, failed: 0 };
    },

    async getTaskSharing(projectId, conversationId) {
      const account = requireAccount();
      // A fast first turn may complete while its draft is still saving the sharing choice.
      const stored = await exclusive(() => readLinks(projectId, account.accountId));
      const sharing = taskSharingOf(stored, conversationId);
      if (sharing.shared || sharing.shareMode === "project_info") {
        const current = await readSessionRecords(join(agentSessionsDir, `websocket_${conversationId}.jsonl`));
        if (current && (current.projectId !== stored.localProjectId || current.conversationId !== conversationId)) {
          return { shared: false, synced: false };
        }
      }
      return sharing;
    },

    setTaskSharing(projectId, conversationId, shared, shareMode) {
      const account = requireAccount();
      return applyTaskSharing(projectId, account.accountId, conversationId, shared, shareMode);
    },

    async listProjectTasks(projectId) {
      const account = requireAccount();
      const stored = await readLinks(projectId, account.accountId);
      const tasks = await projectTaskSessions(stored);
      // Archived tasks are still returned, only flagged `archived`: the dialog does not list them, while sync
      // statistics still count every task in the project.
      const sidebar = await readSidebarTaskView();
      return {
        defaultTaskMode: stored.defaultTaskMode ?? "full_task",
        tasks: [...tasks]
          .sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
          .map((task) => ({
            conversationId: task.conversationId,
            // The sidebar shows the renamed title; the session file still holds the original first sentence.
            title: sidebar.titles.get(task.conversationId) ?? task.title,
            lastQuestion: task.lastQuestion,
            updatedAt: task.updatedAt,
            turnCount: task.turnCount,
            // Only tasks you turned sharing on for (including those on by default at creation) or that were uploaded
            // before this version count; unrecorded ones do not.
            included: isTaskShared(stored, task.conversationId),
            shareMode: taskShareMode(stored, task.conversationId) ?? undefined,
            synced: Boolean(stored.synced[sessionKey(task)]),
            archived: sidebar.archived.has(task.conversationId)
          }))
      };
    },

    saveProjectTasks(projectId, included, shareMode) {
      const account = requireAccount();
      return writeProjectSessions(projectId, () => exclusive(async () => {
        const stored = await readLinks(projectId, account.accountId);
        const tasks = await projectTaskSessions(stored);
        const sidebar = await readSidebarTaskView();
        const keep = new Set(included);
        const choices = new Map<string, TaskShareMode | null>();
        for (const { conversationId: id } of tasks) {
          // Archived tasks are not displayed. Do not apply a new default or revoke them on save.
          if (sidebar.archived.has(id)) continue;
          const before = taskShareMode(stored, id);
          const mode = keep.has(id) ? shareMode ?? before ?? stored.defaultTaskMode ?? "full_task" : null;
          if (before !== mode) choices.set(id, mode);
        }
        const removed = await saveTaskChoices(stored, choices);
        if (shareMode) stored.defaultTaskMode = shareMode;
        await writeLinks(stored);
        const pending = sessionsToUpload(stored, tasks);
        if (!pending.length) {
          syncProgress.delete(projectId);
          return { uploaded: 0, removed, failed: 0 };
        }
        syncProgress.set(projectId, { running: true, total: pending.length, completed: 0, failed: 0 });
        enqueueUpload(projectId, () => runUpload(projectId, account.accountId));
        return { uploaded: 0, removed, failed: 0, started: pending.length };
      }));
    },

    async deleteProject(projectId) {
      const account = requireAccount();
      const startedAt = now().getTime();
      // Read what has to be carried away before deleting in the cloud: the cache is cleared together with the project
      // and links are rewritten when unbinding.
      const stored = await readLinks(projectId, account.accountId);
      const sharedInstructions = (await options.collabInstructions?.read(projectId).catch(() => null))?.text ?? "";
      await cloud(`/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
      const cloudDoneAt = now().getTime();
      syncProgress.delete(projectId);
      await releaseBinding(projectId, account.accountId, "delete");
      // The background and rules belong to this folder and are written back into the creator's local project once
      // sharing stops; the cache is cleared afterwards.
      const instructions = await handOverInstructions(stored.workingDirectory, sharedInstructions);
      await forgetInstructions(projectId);
      const finishedAt = now().getTime();
      if (finishedAt - startedAt > SLOW_DELETE_MS) {
        console.warn(`Deleting project ${projectId} took ${finishedAt - startedAt}ms (cloud ${cloudDoneAt - startedAt}ms, links ${finishedAt - cloudDoneAt}ms)`);
      }
      return { ok: true as const, instructions };
    },

    async leaveProject(projectId) {
      const account = requireAccount();
      await cloud(`/projects/${encodeURIComponent(projectId)}/leave`, { method: "POST", body: {} });
      syncProgress.delete(projectId);
      await releaseBinding(projectId, account.accountId, "leave");
      await forgetInstructions(projectId);
      // Collaboration tasks keep no copy of the body on this computer and reading always goes to the cloud; cache
      // directories left by older versions are cleared here too.
      await rm(join(projectsDir, safeSegment(projectId), "sessions"), { recursive: true, force: true });
      return { ok: true };
    },

    async listMembers(projectId) {
      const account = requireAccount();
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/members`);
      const stored = await readLinks(projectId, account.accountId);
      const view = {
        project: { ...toProject(data.project), localProjectId: stored.localProjectId },
        joinMode: toJoinMode(data.joinMode),
        canManage: data.canManage === true,
        members: list(data.members).map(toMember),
        requests: list(data.requests).map(toJoinRequest)
      };
      // Member display names are only available in this call (the project list carries a count): they are refreshed
      // into the cache so injection does not have to ask the cloud again.
      await rememberProjectInfo(projectId, {
        name: view.project.name,
        members: view.members.map((member) => member.name)
      });
      return view;
    },

    async joinRequests() {
      // The cloud only returns projects where the caller is owner or admin: members never see these requests, and the
      // computer does not filter them again.
      const data = await cloud(`/join-requests`);
      return list(data.requests).map(toManagedJoinRequest);
    },

    async demoHeartbeat(projectId, step) {
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/demo/heartbeat`, {
        method: "POST",
        body: { step }
      });
      return { demo: toDemo(data.demo) };
    },

    async demoEnd(projectId, reason) {
      await cloud(`/projects/${encodeURIComponent(projectId)}/demo/end`, { method: "POST", body: { reason } });
      return { ok: true as const };
    },

    async createInvite(projectId) {
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/invite`, { method: "POST", body: {} });
      const code = text(data.code);
      if (!INVITE_CODE_PATTERN.test(code)) {
        throw new CollabError("internal", "邀请链接生成失败，请稍后重试");
      }
      const link = `${linkBase}/api/i/${code}`;
      const name = text(data.projectName);
      return { code, link, shareText: name ? `【Memmy】邀请你加入协作项目「${name}」 ${link}` : `【Memmy】邀请你加入协作项目 ${link}` };
    },

    async setJoinMode(projectId, joinMode) {
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}`, { method: "PATCH", body: { joinMode } });
      return { joinMode: toJoinMode(data.joinMode) };
    },

    async renameProject(projectId, name) {
      const trimmed = name.trim();
      if (!trimmed) throw new CollabError("invalid_argument", "请填写项目名称");
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}`, { method: "PATCH", body: { name: trimmed } });
      const account = requireAccount();
      // The binding stays as it is; only the name the board and the sidebar read comes back.
      const stored = await readLinks(projectId, account.accountId);
      const project = { ...toProject(record(data.project)), localProjectId: stored.localProjectId };
      // The project name ends up in injected text: syncing the cache after a rename means agents see the new name.
      await rememberProjectInfo(projectId, { name: project.name });
      return { project };
    },

    async updateInstructions(projectId, text, directory) {
      const instructions = text.trim();
      if ([...instructions].length > MAX_COLLAB_INSTRUCTIONS_CHARS) {
        throw new CollabError("invalid_argument", `背景与规范不超过 ${MAX_COLLAB_INSTRUCTIONS_CHARS} 字`);
      }
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}`, { method: "PATCH", body: { instructions } });
      const account = requireAccount();
      const stored = await readLinks(projectId, account.accountId);
      const project = { ...toProject(record(data.project)), localProjectId: stored.localProjectId };
      await rememberInstructions({ project, scopes: instructionScopes(stored) });
      return { project };
    },

    async knowledge(projectId) {
      return toKnowledge(await cloud(`/projects/${encodeURIComponent(projectId)}/knowledge`));
    },

    async addKnowledge(projectId, baseId) {
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/knowledge`, {
        method: "POST",
        body: { baseId }
      });
      return toKnowledge(data);
    },

    async removeKnowledge(projectId, baseId) {
      const data = await cloud(
        `/projects/${encodeURIComponent(projectId)}/knowledge/${encodeURIComponent(baseId)}`,
        { method: "DELETE" }
      );
      return toKnowledge(data);
    },

    async approveRequest(projectId, userId) {
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(userId)}/approve`, { method: "POST", body: {} });
      return { member: toMember(data.member) };
    },

    async rejectRequest(projectId, userId) {
      await cloud(`/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(userId)}`, { method: "DELETE" });
      return { ok: true };
    },

    async setMemberRole(projectId, userId, role) {
      const data = await cloud(`/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`, { method: "PATCH", body: { role } });
      return { member: toMember(data.member) };
    },

    async removeMember(projectId, userId) {
      await cloud(`/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
      return { ok: true };
    },

    async previewInvite(reference) {
      const code = requireInviteCode(reference);
      const data = await cloud(`/invites/${encodeURIComponent(code)}`);
      return { invite: toInvitePreview(data.invite) };
    },

    async joinProject(reference, directory, nickname) {
      const account = requireAccount();
      const code = requireInviteCode(reference);
      const wanted = nickname?.trim() ?? "";
      const data = await cloud(`/invites/${encodeURIComponent(code)}/join`, {
        method: "POST",
        // An empty nickname is not sent: the cloud treats a missing field as "unchanged" instead of blanking the name.
        body: wanted ? { nickname: wanted } : {}
      });
      const status = data.status === "joined" || data.status === "pending" || data.status === "member" ? data.status : null;
      const project = data.project === undefined || data.project === null ? null : toProject(data.project);
      const projectId = project?.id || text(data.projectId);
      if (!status || !projectId) {
        throw new CollabError("internal", "加入项目的结果无法识别，请稍后重试");
      }
      const chosen = directory?.trim() ? await ensureDirectory(directory.trim()) : null;
      const stored = await exclusive(async () => {
        const latest = await readLinks(projectId, account.accountId);
        // A project this computer already runs keeps its folder; otherwise the latest choice wins, so a person who
        // applied with a folder and again without one gets a managed folder.
        if (!latest.localProjectId && (chosen || latest.directoryChosen)) {
          latest.workingDirectory = chosen;
          latest.directoryChosen = chosen !== null;
          await writeLinks(latest);
        }
        return latest;
      });
      return { status, projectId, project: project ? { ...project, localProjectId: stored.localProjectId } : null };
    },

    syncProjectTasks(projectId) {
      return serializedSync(async () => {
        const account = options.getAccount();
        const total: CollabSyncResult = { uploaded: 0, removed: 0, failed: 0 };
        if (!account) return total;
        const projects = await readAllLinks(account.accountId);
        // One board only waits for its own project: syncing the others first is what made opening a board slow.
        // A board only opens on a project the person is in, so only the full sync checks membership.
        const scoped = projectId
          ? projects.filter((stored) => stored.projectId === projectId)
          : await stillJoined(projects, account.accountId);
        for (const { projectId: id } of scoped) {
          await writeProjectSessions(id, async () => {
            const stored = await readLinks(id, account.accountId);
            const tasks = await projectTaskSessions(stored);
            if (!tasks.length) return;
            const { result, synced } = await uploadPending(stored, tasks);
            await recordUploaded(id, account.accountId, synced);
            total.uploaded += result.uploaded;
            total.failed += result.failed;
          });
        }
        return total;
      });
    },

    syncLinkedSessions() {
      return serializedSync(async () => {
        const account = options.getAccount();
        const total: CollabSyncResult = { uploaded: 0, removed: 0, failed: 0 };
        if (!account) return total;
        // Without the authorization the whole round is skipped: no record of another local agent is read and no task
        // already in a project is touched.
        const access = await (options.agentAccess?.() ?? PERMISSIVE_AGENT_ACCESS);
        if (!access.granted) return total;
        const projects = await stillJoined(await readAllLinks(account.accountId), account.accountId);
        if (!projects.length) return total;
        // Discover before applying the board's per-member quota, so activity in unrelated groups cannot hide a move.
        const local = await listForSync(projects).catch(() => []);
        for (const { projectId } of projects) {
          await writeProjectSessions(projectId, async () => {
            const bound = await syncBoundRecords(projectId, account.accountId, access.disabledAgents);
            const stored = await readLinks(projectId, account.accountId);
            const { result, synced } = await uploadPending(stored, [...local, ...await projectTaskSessions(stored)]);
            await recordUploaded(projectId, account.accountId, synced);
            total.uploaded += result.uploaded + bound.uploaded;
            total.failed += result.failed + bound.failed;
          });
        }
        return total;
      });
    },

    removeSession(projectId, sessionId) {
      const account = options.getAccount();
      return writeProjectSessions(projectId, async () => {
        await deleteCloudSession(projectId, sessionId);
        if (account) await forgetRemovedSessions(projectId, account.accountId, new Set([sessionId]));
        return { ok: true };
      });
    },

    removeSessions(projectId, sessionIds) {
      const account = requireAccount();
      return writeProjectSessions(projectId, async () => {
        const ids = [...new Set(sessionIds)];
        const result: CollabSessionDeletion = { removed: [], failed: [] };
        let next = 0;
        const workers = Array.from({ length: Math.min(SESSION_DELETE_CONCURRENCY, ids.length) }, async () => {
          while (next < ids.length) {
            const id = ids[next++]!;
            try {
              await deleteCloudSession(projectId, id);
              result.removed.push(id);
            } catch (error) {
              result.failed.push({ id, message: error instanceof Error ? error.message : String(error) });
            }
          }
        });
        await Promise.all(workers);
        await forgetRemovedSessions(projectId, account.accountId, new Set(result.removed));
        return result;
      });
    },

    async searchSessions(input) {
      const { words, mineOnly, member } = ownNameAsFilter(input, options.getAccount()?.memberName);
      const query = new URLSearchParams();
      query.set("q", searchKeywords(words.join(" ")).join(" "));
      if (member) query.set("member", member);
      if (input.project) {
        const want = input.project.trim();
        // --project accepts an id as well (or its first characters): the cloud filters by project name, so it is
        // translated to a name here.
        const lookup = /^[0-9a-f-]{4,36}$/iu.test(want) ? await this.listProjects() : null;
        const resolved = lookup?.projects.find((project) => project.id === want)
          ?? lookup?.projects.find((project) => project.id.startsWith(want));
        query.set("project", resolved?.name ?? want);
      }
      // The window travels with the request: the cloud filters before paging, so body hits cannot push recent tasks
      // out. An old cloud ignores the
      // parameter, the local filter below still applies, and both sides can ship independently.
      if (input.since) query.set("since", input.since);
      query.set("limit", String(CLOUD_SEARCH_LIMIT));
      const cutoff = input.sinceMs === undefined ? null : now().getTime() - input.sinceMs;
      const search = async (projectId?: string) => {
        const params = new URLSearchParams(query);
        if (projectId) params.set("projectId", projectId);
        const data = await cloud(`/sessions/search?${params.toString()}`);
        return list(data.sessions)
          .map((raw) => withSearchHits(withLink(raw), raw))
          .filter(session => !projectId || session.projectId === projectId)
          .filter(session => !mineOnly || session.mine)
          .filter(session => cutoff === null || (session.lastActiveAt !== null && Date.parse(session.lastActiveAt) >= cutoff));
      };
      const limit = input.limit ?? DEFAULT_SEARCH_RESULTS;
      const linked = input.session && !input.project
        ? await sessionProjectScope(input.session.sourceId, input.session.conversationId, "tasks")
        : null;
      if (linked === null) return { sessions: mergeShared(await search()).slice(0, limit) };
      if (!linked.length) return { sessions: [] };

      // Apply the cloud page limit separately so a busy space cannot hide another one's hits.
      const results = await Promise.allSettled(linked.map(project => search(project.id)));
      const lists = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      if (!lists.length && results[0]?.status === "rejected") throw results[0].reason;
      return {
        projects: linked.map(({ id, name }, i) => ({ id, name, failed: results[i]?.status === "rejected" })),
        sessions: mergeShared(interleave(lists)).slice(0, limit)
      };
    },

    async readSession(reference, view) {
      const id = parseSessionReference(reference);
      if (!id) {
        throw new CollabError("invalid_argument", "无法识别的任务链接。请从 Memmy 中重新复制链接。");
      }
      // The cloud returns one `session` that also carries this session's `turns`.
      const data = record((await cloud(`/sessions/${encodeURIComponent(id)}`)).session);
      const session = withLink(data);
      const turns = list(data.turns).map(toTurn);
      // Collaboration tasks live only in the cloud; the read result is handed straight to the caller and no file is
      // written on this computer.
      return { session, text: renderSessionView(session, turns, now(), view ?? {}) };
    },

    async addCurrentSession(input) {
      // Memmy's own tasks have no external agent session record, so joining a project means sharing it: the same
      // switch path is used.
      if (input.sourceId?.trim() === MEMMY_SOURCE_ID && input.conversationId?.trim()) {
        return this.shareCurrentTask({
          conversationId: input.conversationId.trim(),
          shared: true,
          ...(input.project?.trim() ? { project: input.project.trim() } : {})
        });
      }
      const { projects } = await this.listProjects();
      if (!projects.length) return { text: formatNoProjects() };
      const hint = input.hint?.trim() ?? "";
      const project = input.project?.trim() ?? "";
      // A task submitted by an agent the user added: the agent assembles its content, so the local record is not
      // consulted.
      // Adding the agent was itself that authorization, so it is not subject to the gate below.
      if (input.submission) return addSubmittedTask(projects, project, input.submission);
      // The paths below all read this agent's records, so a missing permission only returns a sentence and reads no
      // file.
      if (options.agentAccess && !(await options.agentAccess()).granted) {
        return { text: agentAccessRequiredText() };
      }
      const sourceId = input.sourceId?.trim() ?? "";
      const conversationId = input.conversationId?.trim() ?? "";
      // The running conversation, when the agent names it. That whole task is added; a different one is not.
      const named = sourceId && conversationId ? await sessionByIdentity(sourceId, conversationId) : undefined;
      if (sourceId && conversationId && !named) return { text: formatCurrentSessionMissing() };
      const cwd = input.cwd?.trim() ?? "";
      let session = named;
      if (!session) {
        if (!cwd) return { text: formatNoDirectory() };
        const listed = await readLocal((reader) => reader.available({ cwd, limit: ADD_CANDIDATE_LIMIT, fresh: true }));
        const candidates = pickAddCandidates(listed.sessions.map(toLocalSession), cwd);
        const chosen = await chooseAddSession(candidates, squash(hint) ? hint : "");
        if (chosen.kind !== "one") {
          return { text: formatSessionProblem(chosen, { hint, ...(project ? { project } : {}) }) };
        }
        session = chosen.session;
      }
      if (!project) return { text: formatNeedProject(projects, session, hint) };
      const matched = matchProjectName(projects, project);
      if (matched.kind !== "exact") return { text: formatProjectProblem(matched, project, hint) };

      const account = requireAccount();
      const stored = await readLinks(matched.project.id, account.accountId);
      const identity = { sourceId: session.sourceId, conversationId: session.conversationId };
      const linkedSession = { accountId: account.accountId, projectId: matched.project.id, ...identity };
      const inProject = sessionInProject(stored, {
        ...identity,
        groupId: session.group?.id ?? null
      });
      if (inProject) {
        const groupId = session.group?.id ?? "";
        const viaGroup = stored.groups.some((group) =>
          group.sourceId === session.sourceId && group.groupId === groupId && !group.excluded.includes(session.conversationId));
        const explicitlyLinked = stored.sessions.some(link => sessionKey(link) === sessionKey(identity));
        return {
          text: formatAlready(session, matched.project.name, viaGroup),
          ...(explicitlyLinked ? { linkedSession } : {})
        };
      }
      const saved = await this.saveLinks(matched.project.id, {
        groups: stored.groups,
        sessions: [...stored.sessions, identity]
      }, { knownSessions: [session] });
      return {
        text: formatAdded(session, matched.project.name, (saved.started ?? 0) > 0 || saved.uploaded > 0),
        linkedSession
      };
    },

    async shareCurrentTask(input) {
      const account = requireAccount();
      const records = await readSessionRecords(join(agentSessionsDir, `websocket_${input.conversationId}.jsonl`));
      if (!records) {
        return { text: "找不到当前这条任务，还没有共享。Memmy 还没有读到正在进行的这个对话，确认 Memmy 已打开；若刚开始，先再聊一轮后重试。" };
      }
      if (!records.projectId) {
        return { text: "当前任务不属于任何项目，没有共享。先在 Memmy 的侧栏选择一个项目，在那里新建任务。" };
      }
      const bound = (await readAllLinks(account.accountId))
        .filter((stored) => stored.localProjectId === records.projectId);
      if (!bound.length) {
        return { text: `当前任务所在的项目还没有开启协作共享，没有共享。在 Memmy 中打开该项目并开启「与成员共享」后重试。` };
      }
      const named = input.project?.trim() ?? "";
      const { projects } = await this.listProjects();
      const nameOf = (projectId: string) => projects.find((project) => project.id === projectId)?.name ?? projectId;
      const label = (projectId: string) => `${nameOf(projectId)} #${projectId.slice(0, 8)}`;
      // --project accepts an id first (with a short prefix), then a name: projects with the same name can only be
      // told apart by id.
      const namedMatches = !named ? bound : (() => {
        const byId = bound.filter((stored) => stored.projectId === named);
        if (byId.length) return byId;
        const byName = bound.filter((stored) => nameOf(stored.projectId) === named);
        if (byName.length) return byName;
        return bound.filter((stored) => stored.projectId.startsWith(named));
      })();
      if (named && !namedMatches.length) {
        const names = bound.map((stored) => label(stored.projectId)).join("、");
        return { text: `没有名为「${named}」的协作项目，当前任务属于：${names}。向用户确认后重试。` };
      }
      if (namedMatches.length > 1) {
        const names = namedMatches.map((stored) => label(stored.projectId)).join("、");
        return { text: `当前任务关联了多个协作项目：${names}。请用户选择后加上 --project <id 或完整名称> 重试（# 后是项目 id 的前 8 位）。` };
      }
      const stored = namedMatches[0]!;
      const name = projects.find((project) => project.id === stored.projectId)?.name ?? "";
      const members = projects.find((project) => project.id === stored.projectId)?.memberCount ?? 0;
      const before = await readLinks(stored.projectId, account.accountId);
      const current = taskShareMode(before, input.conversationId);
      if (input.shared && current === "project_info") {
        return { text: `当前任务「${records.title}」已向项目「${name}」共享项目信息，成员可在项目概览中追溯来源。` };
      }
      if ((current !== null) === input.shared) {
        return {
          text: input.shared
            ? `当前任务「${records.title}」已经在协作项目「${name}」中共享。`
            : `当前任务「${records.title}」没有在协作项目「${name}」中共享。`
        };
      }
      const result = await applyTaskSharing(stored.projectId, account.accountId, input.conversationId, input.shared);
      if (result.shareMode === "project_info") {
        return { text: `已向项目「${name}」共享当前任务「${records.title}」的项目信息，成员可在项目概览中追溯来源。` };
      }
      return {
        text: input.shared
          ? `已把当前任务「${records.title}」共享给协作项目「${name}」，${members} 位成员可以查看与引用；之后的对话也会继续更新。`
          : `已停止共享当前任务「${records.title}」：本机任务保留，项目中已同步的信息和来源仍可查看。`
      };
    }
  };
}

/**
 * Filters by keyword, then takes one page. Keywords are matched against what a person would search by: the
 * title, the last question, and the member's name; any keyword matching is enough.
 */
export function pageOf(
  sessions: readonly CollabProjectSession[],
  options: { query?: string; member?: "me" | "others"; offset?: number; limit?: number } = {}
): { sessions: CollabProjectSession[]; total: number } {
  const byMember = options.member
    ? sessions.filter((session) => (options.member === "me" ? session.mine : !session.mine))
    : [...sessions];
  const keywords = (options.query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
  const matched = keywords.length
    ? byMember.filter((session) => {
      const haystack = `${session.title}\n${session.lastQuestion}\n${session.memberName}`.toLowerCase();
      return keywords.some((keyword) => haystack.includes(keyword));
    })
    : byMember;
  const offset = Math.max(0, options.offset ?? 0);
  const limit = options.limit === undefined ? matched.length : Math.max(0, options.limit);
  return { sessions: matched.slice(offset, offset + limit), total: matched.length };
}

/**
 * Turns an agent's words into the keywords the cloud matches. The cloud lists a session when any keyword is a
 * substring of its title, last question, member or project name, ranks by how many keywords hit, and keeps the
 * first 10 distinct keywords. The skill asks agents for short words separated by spaces, so spaces are the split.
 */
export function searchKeywords(query: string): string[] {
  return query.trim().split(/\s+/u).filter(Boolean);
}

/**
 * The person's own sessions show their nickname here, but the cloud matches the name it stores for them, which
 * may differ. Their nickname, given as the member or as one of the words, therefore means "my sessions" and is
 * applied on this side: it leaves the cloud query, and only the person's own sessions are kept.
 */
export function ownNameAsFilter(
  input: Pick<SessionSearchInput, "query" | "member">,
  nickname: string | undefined
): { words: string[]; mineOnly: boolean; member: string | undefined } {
  const words = (input.query ?? "").trim().split(/\s+/u).filter(Boolean);
  const own = nickname?.trim().toLowerCase() ?? "";
  if (!own) return { words, member: input.member, mineOnly: false };
  const memberIsMe = input.member?.trim().toLowerCase() === own;
  const topicWords = words.filter((word) => word.toLowerCase() !== own);
  // Another member named alongside the person's nickname keeps the search on that member.
  const nameInWords = topicWords.length < words.length && !input.member;
  return { words: topicWords, member: memberIsMe ? undefined : input.member, mineOnly: memberIsMe || nameInWords };
}

/** `30d`, `24h` or `2w` as milliseconds; null when the text is none of these. */
export function sinceWindowMs(value: string): number | null {
  const match = /^(\d{1,4})([hdw])$/u.exec(value.trim());
  return match ? Number(match[1]) * (SINCE_UNITS_MS[match[2] ?? ""] ?? 0) : null;
}

/**
 * A session shared to several projects comes back once per project with a different ID; the copies have the same
 * member, title and last activity. One hit names all its projects, so copies do not crowd out other results. The
 * turn hits are merged the same way: a copy that matched another turn adds it instead of repeating the session.
 */
function mergeShared(sessions: readonly SessionSearchHit[]): SessionSearchHit[] {
  const merged = new Map<string, SessionSearchHit>();
  for (const session of sessions) {
    const key = [session.memberName, session.mine, session.title, session.lastActiveAt ?? ""].join("\u0000");
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...session, projectNames: session.projectName ? [session.projectName] : [], hits: [...session.hits] });
      continue;
    }
    if (session.projectName && !existing.projectNames.includes(session.projectName)) {
      existing.projectNames.push(session.projectName);
    }
    existing.hits = mergeTurnHits(existing.hits, session.hits);
  }
  return [...merged.values()];
}

/** The same turn can be quoted twice through two project copies; keep the first quote of each turn, in turn order. */
function mergeTurnHits(left: readonly SessionTurnHit[], right: readonly SessionTurnHit[]): SessionTurnHit[] {
  const byTurn = new Map<number, SessionTurnHit>();
  for (const hit of [...left, ...right]) {
    if (!byTurn.has(hit.turnNo)) byTurn.set(hit.turnNo, hit);
  }
  return [...byTurn.values()].sort((first, second) => first.turnNo - second.turnNo).slice(0, MAX_SEARCH_HITS);
}

/**
 * What `sessions read` prints: where the session comes from, then the turns the view asks for in full. The
 * overview lists earlier turns one line each, so an agent expands only the part it needs. Nothing is written to
 * this computer, so a reader asks again with another view instead of opening a file.
 */
export function renderSessionView(
  session: CollabProjectSession,
  turns: readonly CollabSessionTurn[],
  readAt: Date,
  view: SessionView
): string {
  const speaker = sessionSpeaker(session);
  const numbered = numberTurns(session, turns);
  const total = session.turnCount || turns.length;
  const activity = session.lastActiveAt ? `最近交互 ${formatTime(new Date(session.lastActiveAt))}，` : "";
  const lines = [
    `已读取${speaker}的任务「${session.title}」（${session.projectName}，${activity}读取于 ${formatTime(readAt)}）。`,
    `共 ${total} 轮${turns.length < total ? `，云端保留最近 ${turns.length} 轮` : ""}。`
  ];
  if (session.trimmed) {
    // When a single task exceeds the capacity or round limit the cloud keeps only recent records; the source agent's
    // original record is unaffected.
    lines.push("该任务仅保留近期记录；更早的轮次已按单任务上限清理，来源 Agent 的原始记录不受影响。");
  }
  if (!numbered.length) {
    lines.push("这个任务还没有可显示的轮次。");
    return lines.join("\n");
  }
  const { shown, note, outline } = selectTurns(numbered, view);
  lines.push(note);
  if (outline) {
    const rest = numbered.filter((entry) => !shown.has(entry.number));
    const listed = rest.slice(-OUTLINE_LIMIT);
    lines.push("");
    if (rest.length > listed.length) lines.push(`（更早的 ${rest.length - listed.length} 轮未列出）`);
    for (const entry of listed) lines.push(`- 第 ${entry.number} 轮：${oneLine(entry.turn.question, OUTLINE_QUESTION_CHARS) || "（无提问）"}`);
  }
  let previous: number | null = null;
  for (const entry of numbered) {
    if (!shown.has(entry.number)) continue;
    if (previous !== null && entry.number > previous + 1) lines.push("", `……（略去第 ${previous + 1}–${entry.number - 1} 轮）`);
    lines.push("", ...turnLines(entry, speaker));
    previous = entry.number;
  }
  return lines.join("\n");
}

interface NumberedTurn {
  number: number;
  turn: CollabSessionTurn;
}

/** The turns a view prints in full, the line that says which they are, and whether the others are listed. */
function selectTurns(numbered: readonly NumberedTurn[], view: SessionView): { shown: Set<number>; note: string; outline: boolean } {
  const first = numbered[0]!.number;
  const last = numbered[numbered.length - 1]!.number;
  const range = (from: number, to: number) => numbered.map((entry) => entry.number).filter((number) => number >= from && number <= to);
  const latest = (count: number) => range(last - count + 1, last);
  const absent = (asked: string) => ({
    shown: new Set<number>(),
    outline: true,
    note: `第 ${asked} 轮不在记录中，记录中为第 ${first}–${last} 轮。以下只列各轮提问。`
  });

  if (view.all) {
    return { shown: new Set(range(first, last)), outline: false, note: "以下为全部轮次。" };
  }
  if (view.find !== undefined) {
    // Punctuation and spacing differ between a screenshot and the record, so only the words are compared.
    const needle = squash(view.find);
    const hits = needle
      ? numbered.filter((entry) => squash(`${entry.turn.question}\n${entry.turn.reply}`).includes(needle)).map((entry) => entry.number)
      : [];
    const quoted = oneLine(view.find, 30);
    if (!hits.length) {
      return {
        shown: new Set<number>(),
        outline: true,
        note: `这个任务中没有找到「${quoted}」：它可能不是要找的任务，或这部分内容还没有同步。以下只列各轮提问。`
      };
    }
    const at = hits[0]!;
    const named = hits.length > MAX_FIND_TURNS ? `${hits.slice(0, MAX_FIND_TURNS).join("、")} 等 ${hits.length} 轮` : `${hits.join("、")} 轮`;
    return {
      shown: new Set([...range(at - NEIGHBOUR_TURNS, at + NEIGHBOUR_TURNS), ...hits.slice(0, MAX_FIND_TURNS), ...latest(EXCERPT_LATEST_TURNS)]),
      outline: false,
      note: `「${quoted}」出现在第 ${named}。以下为第 ${at} 轮前后、其余命中的轮次与最近 ${EXCERPT_LATEST_TURNS} 轮。`
    };
  }
  if (view.around !== undefined) {
    const around = range(view.around - NEIGHBOUR_TURNS, view.around + NEIGHBOUR_TURNS);
    if (!around.includes(view.around)) return absent(String(view.around));
    return {
      shown: new Set([...around, ...latest(EXCERPT_LATEST_TURNS)]),
      outline: false,
      note: `以下为第 ${around[0]}–${around[around.length - 1]} 轮与最近 ${EXCERPT_LATEST_TURNS} 轮。`
    };
  }
  if (view.turns) {
    const asked = range(view.turns.from, view.turns.to);
    if (!asked.length) return absent(`${view.turns.from}–${view.turns.to}`);
    return { shown: new Set(asked), outline: false, note: `以下为第 ${asked[0]}–${asked[asked.length - 1]} 轮。` };
  }
  const recent = latest(OVERVIEW_TURNS);
  if (recent.length === numbered.length) {
    return { shown: new Set(recent), outline: false, note: "以下为全部轮次。" };
  }
  return {
    shown: new Set(recent),
    outline: true,
    note: `以下为最近 ${recent.length} 轮全文；更早的轮次只列提问，展开用 --turns <起>-<止>。`
  };
}

/** The file is shared reading: name the member, since "you" means nothing to a later reader. */
function sessionSpeaker(session: CollabProjectSession): string {
  return session.memberName || (session.mine ? "你" : "");
}

/** Numbers turns as the session counts them; the cloud keeps only the latest ones of a long session. */
function numberTurns(session: CollabProjectSession, turns: readonly CollabSessionTurn[]): NumberedTurn[] {
  const offset = Math.max(0, (session.turnCount || turns.length) - turns.length);
  return turns.map((turn, index) => ({ number: offset + index + 1, turn }));
}

function turnLines({ number, turn }: NumberedTurn, speaker: string): string[] {
  const lines = [`### 第 ${number} 轮`];
  if (turn.question) lines.push(`${speaker}：${turn.question}`);
  if (turn.reply) lines.push(`回复：${turn.reply}`);
  if (turn.steps.length) lines.push(`执行步骤：${summarizeSteps(turn.steps)}`);
  return lines;
}

function squash(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

function oneLine(value: string, maxChars: number): string {
  return clip(value.replace(/\s+/gu, " ").trim(), maxChars);
}

/**
 * Listed sessions with their current group, plus uploaded ones that dropped out of the list with the group they had.
 * 
 */
function linkCandidates(stored: StoredLinks, local: readonly LocalAgentSession[]): LinkCandidate[] {
  const candidates = new Map<string, LinkCandidate>();
  // Resolve changes in listing order, independent of the order concurrent uploads finished in.
  for (const session of local) {
    candidates.set(sessionKey(session), { sourceId: session.sourceId, conversationId: session.conversationId, groupId: session.group?.id ?? null });
  }
  for (const [key, synced] of Object.entries(stored.synced)) {
    if (!candidates.has(key)) candidates.set(key, { ...parseSessionKey(key), groupId: synced.groupId });
  }
  return [...candidates.values()];
}

interface MemmySessionRecords {
  conversationId: string;
  projectId: string;
  title: string;
  lastQuestion: string;
  workspacePath: string | null;
  updatedAt: string;
  turns: CollabSessionTurn[];
}

function toMemmyTaskSession(records: MemmySessionRecords): LocalAgentSession {
  return {
    sourceId: MEMMY_SOURCE_ID,
    agentName: "Memmy",
    conversationId: records.conversationId,
    title: records.title,
    lastQuestion: records.lastQuestion,
    workspacePath: records.workspacePath,
    group: null,
    updatedAt: records.updatedAt,
    turnCount: records.turns.length
  };
}

/**
 * The memmy-agent data directory, using the same environment variables as its `getDataDir()`: an explicitly
 * given data directory, the directory of the config file, and finally Memmy's home directory (`~/.memmy`).
 * The sidebar state and its own session files live under this directory.
 */
function resolveAgentDataDir(memmyHome: string): string {
  const explicit = process.env.MEMMY_AGENT_DATA_DIR?.trim();
  if (explicit) return explicit;
  const configPath = process.env.MEMMY_CONFIG?.trim();
  if (configPath) return dirname(configPath);
  return memmyHome;
}

export function isAssistResult(content: string): boolean {
  return /^\s*<memmy_assist_result\b/u.test(content);
}

/**
 * The "question" of the assist result round inside the shared task.
 *
 * The result content comes from the executor's computer and only the two sides of the assist should see it, so
 * the whole block is not delivered to all members; the question of this round is no secret though — who was asked
 * and what to look up is already on the request card and in the assist record. So it is written as an ordinary
 * sentence (the executor name plus what to check), not a note explaining visibility: the board uses it as a
 * preview and a note reads like a placeholder.
 */
export function assistResultPreview(content: string): string {
  const opening = /^\s*<memmy_assist_result\b([^>]*)>/u.exec(content)?.[1] ?? "";
  const attr = (name: string) => new RegExp(`\\b${name}="([^"]*)"`, "u").exec(opening)?.[1]?.trim() ?? "";
  const executor = attr("from");
  const title = attr("title");
  if (executor && title) return `请${executor}协助：${title}`;
  if (executor) return `请${executor}协助`;
  return title ? `请成员协助：${title}` : "请成员协助";
}

/**
 * The conversation id of a Memmy task file: use `key` when it carries one, otherwise derive it from the file
 * name (`websocket_xxx.jsonl` → `xxx`). The last segment must come from `basename`: on Windows the path is all
 * backslashes and splitting on `/` would treat the whole path as a file name. `platform` only lets tests verify
 * the Windows derivation on macOS; real calls use the local platform.
 */
export function conversationIdFor(key: string, path: string, platform: NodeJS.Platform = process.platform): string {
  const fromKey = key.replace(/^websocket:/u, "");
  if (fromKey) return fromKey;
  const paths = platform === "win32" ? win32 : posix;
  return paths.basename(path).replace(/^websocket_/u, "").replace(/\.jsonl$/u, "");
}

/** Whether this round is a question a person asked, or a completion notice an agent wrote back into the session. */
function isNotificationTurn(question: string): boolean {
  const head = question.trim().toLowerCase();
  return NOTIFICATION_TURN_PREFIXES.some((prefix) => head.startsWith(prefix));
}

/**
 * Reads one of Memmy's task session files: a metadata line first, then user, assistant and tool records that
 * group into turns the same way the board shows them.
 */
async function readSessionRecords(path: string): Promise<MemmySessionRecords | null> {
  const content = await readFile(path, "utf8").catch(() => null);
  if (!content) return null;

  let key = "";
  let projectId = "";
  let title = "";
  let workspacePath: string | null = null;
  let updatedAt = "";
  let firstQuestion = "";
  let lastQuestion = "";
  const turns: CollabSessionTurn[] = [];
  let current: CollabSessionTurn | null = null;

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let raw: Record<string, unknown>;
    try {
      raw = record(JSON.parse(trimmed));
    } catch {
      continue;
    }
    const timestamp = text(raw.timestamp);
    if (timestamp) updatedAt = timestamp;

    if (text(raw.recordType) === "metadata") {
      key = text(raw.key);
      const metadata = record(raw.metadata);
      projectId = text(metadata.webuiProjectId);
      title = text(metadata.title);
      workspacePath = nullableText(metadata.webuiWorkspaceCwd);
      const metaTime = text(raw.updatedAt);
      if (metaTime && !updatedAt) updatedAt = metaTime;
      continue;
    }

    const role = text(raw.role);
    if (role === "user") {
      if (current) turns.push(current);
      // The message that delivers the assist result back into the requester's task: the content comes from the
      // executor's computer and only the two sides of the assist see it, so it is not shared as a whole; the
      // question of this round becomes an ordinary "asked someone to help with something", so the board preview
      // reads like the task itself rather than a note.
      const rawContent = text(raw.content);
      const question = isAssistResult(rawContent) ? assistResultPreview(rawContent) : rawContent;
      if (!isAssistResult(text(raw.content))) {
        lastQuestion = question;
        if (!firstQuestion && !isNotificationTurn(question)) firstQuestion = question;
      }
      current = { question, reply: "", steps: [], startedAt: timestamp };
      continue;
    }
    if (role === "assistant") {
      if (!current) current = { question: "", reply: "", steps: [], startedAt: timestamp };
      current.reply = current.reply ? `${current.reply}\n\n${text(raw.content)}` : text(raw.content);
      continue;
    }
    if (role === "tool" && current) {
      const name = text(raw.name);
      if (name) current.steps.push(name);
    }
  }
  if (current) turns.push(current);
  if (!turns.length && !title) return null;

  const conversationId = conversationIdFor(key, path);
  return {
    conversationId,
    projectId,
    // Without a generated title the first question is used, matching the conversation list on the home page; the
    // latest question is only a summary and cannot replace the title.
    title: title || firstQuestion || lastQuestion,
    lastQuestion,
    workspacePath,
    updatedAt,
    turns
  };
}

function parseStoredLinks(content: string): StoredLinks | null {
  let raw: Record<string, unknown>;
  try {
    raw = record(JSON.parse(content));
  } catch {
    return null;
  }
  const projectId = text(raw.projectId);
  const accountId = text(raw.accountId);
  if (!projectId || !accountId) return null;
  const synced: StoredLinks["synced"] = {};
  const lastError = record(raw.lastUploadError);
  const lastUploadError = text(lastError.message)
    ? { message: text(lastError.message), at: text(lastError.at) }
    : undefined;
  for (const [key, value] of Object.entries(record(raw.synced))) {
    const entry = record(value);
    if (text(entry.cloudSessionId)) {
      const source = record(entry.source);
      const sourcePath = text(source.path);
      synced[key] = {
        cloudSessionId: text(entry.cloudSessionId),
        updatedAt: text(entry.updatedAt),
        groupId: nullableText(entry.groupId),
        ...(nullableText(entry.title) === null ? {} : { title: text(entry.title) }),
        ...(typeof entry.claudeTranscriptRevision === "number" ? { claudeTranscriptRevision: entry.claudeTranscriptRevision } : {}),
        // A task bound to a local record file must survive a read, otherwise the next sync stops following the file.
        ...(sourcePath && text(source.reader)
          ? {
            source: {
              path: sourcePath,
              reader: text(source.reader) as RecordBinding["reader"],
              ...(text(source.identity) ? { identity: text(source.identity) } : {}),
              mtimeMs: typeof source.mtimeMs === "number" ? source.mtimeMs : 0
            }
          }
          : {})
      };
    }
  }
  const taskModes: StoredLinks["taskModes"] = Object.create(null);
  for (const [conversationId, mode] of Object.entries(record(raw.taskModes))) {
    if (mode === "project_info" || mode === "full_task") taskModes[conversationId] = mode;
  }
  return {
    projectId,
    accountId,
    localProjectId: nullableText(raw.localProjectId),
    ...(raw.defaultTaskMode === "project_info" || raw.defaultTaskMode === "full_task" ? { defaultTaskMode: raw.defaultTaskMode } : {}),
    taskModes,
    sharedSessions: list(raw.sharedSessions).filter((id): id is string => typeof id === "string"),
    removedSessions: list(raw.removedSessions).filter((id): id is string => typeof id === "string"),
    workingDirectory: nullableText(raw.workingDirectory),
    directoryChosen: raw.directoryChosen === true,
    groups: list(raw.groups).map(record).map((group) => ({
      sourceId: text(group.sourceId),
      groupId: text(group.groupId),
      excluded: list(group.excluded).filter((id): id is string => typeof id === "string")
    })).filter((group) => group.sourceId && group.groupId),
    sessions: list(raw.sessions).map(record).map((session) => ({
      sourceId: text(session.sourceId),
      conversationId: text(session.conversationId)
    })).filter((session) => session.sourceId && session.conversationId),
    synced,
    ...(lastUploadError ? { lastUploadError } : {})
  };
}

/** True when the local session changed after the uploaded copy; an unknown time counts as changed. */
function isNewer(updatedAt: string, uploadedAt: string): boolean {
  const local = Date.parse(updatedAt);
  const uploaded = Date.parse(uploadedAt);
  return Number.isNaN(local) || Number.isNaN(uploaded) || local > uploaded;
}

/**
 * The directory an online project's tasks run in: the folder the person picked, or a managed empty folder so a
 * task always has a working directory. Either way it is created before the local project is registered.
 */
async function prepareWorkingDirectory(root: string, name: string, directory: string | undefined): Promise<string> {
  // The folder name is what a task page and the project picker show, so it carries the project name, numbered
  // (`<name> 2`) when another project already took it.
  return directory?.trim() ? ensureDirectory(directory.trim()) : createProjectDirectory(root, name);
}

function toApplication(raw: unknown): CollabApplication {
  const application = record(raw);
  return {
    projectId: text(application.projectId),
    projectName: text(application.projectName),
    createdAt: nullableText(application.createdAt)
  };
}

/**
 * Only "approved" and "not approved" count as results; before the cloud is upgraded this is empty and is not taken
 * as a result.
 */
function toDecision(raw: unknown): CollabApplicationDecision | null {
  const decision = record(raw);
  const status = text(decision.status);
  if (status !== "approved" && status !== "rejected") return null;
  return {
    projectId: text(decision.projectId),
    projectName: text(decision.projectName),
    status,
    decidedAt: nullableText(decision.decidedAt)
  };
}

/** An agent seen in the links file → when it last synced (null when linked but never synced). */
function linkUsage(stored: StoredLinks): Record<string, string | null> {
  const usage: Record<string, string | null> = {};
  for (const group of stored.groups) usage[group.sourceId] = laterIso(usage[group.sourceId] ?? null, null);
  for (const session of stored.sessions) usage[session.sourceId] = laterIso(usage[session.sourceId] ?? null, null);
  for (const [key, synced] of Object.entries(stored.synced)) {
    const { sourceId } = parseSessionKey(key);
    if (!sourceId) continue;
    usage[sourceId] = laterIso(usage[sourceId] ?? null, synced.updatedAt || null);
  }
  return usage;
}

function laterIso(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return left > right ? left : right;
}

function toProject(raw: unknown): CollabProject {
  const project = record(raw);
  return {
    id: text(project.id),
    name: text(project.name),
    role: toRole(project.role),
    memberCount: number(project.memberCount),
    sessionCount: number(project.sessionCount),
    createdAt: nullableText(project.createdAt),
    // The cloud has no notion of this computer's project; listProjects fills it in from the local store.
    localProjectId: null,
    // A cloud from before instructions existed omits the field; the board then shows the empty state.
    instructions: text(project.instructions).trim(),
    acceptAssist: project.acceptAssist === true,
    demo: toDemo(project.demo),
    assistReceivers: list(project.assistReceivers).map((raw) => {
      const member = record(raw);
      return { userId: text(member.userId), name: text(member.name), mine: member.mine === true };
    }).filter((member) => member.userId)
  };
}

/**
 * Demo state: only entries whose `active` is true count. An old cloud has no such field, or returns null once
 * the demo has ended, and the desktop then treats the project as ordinary.
 */
function toDemo(raw: unknown): CollabDemoView | null {
  const demo = record(raw);
  if (demo.active !== true) return null;
  const memberUserId = text(demo.memberUserId);
  if (!memberUserId) return null;
  return {
    active: true,
    memberUserId,
    memberName: text(demo.memberName),
    step: nullableText(demo.step)
  };
}

/** The cloud stores roles in upper case; everything on this side compares lower case. */
function toRole(raw: unknown): CollabRole {
  const role = text(raw).toLowerCase();
  return role === "owner" || role === "admin" ? role : "member";
}

/** Asking for approval is the default, so anything unrecognised reads as the safer mode. */
function toJoinMode(raw: unknown): CollabJoinMode {
  return text(raw).toLowerCase() === "direct" ? "direct" : "approval";
}

function toMember(raw: unknown): CollabMember {
  const member = record(raw);
  return {
    userId: text(member.userId),
    name: text(member.name),
    role: toRole(member.role),
    mine: member.mine === true,
    joinedAt: nullableText(member.joinedAt),
    acceptAssist: member.acceptAssist === true,
    demo: member.demo === true
  };
}

function toKnowledge(raw: unknown): CollabKnowledgeView {
  const view = record(raw);
  return {
    canManage: view.canManage === true,
    maxBases: typeof view.maxBases === "number" ? view.maxBases : 10,
    bases: list(view.bases).map((value) => {
      const base = record(value);
      return {
        id: text(base.id),
        name: text(base.name),
        mine: base.mine === true,
        addedByName: nullableText(base.addedByName)
      };
    })
  };
}

function toJoinRequest(raw: unknown): CollabJoinRequest {
  const request = record(raw);
  return {
    userId: text(request.userId),
    name: text(request.name),
    inviterName: text(request.inviterName),
    createdAt: nullableText(request.createdAt)
  };
}

function toManagedJoinRequest(raw: unknown): CollabManagedJoinRequest {
  const request = record(raw);
  return {
    ...toJoinRequest(request),
    projectId: text(request.projectId),
    projectName: text(request.projectName)
  };
}

function toInvitePreview(raw: unknown): CollabInvitePreview {
  const invite = record(raw);
  const status = invite.status === "member" || invite.status === "pending" ? invite.status : "none";
  return {
    code: text(invite.code),
    projectId: text(invite.projectId),
    projectName: text(invite.projectName),
    inviterName: text(invite.inviterName),
    memberCount: number(invite.memberCount),
    memberNames: list(invite.memberNames).filter((name): name is string => typeof name === "string"),
    joinMode: toJoinMode(invite.joinMode),
    status
  };
}

function toLocalSession(raw: unknown): LocalAgentSession {
  const session = record(raw);
  return {
    sourceId: text(session.sourceId),
    agentName: text(session.agentName),
    conversationId: text(session.conversationId),
    title: text(session.title),
    lastQuestion: text(session.lastQuestion),
    workspacePath: nullableText(session.workspacePath),
    group: toGroup(session.group),
    updatedAt: text(session.updatedAt),
    turnCount: number(session.turnCount),
    ...(session.compressed === true ? { compressed: true } : {})
  };
}

function toGroup(raw: unknown): LocalSessionGroup | null {
  const group = record(raw);
  return text(group.id) ? { id: text(group.id), label: text(group.label) || text(group.id), path: nullableText(group.path) } : null;
}

function toTurn(raw: unknown): CollabSessionTurn {
  const turn = record(raw);
  return {
    question: text(turn.question),
    reply: text(turn.reply),
    steps: list(turn.steps).flatMap((step) => {
      const name = toolStepName(step);
      return name ? [name] : [];
    }),
    startedAt: text(turn.startedAt)
  };
}

/**
 * The tool name of a step: a string is kept as-is. For a while during development steps were stored as objects
 * (tool name plus input and output summaries) and copies of that shape remain in the test environment, so the
 * non-empty `name` is taken from them; steps of neither shape have nothing to show and are dropped.
 */
function toolStepName(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const name = text(record(raw).name);
  return name.trim() ? name : "";
}

function toUploadTurn(raw: unknown): CollabSessionTurn {
  const turn = toTurn(raw);
  return {
    question: clip(turn.question, MAX_QUESTION_CHARS),
    reply: clip(turn.reply, MAX_REPLY_CHARS),
    steps: turn.steps.slice(0, MAX_STEPS_PER_TURN),
    startedAt: turn.startedAt
  };
}

/** Collapses repeated tool names, e.g. Bash ×3、Edit. */
function summarizeSteps(steps: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const step of steps) counts.set(step, (counts.get(step) ?? 0) + 1);
  return [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join("、");
}

/**
 * Cloud error code → local error code. Only the ones the UI has to explain separately are listed; the rest
 * are classified by HTTP status and that is enough. Reaching the online project limit, for example, means the
 * project has to be created locally with the reason stated, not reported as a service failure telling the user to
 * retry later.
 */
const LOCAL_CODE_BY_CLOUD_CODE: Readonly<Record<number, ApiErrorCode>> = Object.freeze({
  /** Cloud ErrorCode.COLLAB_QUOTA: the number of online projects one account may create has been reached. */
  41004: "collab_quota_exceeded",
  /**
   * Cloud ErrorCode.COLLAB_ASSIST_NOT_RECEIVING: the other side has not turned on receiving assist requests in
   * this project. The cloud's own sentence naming the project is kept as-is and shown directly in
   * the command line and the UI.
   */
  41005: "collab_assist_not_receiving"
});

function errorCode(status: number): ApiErrorCode {
  if (status === 400 || status === 413) return "invalid_argument";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "memory_layer_unavailable" : "internal";
}

function formatTime(date: Date): string {
  if (Number.isNaN(date.getTime())) return "未知";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 120) || "_";
}

function isoOrNull(value: unknown): string | null {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function clip(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
