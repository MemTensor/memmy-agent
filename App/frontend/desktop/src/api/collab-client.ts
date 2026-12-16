import type { RuntimeConfig } from "@memmy/local-api-contracts";
import { z } from "zod";
import { requestJson } from "./http.js";

const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  memberCount: z.number(),
  sessionCount: z.number(),
  createdAt: z.string().nullable(),
  /**
   * The local Memmy project this online project runs tasks in, or null until it is bound. A backend that predates
   * the binding omits it, which must not fail the whole list.
   */
  localProjectId: z.string().nullish().transform((value) => value ?? null),
  /**
   * Full text of the project instructions, read-only for members. A backend predating this field omits it and
   * empty instructions are used, so the whole list does not become unreadable.
   */
  instructions: z.string().nullish().transform((value) => value ?? ""),
  /**
   * Whether the user receives assist requests in this project; an old backend that omits it counts as not receiving.
   */
  acceptAssist: z.boolean().nullish().transform((value) => value ?? false),
  /**
   * Members who turned receiving assist requests on, including the user: they can be asked right now.
   *
   * <p>Every endpoint that returns a project view now carries this field, so a window opened right after joining sees
   * the same set as the project list. The difference between "missing" and "empty" matters: missing means an older
   * backend that never sent it (the client keeps the last known set), while an empty array means nobody receives
   * requests right now and must be believed, or a button would stay on screen after the last person switched it off.</p>
   */
  assistReceivers: z.array(z.object({
    userId: z.string(),
    name: z.string(),
    mine: z.boolean().nullish().transform((value) => value ?? false)
  })).nullish().transform((value) => value ?? undefined),
  /**
   * The onboarding demo, carried only by projects with a demo in progress. A `null` or missing value counts as an
   * ordinary project,
   * and the desktop app never decides on its own whether a project is a demo, nor trusts any hard-coded account or
   * nickname.
   */
  demo: z.object({
    active: z.boolean(),
    memberUserId: z.string(),
    memberName: z.string(),
    step: z.string().nullish().transform((value) => value ?? null),
    /**
     * The script lines that appear in the UI. Only the cloud knows what the three steps really do, so the copy has to
     * follow the script.
     * A backend predating this field omits it and the desktop falls back to its local default, the same set as the
     * cloud's default script.
     */
    copy: z.object({
      taskTitle: z.string(),
      taskNext: z.string(),
      askSentence: z.string(),
      helpSentence: z.string()
    }).nullish().transform((value) => value ?? null)
  }).nullish().transform((value) => (value && value.active ? value : null))
});

/** Knowledge bases in the project config: references only, with names and ownership supplied by the cloud. */
const KnowledgeViewSchema = z.object({
  canManage: z.boolean().nullish().transform((value) => value ?? false),
  maxBases: z.number().nullish().transform((value) => value ?? 10),
  bases: z.array(z.object({
    id: z.string(),
    name: z.string(),
    mine: z.boolean().nullish().transform((value) => value ?? false),
    /** Nickname of the person who linked it, needed to say who linked a base owned by someone else; an old cloud
    * omits it and another member is shown instead. */
    addedByName: z.string().nullish().transform((value) => (value == null ? null : value))
  })).nullish().transform((value) => value ?? [])
});

const ProjectSessionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  title: z.string(),
  lastQuestion: z.string(),
  memberName: z.string(),
  /**
   * Account id of the member who shared this task, as a string: snowflake ids exceed the safe integer range and a
   * number would lose digits. An old backend omits it and a section then cannot load more.
   */
  memberId: z.union([z.string(), z.number()]).nullish().transform((value) => (value === undefined || value === null ? null : String(value))),
  mine: z.boolean(),
  source: z.string(),
  turnCount: z.number(),
  lastActiveAt: z.string().nullable(),
  /** Only the most recent turns are kept once a task exceeds its size limit; only the detail endpoint carries it. */
  trimmed: z.boolean().nullish().transform((value) => value ?? false),
  /**
   * Conversation id of this task when the user built it with Memmy on this computer; null for other people's tasks
   * or tasks of other Agents.
   * The board uses it to open the conversation page.
   */
  conversationId: z.string().nullish().transform((value) => value ?? null),
  link: z.string(),
  shareText: z.string()
});

const LocalSessionGroupSchema = z.object({
  id: z.string(),
  label: z.string(),
  path: z.string().nullable()
});

const LocalAgentSessionSchema = z.object({
  sourceId: z.string(),
  agentName: z.string(),
  conversationId: z.string(),
  title: z.string(),
  lastQuestion: z.string(),
  workspacePath: z.string().nullable(),
  group: LocalSessionGroupSchema.nullable(),
  updatedAt: z.string(),
  turnCount: z.number(),
  /** The session only left the Agent's compressed archive, decompressed on read, failing at upload only when it
  * cannot be opened. Old backends have no such field. */
  compressed: z.boolean().optional()
});

const LinksSchema = z.object({
  groups: z.array(z.object({ sourceId: z.string(), groupId: z.string(), excluded: z.array(z.string()) })),
  sessions: z.array(z.object({ sourceId: z.string(), conversationId: z.string() }))
});

const ApplicationSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  createdAt: z.string().nullable().optional()
});
/** A reviewed join application, approved or rejected. An old backend has no such column, so the whole field is
 * optional. */
const DecisionSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  status: z.enum(["approved", "rejected"]),
  decidedAt: z.string().nullable().optional()
});
const ProjectsResponseSchema = z.object({
  projects: z.array(ProjectSchema),
  /** Omitted when an old backend has no pending list; an empty array means no applications right now. */
  applications: z.array(ApplicationSchema).optional(),
  decisions: z.array(DecisionSchema).optional(),
  /** Upper bound on online projects per account; an old backend omits it and the desktop then gives no early quota
  * warning. */
  maxOwnedProjects: z.number().optional(),
  /**
   * Sessions each member may share in one project, sent from a single place in the cloud like `maxOwnedProjects`;
   * old backends omit it.
   */
  sessionsPerMember: z.number().optional(),
  /** The cloud decides this person may go through the onboarding guide once; an old backend omits it and the
  * desktop treats the demo as unavailable. */
  demoEligible: z.boolean().optional()
});
const CreateProjectResponseSchema = z.object({ project: ProjectSchema, localDirectory: z.string().optional() });
/**
 * Default session quota, matching the cloud's `CollabLimits.DEFAULT_MAX_SESSIONS_PER_MEMBER`.
 * Used only as a fallback when an old backend returns no quota; the cloud sends the real value with the list, so
 * pages should not hard-code another number.
 */
export const DEFAULT_SESSIONS_PER_MEMBER = 100;
const ProjectSessionsResponseSchema = z.object({
  project: ProjectSchema,
  sessions: z.array(ProjectSessionSchema),
  /** Sessions in this window, which may be fewer than the project holds. */
  total: z.number().optional(),
  /** Sessions each member has in the project, keyed by userId: the board shows "N more" from this. */
  memberCounts: z.record(z.string(), z.number()).optional(),
  /** Members carried so far, and the project's member total: the next "more members" ask starts at `membersLoaded`. */
  membersLoaded: z.number().optional(),
  membersTotal: z.number().optional(),
  hasMoreMembers: z.boolean().optional(),
  /** One member's section: that person's total and whether rows remain. */
  memberTotal: z.number().optional(),
  hasMore: z.boolean().optional(),
  sessionsPerMemberRow: z.number().optional(),
  /**
   * The quota, adjustable by operations and sent with the list. An old backend that omits it falls back to the
   * default, which must not make the whole list unreadable.
   */
  limits: z.object({ sessionsPerMember: z.number().optional() }).optional()
});
/**
 * A turn's tool steps carry only the tool name. One development build stored steps as objects with the tool name
 * plus input and output summaries, and copies remain in the test environment,
 * so reading one takes only the name and parsing must not fail, while a step without a readable name has nothing
 * to show and is dropped.
 */
const SessionStepsSchema = z.array(z.unknown()).transform((values): string[] =>
  values.flatMap((value) => {
    const name = toolStepName(value);
    return name ? [name] : [];
  })
);

/** Tool name of one step: a string step is kept as is, an object yields a non-empty `name`, anything else is not
 * a step. */
function toolStepName(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const name = (value as { name?: unknown }).name;
  return typeof name === "string" && name.trim() ? name : "";
}

const SessionTurnSchema = z.object({
  question: z.string(),
  reply: z.string(),
  steps: SessionStepsSchema,
  startedAt: z.string()
});
const SessionDetailResponseSchema = z.object({ session: ProjectSessionSchema, turns: z.array(SessionTurnSchema) });
const LocalSessionsResponseSchema = z.object({
  sessions: z.array(LocalAgentSessionSchema),
  refreshing: z.boolean()
});
const AddedAgentSchema = z.object({
  sourceId: z.string(),
  name: z.string(),
  /** The directory the skill was installed into when added, which the UI uses to confirm it is the same Agent. */
  skillDirectory: z.string()
});
/** An agent the person added: Memmy installs memmy-project for it and never reads its task records. */
export type AddedAgent = z.infer<typeof AddedAgentSchema>;
const AddedAgentsResponseSchema = z.object({ agents: z.array(AddedAgentSchema) });
const RemoveAgentResponseSchema = z.object({ text: z.string() });
/** An Agent listed in settings for using collaboration projects in other Agents. */
const CollabAgentAccessAgentSchema = z.object({
  sourceId: z.string(),
  name: z.string(),
  available: z.boolean(),
  enabled: z.boolean(),
  installed: z.boolean(),
  added: z.boolean().nullish().transform((value) => value ?? false)
});
const CollabAgentInstallResultSchema = z.object({
  sourceId: z.string(),
  name: z.string(),
  ok: z.boolean(),
  message: z.string().optional()
});
/**
 * Authorization state and the Agent list. `results` appears only in the response to authorizing or reinstalling:
 * the ones that failed can be retried in the UI and the rest count as installed.
 */
const CollabAgentAccessViewSchema = z.object({
  granted: z.boolean(),
  askedInProject: z.boolean(),
  agents: z.array(CollabAgentAccessAgentSchema)
});
const CollabAgentAccessResponseSchema = CollabAgentAccessViewSchema.extend({
  results: z.array(CollabAgentInstallResultSchema).nullish().transform((value) => value ?? [])
});
const SyncResponseSchema = z.object({
  uploaded: z.number(),
  removed: z.number(),
  failed: z.number(),
  /** Sessions queued for upload; absent when nothing was queued. */
  started: z.number().optional()
});
const SyncProgressSchema = z.object({
  running: z.boolean(),
  total: z.number(),
  completed: z.number(),
  failed: z.number()
});
const SessionDeletionSchema = z.object({
  removed: z.array(z.string()),
  failed: z.array(z.object({ id: z.string(), message: z.string() }))
});
/** One Memmy session of the project's local folder, as the sync picker lists it. */
const ProjectTaskSchema = z.object({
  conversationId: z.string(),
  title: z.string(),
  lastQuestion: z.string(),
  updatedAt: z.string(),
  turnCount: z.number(),
  included: z.boolean(),
  shareMode: z.enum(["project_info", "full_task"]).optional(),
  synced: z.boolean(),
  // An old backend does not return this field, so a missing value counts as not archived and the dialog lists all
  // tasks as before.
  archived: z.boolean().default(false)
});
const ProjectTasksResponseSchema = z.object({
  tasks: z.array(ProjectTaskSchema),
  defaultTaskMode: z.enum(["project_info", "full_task"]).default("full_task")
});
/** Sharing state of one Memmy task; `started` is the number of tasks queued for upload this time. */
const TaskSharingSchema = z.object({
  shared: z.boolean(),
  shareMode: z.enum(["project_info", "full_task"]).optional(),
  synced: z.boolean(),
  started: z.number().nullish().transform((value) => value ?? 0)
});
const OkResponseSchema = z.object({ ok: z.literal(true) });
const RoleSchema = z.enum(["owner", "admin", "member"]);
const JoinModeSchema = z.enum(["direct", "approval"]);
const MemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  role: RoleSchema,
  /** The signed-in person, labelled "(you)". */
  mine: z.boolean(),
  joinedAt: z.string().nullable(),
  /**
   * Whether this member receives assist requests in this project. The cloud has always sent it with the member list;
   * the board reads it here because that list polls every few seconds, far sooner than the project list.
   */
  acceptAssist: z.boolean().nullish().transform((value) => value ?? false),
  /** True on the demo member's row, which the member list marks as official without trusting any userId or nickname. */
  demo: z.boolean().nullish().transform((value) => value ?? false)
});
// Restore only the first list window. Project metadata always comes from the current membership.
export const cachedTaskPageSchema = ProjectSessionsResponseSchema.omit({ project: true, limits: true })
  .extend({ total: z.number(), sessionsPerMember: z.number() });
export const cachedMembersSchema = z.array(MemberSchema.pick({ userId: true, name: true, mine: true, acceptAssist: true }));

const JoinRequestSchema = z.object({
  userId: z.string(),
  name: z.string(),
  /** Whose invite link the person applied through. */
  inviterName: z.string(),
  createdAt: z.string().nullable()
});
const MembersResponseSchema = z.object({
  project: ProjectSchema,
  joinMode: JoinModeSchema,
  /** Owners and admins set the join mode, review requests, and change or remove other members. */
  canManage: z.boolean(),
  members: z.array(MemberSchema),
  requests: z.array(JoinRequestSchema)
});
/** A join application awaiting the user's own review, carrying its project, since one person can own or
 * administrate several projects. */
const ManagedJoinRequestSchema = JoinRequestSchema.extend({
  projectId: z.string(),
  projectName: z.string()
});
const JoinRequestsResponseSchema = z.object({ requests: z.array(ManagedJoinRequestSchema) });
const InviteSchema = z.object({ code: z.string(), link: z.string(), shareText: z.string() });
const InvitePreviewSchema = z.object({
  code: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  inviterName: z.string(),
  memberCount: z.number(),
  memberNames: z.array(z.string()),
  joinMode: JoinModeSchema,
  status: z.enum(["none", "pending", "member"])
});
const JoinResultSchema = z.object({
  status: z.enum(["joined", "pending", "member"]),
  projectId: z.string(),
  /** Null while the request waits for review. */
  project: ProjectSchema.nullable()
});

export type CollabProject = z.infer<typeof ProjectSchema>;
/** The demo of a project, returned with the project view; the backend gives null when `active` is false. */
export type CollabDemo = z.infer<typeof ProjectSchema>["demo"];

/**
 * Where the background and rules land when sharing stops: `saved` means they were written into the local project,
 * with the cloud as the source of truth over the old local content,
 * while `none` means there was nothing or no directory to write back to.
 */
export type CollabInstructionsHandover = "saved" | "none";
/** A join application already submitted and awaiting review. It is not a local project yet, so the sidebar shows
 * only its name and status. */
export interface CollabApplication {
  projectId: string;
  projectName: string;
}
/** A review outcome, which lets the desktop report it once instead of letting the pending state silently
 * vanish. */
export interface CollabApplicationDecision {
  projectId: string;
  projectName: string;
  status: "approved" | "rejected";
  decidedAt: string | null;
}
export type CollabProjectSession = z.infer<typeof ProjectSessionSchema>;
export type LocalAgentSession = z.infer<typeof LocalAgentSessionSchema>;
export type LocalSessionGroup = z.infer<typeof LocalSessionGroupSchema>;
/** What this computer associates with a project: whole groups (new sessions included) and single sessions. */
export type CollabLinks = z.infer<typeof LinksSchema>;
export type CollabSyncResult = z.infer<typeof SyncResponseSchema>;
export type CollabSessionTurn = z.infer<typeof SessionTurnSchema>;
export interface CollabSessionPage {
  project: CollabProject;
  sessions: CollabProjectSession[];
  /** Sessions in this window. */
  total: number;
  /**
   * Sessions each member may share in one project, sent by the cloud with the list as
   * `collab.limits.sessions-per-member`.
   * An old backend that omits it falls back to {@link DEFAULT_SESSIONS_PER_MEMBER}, and pages should not hard-code
   * another number.
   */
  sessionsPerMember: number;
  /** Sessions each member has in this project, keyed by userId: the board turns this into "N more". */
  memberCounts?: Record<string, number>;
  /** Members carried so far (skipped included): the next "more members" ask starts here. */
  membersLoaded?: number;
  membersTotal?: number;
  hasMoreMembers?: boolean;
  /** One member's section: that person's total and whether rows remain after this page. */
  memberTotal?: number;
  hasMore?: boolean;
  /** Rows per member the cloud used, so the board does not assume five. */
  sessionsPerMemberRow?: number;
}
export type CollabSyncProgress = z.infer<typeof SyncProgressSchema>;
/** A Memmy session of this project's local folder, and whether the project includes it. */
export type CollabProjectTask = z.infer<typeof ProjectTaskSchema>;
export type CollabTaskSharing = z.infer<typeof TaskSharingSchema>;
export type CollabRole = z.infer<typeof RoleSchema>;
export type CollabJoinMode = z.infer<typeof JoinModeSchema>;
export type CollabMember = z.infer<typeof MemberSchema>;
export type CollabJoinRequest = z.infer<typeof JoinRequestSchema>;
/** A join application awaiting the user's review, with the project name, which the inviter's Memmy uses to raise
 * the dialog. */
export type CollabManagedJoinRequest = z.infer<typeof ManagedJoinRequestSchema>;
export type CollabMembers = z.infer<typeof MembersResponseSchema>;
export type CollabInvite = z.infer<typeof InviteSchema>;
export type CollabInvitePreview = z.infer<typeof InvitePreviewSchema>;
export type CollabJoinResult = z.infer<typeof JoinResultSchema>;

export type CollabKnowledgeView = z.infer<typeof KnowledgeViewSchema>;
/** Authorization state and the Agents listed in settings. */
export type CollabAgentAccessView = z.infer<typeof CollabAgentAccessViewSchema>;
export type CollabAgentAccessAgent = z.infer<typeof CollabAgentAccessAgentSchema>;
export type CollabAgentInstallResult = z.infer<typeof CollabAgentInstallResultSchema>;

/** One member in an assist request. */
const AssistMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  mine: z.boolean()
});

const AssistStepSchema = z.object({
  text: z.string(),
  output: z.string().nullish().transform((value) => value ?? "")
});

const AssistResultItemSchema = z.object({
  key: z.string(),
  value: z.string()
});

const AssistFileSchema = z.object({
  name: z.string(),
  size: z.string(),
  /** The body comes only when the requester reads the detail, since the executor already has these logs. */
  content: z.string().nullish().transform((value) => value ?? null)
});

/** Request status, matching the cloud, which the UI uses to pick a badge and an explanation. */
const AssistStatusSchema = z.enum([
  "pending", "running", "confirm", "done", "rejected", "cancelled", "expired", "failed", "stopped"
]);

/** Authorization scope, once or timed; an unrecognized old value, the retired always, counts as no scope. */
const AssistScopeSchema = z.string().nullish().transform((value): "once" | "timed" | null =>
  value === "timed" ? "timed" : value === "once" ? "once" : null);

/** A time-limited grant: minutes, expiry time and whether it is still active. */
const AssistGrantInfoSchema = z.object({
  minutes: z.number().nullish().transform((value) => value ?? null),
  expiresAt: z.string(),
  active: z.boolean(),
  /** The Agent that runs a still-waiting request which the time-limited grant lets start straight away. */
  agent: z.string().nullish().transform((value) => value ?? null)
});

/**
 * One item of the full run: a note from the Agent, a thought, a tool call, or a marker for omitted steps. The
 * requester's own record additionally has what the user said (user),
 * and the step that received the result carries delivery.
 */
const AssistTranscriptItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string(), truncated: z.boolean().optional() }),
  z.object({ kind: z.literal("thinking"), text: z.string(), truncated: z.boolean().optional() }),
  z.object({ kind: z.literal("user"), text: z.string(), truncated: z.boolean().optional(), delivery: z.boolean().optional() }),
  z.object({
    kind: z.literal("tool"),
    name: z.string(),
    input: z.string().default(""),
    output: z.string().default(""),
    /** skipped: not run under the assist rules, because the executor's Memmy blocked this step. */
    status: z.enum(["running", "done", "failed", "skipped"]),
    truncated: z.boolean().optional(),
    delivery: z.boolean().optional()
  }),
  z.object({ kind: z.literal("omitted"), count: z.number() })
]);

/** The run and the requester's record: unrecognized items, added by newer versions, are dropped so the whole
 * assist stays readable. */
const AssistTranscriptSchema = z.array(z.unknown()).transform((items) => items.flatMap((item) => {
  const parsed = AssistTranscriptItemSchema.safeParse(item);
  return parsed.success ? [parsed.data] : [];
}));

/**
 * Safety checks: the one the executor ran on receipt (executor), the operations skipped while running (skipped)
 * and how many secrets were hidden before delivering back (redacted).
 * `requester` appears only in old requests, since the requester-side model review was removed, and the UI does
 * not show it; a missing block reads as null.
 */
const AssistSafetySchema = z.object({
  requester: z.object({
    status: z.enum(["passed", "unavailable"]),
    summary: z.string().optional(),
    declared: z.array(z.object({ action: z.string(), reason: z.string().optional() })).optional()
  }).optional(),
  executor: z.object({
    status: z.enum(["auto", "confirm", "unavailable"]),
    reason: z.string().optional(),
    undeclared: z.array(z.string()).optional()
  }).optional(),
  skipped: z.array(z.object({ title: z.string(), detail: z.string().optional() })).optional(),
  redacted: z.number().optional()
}).nullish().transform((value) => value ?? null);

const AssistRequestSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  threadId: z.string(),
  attempt: z.number(),
  /** Name of the requester's Agent, such as Codex or Memmy. */
  via: z.string(),
  title: z.string(),
  /** Background on why the other side is being asked, shown in the dialog, on cards and in notifications. */
  reason: z.string(),
  items: z.array(z.string()),
  /**
   * Text and scripts attached to the request: the server sends no body (null) in lists, the inbox and the outbox,
   * and only the detail and thread calls carry `content`.
   * An old cloud has no such field, which reads as null and the UI treats as having no attachments.
   */
  attachments: z.array(z.object({
    name: z.string(),
    content: z.string().optional(),
    sha256: z.string().optional(),
    /** Purpose note written by the requester; an old cloud has no such field. */
    note: z.string().optional()
  })).nullish().transform((value) => value ?? null),
  status: AssistStatusSchema,
  agent: z.string().nullable(),
  scope: AssistScopeSchema,
  /** Duration and expiry when a time-limited grant applies; null for a one-off approval or an old backend. */
  grant: AssistGrantInfoSchema.nullish().transform((value) => value ?? null),
  steps: z.array(AssistStepSchema),
  reply: z.string(),
  resultItems: z.array(AssistResultItemSchema),
  files: z.array(AssistFileSchema),
  failure: z.string().nullable(),
  /** Who stopped this run: the requester, the executor or nobody, given as null by an old backend and then treated
  * as the executor. */
  stoppedBy: z.string().nullish().transform((value): "requester" | "executor" | null =>
    value === "requester" ? "requester" : value === "executor" ? "executor" : null),
  requester: AssistMemberSchema,
  executor: AssistMemberSchema,
  mine: z.boolean(),
  createdAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  /** Which Memmy task the requester sent this from, returned only to the requester; null for a request from an
  * external Agent or from an old backend. */
  sourceTask: z.string().nullish().transform((value) => value ?? null),
  /** Still waiting while the executor's time-limited grant holds, so her Memmy runs it directly instead of showing
  * that it awaits authorization. */
  autoRun: z.boolean().nullish().transform((value) => value ?? false),
  /** Duration of the time-limited grant newly given here; null for a one-off approval or when an existing grant
  * runs it directly. */
  decidedMinutes: z.number().nullish().transform((value) => value ?? null),
  /** When the requester first received the result. */
  deliveredAt: z.string().nullish().transform((value) => value ?? null),
  /** Whether the executor is offline now, with her Memmy not running or not signed in: it can only be true while
  * the request waits on her, and an old backend that omits it counts as online. */
  executorOffline: z.boolean().nullish().transform((value) => value ?? false),
  /** How long the request has been waiting in seconds, computed by the cloud; null from an old backend. */
  waitingSeconds: z.number().nullish().transform((value) => value ?? null),
  /** Safety checks and operations skipped while running; old requests have no such block and read as null. */
  safety: AssistSafetySchema,
  // The following is session content, returned only when opening one assist; old requests leave it undefined or
  // null and the UI shows what it has.
  /** Prompt the executor's Agent received. */
  prompt: z.string().nullish(),
  /** Hidden injected formatting requirements when Memmy runs it. */
  promptContext: z.string().nullish(),
  /** The full run. */
  transcript: AssistTranscriptSchema.optional(),
  /** What the requester's Agent actually received. */
  delivery: z.string().nullish(),
  /** The reply the requester's Agent gave after receiving it. */
  deliveryReply: z.string().nullish(),
  /**
   * The requester-side record, before sending (origin) and after receiving (followup). It exists only for Memmy and
   * DeepSeek Harness requests;
   * old requests, requests from other Agents or unreadable records give null and the UI falls back to what it showed
   * before.
   */
  origin: AssistTranscriptSchema.nullish(),
  followup: AssistTranscriptSchema.nullish()
});

const AssistInboxItemSchema = AssistRequestSchema.extend({
  /** An active time-limited grant lets the executor's Memmy start right away without asking again. */
  granted: z.boolean(),
  grantAgent: z.string().nullable(),
  grantExpiresAt: z.string().nullish().transform((value) => value ?? null),
  /** Which Agent ran this investigation last time, since a request awaiting confirmation has none yet and the
  * notification and confirmation card say so from this. */
  lastAgent: z.string().nullish().transform((value) => value ?? null),
  /** The task on this computer that this investigation maps to when Memmy ran it last time, where confirmation
  * takes place. */
  conversationId: z.string().nullish().transform((value) => value ?? null)
});

/** A request from an external Agent has a result the Agent has not collected yet, which the requester's Memmy
 * announces as a notification. */
const AssistOutcomeSchema = z.object({
  requestId: z.string(),
  projectId: z.string(),
  threadId: z.string(),
  status: AssistStatusSchema,
  title: z.string(),
  via: z.string(),
  executor: AssistMemberSchema,
  failure: z.string().nullable()
});

/** One investigation in a project, one assist row on the board: only the requester and the executor see it. */
const AssistThreadSchema = z.object({
  threadId: z.string(),
  projectId: z.string(),
  title: z.string(),
  via: z.string(),
  agent: z.string().nullable(),
  scope: AssistScopeSchema,
  grant: AssistGrantInfoSchema.nullish().transform((value) => value ?? null),
  status: AssistStatusSchema,
  attempt: z.number(),
  requester: AssistMemberSchema,
  executor: AssistMemberSchema,
  mine: z.boolean(),
  createdAt: z.string().nullable(),
  lastActiveAt: z.string().nullable(),
  /** Requests, newest first, so the first entry is the latest attempt. */
  requests: z.array(AssistRequestSchema),
  /** The task on this computer that maps to it when the user is the executor and Memmy ran it, opened directly from
  * the board. */
  conversationId: z.string().nullish().transform((value) => value ?? null)
});

const AssistGrantSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  grantee: AssistMemberSchema,
  agent: z.string(),
  active: z.boolean(),
  /** Grant duration and expiry, from which project settings shows the time left. */
  minutes: z.number().nullish().transform((value) => value ?? null),
  expiresAt: z.string().nullish().transform((value) => value ?? null),
  createdAt: z.string().nullable(),
  revokedAt: z.string().nullable()
});

/** Assist on one Memmy task: either it is running an assist itself or a request was sent from it. */
const AssistTaskViewSchema = z.object({
  executing: z.object({
    thread: AssistThreadSchema,
    confirm: AssistInboxItemSchema.nullable()
  }).nullable(),
  requested: z.array(AssistRequestSchema.extend({ delivered: z.boolean() }))
});

const AssistExecutionSchema = z.object({
  requestId: z.string(),
  threadId: z.string(),
  projectId: z.string(),
  agent: z.string(),
  status: z.enum(["queued", "running", "done", "failed"]),
  steps: z.array(AssistStepSchema),
  /** The Memmy task this run belongs to when Memmy runs it; null for an external Agent or an old backend. */
  conversationId: z.string().nullable().optional().transform((value) => value ?? null),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  failure: z.string().nullable()
});

const AssistAgentSchema = z.object({
  sourceId: z.string(),
  name: z.string(),
  available: z.boolean(),
  /** `used` for Agents already used in this project, where Memmy always sits; `other` for runnable but unused ones,
  * collapsed by default in the dialog. */
  group: z.enum(["used", "other"]).nullish().transform((value) => value ?? "used"),
  lastActiveAt: z.string().nullish().transform((value) => value ?? null)
});

/** Whether the user receives assist requests in a project. */
const AssistReceivingSchema = z.object({
  projectId: z.string(),
  enabled: z.boolean(),
  /** How many waiting requests ended when this was turned off. */
  closed: z.number().optional()
});

export type AssistStatus = z.infer<typeof AssistStatusSchema>;
export type AssistMember = z.infer<typeof AssistMemberSchema>;
export type AssistStep = z.infer<typeof AssistStepSchema>;
export type AssistResultItem = z.infer<typeof AssistResultItemSchema>;
export type AssistRequest = z.infer<typeof AssistRequestSchema>;
export type AssistInboxItem = z.infer<typeof AssistInboxItemSchema>;
export type AssistOutcome = z.infer<typeof AssistOutcomeSchema>;
export type AssistGrant = z.infer<typeof AssistGrantSchema>;
export type AssistThread = z.infer<typeof AssistThreadSchema>;
export type AssistTaskView = z.infer<typeof AssistTaskViewSchema>;
export type AssistExecution = z.infer<typeof AssistExecutionSchema>;
export type AssistAgent = z.infer<typeof AssistAgentSchema>;
export type AssistGrantInfo = z.infer<typeof AssistGrantInfoSchema>;
export type AssistReceiving = z.infer<typeof AssistReceivingSchema>;
export type AssistTranscriptItem = z.infer<typeof AssistTranscriptItemSchema>;
/** Safety outcome of one request: the executor's check, the skipped operations and the hidden secret count, with
 * the requester's check existing only in old data. */
export type AssistSafety = NonNullable<z.infer<typeof AssistSafetySchema>>;

/** Opens one assist: the full session plus the tasks either side can open on this computer. */
const AssistThreadDetailSchema = z.object({
  thread: AssistThreadSchema.extend({
    /** The task the request was sent from when Memmy sent it, given only to the requester. */
    sourceTask: z.string().nullish().transform((value) => value ?? null)
  }),
  /** Current time of the cloud database, whose offset from the local clock converts session times to local time. */
  serverTime: z.string().nullish().transform((value) => value ?? null)
});
export type AssistThreadDetail = z.infer<typeof AssistThreadDetailSchema>;

/** The assist listing shown on the board. */
export interface AssistThreadListing {
  threads: AssistThread[];
  open: number;
  retentionDays: number;
  maxThreads: number | null;
  prunedAt: string | null;
}
/** Candidates shared by the authorization dialog, in-task confirmation and the change in project settings, plus
 * the one selected by default. */
export interface AssistAgentChoice {
  agents: AssistAgent[];
  defaultAgent: string | null;
}
/** How far the executor authorizes this: just this once, or directly for a period. */
export type AssistScope = "once" | "timed";
/** The four time-limited grant durations in minutes, one hour by default. */
export type AssistGrantMinutes = 30 | 60 | 120 | 240;

export interface CollabClient {
  listProjects(): Promise<{
    projects: CollabProject[];
    applications?: CollabApplication[];
    /** An old backend without review outcomes leaves the field out, so the applicant side stays quiet. */
    decisions?: CollabApplicationDecision[];
    /** How many more online projects the user may create, with the limit set by the backend; old backends omit it. */
    maxOwnedProjects?: number;
    /** The cloud decides the user may go through the onboarding guide again; old backends omit the field. */
    demoEligible?: boolean;
  }>;
  /**
   * Creates the cloud project and returns the directory its tasks run in, absent on a backend without it.
   * `demo` is sent only when the user creates a shared project for the first time: the cloud decides whether a demo
   * really starts, so sending it does not guarantee one.
   * `localProjectId` makes the creation repeatable: when a local project is already shared the original comes back
   * instead of a second one being created.
   */
  createProject(
    name: string,
    directory?: string,
    options?: { demo?: boolean; localProjectId?: string }
  ): Promise<{ project: CollabProject; localDirectory?: string }>;
  /** Heartbeat and step reporting while a demo runs, from which the cloud knows the demo is alive. Old backends
  * have neither endpoint. */
  demoHeartbeat?(projectId: string, step: "1" | "2" | "3" | "finish"): Promise<{ demo: CollabDemo }>;
  /** Ends the demo and the cloud removes the demo member right away; it is idempotent, and a failed send relies on
  * the cloud heartbeat timeout. */
  demoEnd?(projectId: string, reason: "finished" | "exited" | "skipped" | "left"): Promise<{ ok: boolean }>;
  /** Records which local Memmy project runs this online project's tasks. */
  bindLocalProject(projectId: string, localProjectId: string): Promise<void>;
  /**
   * Makes sure the project has a project memory space. A project created before project memory existed has none, and
   * the cloud builds it in the background, so opening the board never waits for it. `queued` says whether this call
   * is what put it in the queue.
   */
  ensureMemorySpace?(projectId: string): Promise<{ queued: boolean }>;
  /**
   * Deletes the shared project and keeps the local project, so its tasks stay on this computer.
   * `instructions` says where the background and rules went: `saved` means they were written into the local project,
   * `none` means there was nothing to write back.
   */
  deleteProject(projectId: string): Promise<{ instructions: CollabInstructionsHandover }>;
  /** Renames the project for every member; only the owner may do it, and the cloud enforces that. */
  renameProject(projectId: string, name: string): Promise<CollabProject>;
  /**
   * Saves the project instructions (owners and admins). The cloud is the source of truth; the backend caches the
   * text for its own store and the tasks read it from there.
   */
  setInstructions(projectId: string, text: string): Promise<CollabProject>;
  /**
   * The folder this project's tasks run in, created on demand for a project that predates binding or was just
   * joined. `name` names the managed folder after the project, since that folder is what a task page shows.
   * `chosen` means the person picked the folder, which may already hold their own files and projects.
   */
  ensureWorkingDirectory(projectId: string, name?: string): Promise<{ localDirectory: string; chosen: boolean }>;
  /**
   * One window of a project's sessions: so many members with a few rows each, newest activity first.
   * `memberId` reads one person's own section, `offsetMembers` moves past members already loaded.
   */
  listSessions(projectId: string, options?: {
    query?: string;
    member?: "me" | "others";
    offset?: number;
    limit?: number;
    members?: number;
    perMember?: number;
    offsetMembers?: number;
    memberId?: string;
  }): Promise<CollabSessionPage>;
  /** A session and its turns, for reading it in the app. */
  readSessionDetail(sessionId: string): Promise<{ session: CollabProjectSession; turns: CollabSessionTurn[] }>;
  /**
   * Sessions the person can reference from a message, limited to one project and most recent first.
   * No query returns the latest few.
   */
  listCandidateSessions(input: { projectId: string; query?: string; limit?: number }): Promise<CollabProjectSession[]>;
  /** Downloads one session and returns the text a message carries so an agent reads it. */
  readReference(reference: string): Promise<{ session: CollabProjectSession; text: string }>;
  /** Answers from the last scan at once; `refreshing` means asking again with `fresh` returns a newer list. */
  listLocalSessions(input: { query?: string; sourceIds?: string[]; limit?: number; fresh?: boolean }): Promise<{
    sessions: LocalAgentSession[];
    refreshing: boolean;
  }>;
  getLinks(projectId: string): Promise<CollabLinks>;
  /**
   * Agents the person added: their name and the skills folder memmy-project was installed into.
   * The add dialog lists them so one can be removed again.
   */
  listAddedAgents(): Promise<AddedAgent[]>;
  /** Removes the agent's memmy-project skill and forgets it; tasks it already joined stay in the project. */
  removeAddedAgent(name: string): Promise<{ text: string }>;
  /** Authorization state for using collaboration projects in other Agents, read by linked sessions and the
  * settings page alike. */
  getAgentAccess(): Promise<CollabAgentAccessView>;
  /** Authorizes and installs with `true`, or revokes and removes the components with `false`. */
  setAgentAccess(granted: boolean): Promise<{ view: CollabAgentAccessView; results: CollabAgentInstallResult[] }>;
  /** Retries installation for authorized Agents that failed it; without `sourceIds` only the missing ones are
  * installed. */
  installAgentAccess(sourceIds?: readonly string[]): Promise<{ view: CollabAgentAccessView; results: CollabAgentInstallResult[] }>;
  /** Records that the project already asked once. The board no longer asks on its own and this remains for
  * compatibility with existing cloud records. */
  markAgentAccessAsked(): Promise<CollabAgentAccessView>;
  /** Toggles one Agent in settings: turning it off stops reading it and uninstalls the components, while turning
  * it on reinstalls them when authorized. */
  setAgentEnabled(sourceId: string, enabled: boolean): Promise<{ view: CollabAgentAccessView; results: CollabAgentInstallResult[] }>;
  /** Saves the selection and queues the upload; it returns before the sessions arrive. */
  saveLinks(projectId: string, links: CollabLinks): Promise<CollabSyncResult>;
  /** The Memmy sessions of the project's local folder, each saying whether the project includes it. */
  listProjectTasks(projectId: string): Promise<CollabProjectTask[]>;
  /** Keeps only the listed sessions in the project and queues what is missing. */
  saveProjectTasks(projectId: string, included: readonly string[], shareMode?: "project_info" | "full_task"): Promise<CollabSyncResult>;
  /** Whether one Memmy task is shared in this project, which the switch beside the input box shows. */
  taskSharing(projectId: string, conversationId: string): Promise<CollabTaskSharing>;
  projectTaskSettings(projectId: string): Promise<z.infer<typeof ProjectTasksResponseSchema>>;
  /** Toggles sharing: turning it on queues an upload, and turning it off deletes the cloud copy while the local
  * task stays. */
  setTaskSharing(projectId: string, conversationId: string, shared: boolean, shareMode?: "project_info" | "full_task"): Promise<CollabTaskSharing>;
  getSyncProgress(projectId: string): Promise<CollabSyncProgress>;
  removeSession(projectId: string, sessionId: string): Promise<void>;
  removeSessions(projectId: string, sessionIds: readonly string[]): Promise<z.infer<typeof SessionDeletionSchema>>;
  /**
   * Uploads newly finished Memmy tasks. `tasks` keeps it to those, which needs no agent scan and is what a board
   * opening can afford; the full sync also covers sessions associated from other agents. `projectId` limits the
   * task sync to one project, so opening a board never waits for the others.
   */
  syncSessions(options?: { tasksOnly?: boolean; projectId?: string }): Promise<CollabSyncResult>;
  /** Who is in the project; owners and admins also get the join mode's pending requests. */
  listMembers(projectId: string): Promise<CollabMembers>;
  /** Join applications awaiting the user's review, fetched across projects in one call. */
  joinRequests(): Promise<CollabManagedJoinRequest[]>;
  /** Knowledge bases linked to the project, a read-only list that also says whether the user can manage them. */
  knowledge(projectId: string): Promise<CollabKnowledgeView>;
  /** Links a knowledge base; the cloud only accepts bases the caller could already access. */
  addKnowledge(projectId: string, baseId: string): Promise<CollabKnowledgeView>;
  /** Removes the link, with the cloud checking permissions: the linker, an owner or an admin. */
  removeKnowledge(projectId: string, baseId: string): Promise<CollabKnowledgeView>;
  /** The person's own invite link to the project. */
  createInvite(projectId: string): Promise<CollabInvite>;
  setJoinMode(projectId: string, joinMode: CollabJoinMode): Promise<CollabJoinMode>;
  approveRequest(projectId: string, userId: string): Promise<CollabMember>;
  rejectRequest(projectId: string, userId: string): Promise<void>;
  setMemberRole(projectId: string, userId: string, role: Exclude<CollabRole, "owner">): Promise<CollabMember>;
  removeMember(projectId: string, userId: string): Promise<void>;
  /** Leaves the project; the local project and this person's tasks stay. */
  leaveProject(projectId: string): Promise<void>;
  /** What a pasted invite link opens. */
  previewInvite(reference: string): Promise<CollabInvitePreview>;
  /** Joins at once or applies, as the project's join mode says; `directory` is where its tasks will run. */
  joinProject(reference: string, directory?: string, nickname?: string): Promise<CollabJoinResult>;

  // ---------- Member assist ----------

  /** The executor's inbox: requests waiting for her authorization or confirmation, and ones already running. */
  assistInbox(): Promise<{ requests: AssistInboxItem[] }>;
  /**
   * Requester side: requests sent by an external Agent that have a result the Agent has not collected yet. After
   * notifying, call {@link dismissAssistOutcome}.
   * Optional, so test doubles and old versions may leave it out.
   */
  assistOutcomes?(): Promise<AssistOutcome[]>;
  dismissAssistOutcome?(requestId: string): Promise<void>;
  /** Whether the user receives assist requests in this project, the switch in project settings. */
  assistReceiving(projectId: string): Promise<AssistReceiving>;
  /** Turns receiving assist requests on or off; turning it off ends the grants she gave and closes waiting
  * requests with an explicit reason. */
  setAssistReceiving(projectId: string, enabled: boolean): Promise<AssistReceiving>;
  /**
   * Candidates for the executor: the Agents that can run on this computer, split into those used in this project
   * and the others.
   * With `requester` given, the default is the Agent she picked for this member, and Memmy when she has not.
   */
  assistAgents(projectId: string, requester?: string): Promise<AssistAgentChoice>;
  /** Detail of one request. `withAttachments` asks for attachment bodies, needed to preview them and to write them
  * out before running, and they are excluded by default. */
  assistRequest(requestId: string, options?: { withAttachments?: boolean }): Promise<AssistRequest>;
  /** Allows or rejects. Allowing has to name the executing Agent and the scope, and a time-limited grant carries
  * minutes. */
  decideAssist(requestId: string, decision: {
    action: "allow" | "reject";
    agent?: string;
    scope?: AssistScope;
    minutes?: AssistGrantMinutes;
  }): Promise<AssistRequest>;
  /** The executor stops the current run, and the requester sees who stopped it. */
  stopAssist(requestId: string): Promise<AssistRequest>;
  /** The executor adds a note on the task page, delivered to the requester as a progress update. */
  noteAssist(requestId: string, note: string): Promise<void>;
  /** The requester withdraws a request, or stops one already running. */
  cancelAssist(requestId: string): Promise<AssistRequest>;
  /** Starts an assist request; follow-up requests of the same investigation carry `thread`. */
  createAssistRequest(input: {
    project: string;
    member: string;
    title: string;
    reason?: string;
    items: string[];
    thread?: string;
    /** The Memmy task this request was sent from, where the result is delivered back. */
    sourceTask?: string;
  }): Promise<{ request: AssistRequest; threadId: string; text: string }>;
  /** Requests running or queued on this computer. */
  assistExecutions(): Promise<AssistExecution[]>;
  assistGrants(projectId: string): Promise<{ grants: AssistGrant[] }>;
  /** Active time-limited grants in this project, used to change a member's executing Agent, one per member. */
  setAssistGrantAgent(projectId: string, grantee: string, agent: string): Promise<{ grants: AssistGrant[] }>;
  /** Ends a member's grant, so later requests ask her again. */
  revokeAssistGrant(projectId: string, grantee: string): Promise<{ grants: AssistGrant[] }>;
  /**
   * Assists in the project where the user is requester or executor, one row per investigation, kept 30 days and 7
   * days when never run. The list holds summaries only.
   * {@code prunedAt}: older assists were cleared within the last 30 days for exceeding the project limits of
   * {@code maxThreads} investigations or 200MB.
   */
  assistThreads(projectId: string): Promise<AssistThreadListing>;
  /** Removes a finished assist from the user's own list, hidden only for them and deleted by the cloud once both
  * sides remove it. */
  hideAssistThread(projectId: string, threadId: string): Promise<{ threadId: string; removed: "hidden" | "deleted" }>;
  /** Opens one assist: prompts, runs and replies of its requests plus what the requester received. Only the
  * requester and the executor may read it. */
  assistThread(projectId: string, threadId: string): Promise<AssistThreadDetail>;
  /** Assist on one Memmy task, from which the task page shows the assist bar, request cards and confirmation
  * cards. */
  assistTask(chatId: string): Promise<AssistTaskView>;
}

/** Takes only the state part, since installation results and state share one response and the UI uses them
 * separately. */
function toAgentAccessView(result: { granted: boolean; askedInProject: boolean; agents: CollabAgentAccessAgent[] }): CollabAgentAccessView {
  return { granted: result.granted, askedInProject: result.askedInProject, agents: result.agents };
}

/** Online projects through the desktop's local API, which signs cloud requests with the person's account. */
export function createHttpCollabClient(config: RuntimeConfig): CollabClient {
  const projectTaskSettings = (projectId: string) => requestJson({
    config,
    path: `/api/collab/projects/${encodeURIComponent(projectId)}/tasks`,
    schema: ProjectTasksResponseSchema
  });
  return {
    async listProjects() {
      const result = await requestJson({ config, path: "/api/collab/projects", schema: ProjectsResponseSchema });
      const decisions = result.decisions?.map((item) => ({
        projectId: item.projectId,
        projectName: item.projectName,
        status: item.status,
        decidedAt: item.decidedAt ?? null
      }));
      // An old backend without an application list carries no quota either, so neither field is filled.
      if (!result.applications) {
        return {
          projects: result.projects,
          ...(decisions ? { decisions } : {}),
          ...(result.demoEligible === undefined ? {} : { demoEligible: result.demoEligible })
        };
      }
      return {
        projects: result.projects,
        applications: result.applications.map((item) => ({ projectId: item.projectId, projectName: item.projectName })),
        ...(decisions ? { decisions } : {}),
        ...(result.maxOwnedProjects === undefined ? {} : { maxOwnedProjects: result.maxOwnedProjects }),
        ...(result.demoEligible === undefined ? {} : { demoEligible: result.demoEligible })
      };
    },

    async createProject(name, directory, options) {
      return requestJson({
        config,
        path: "/api/collab/projects",
        schema: CreateProjectResponseSchema,
        body: {
          name,
          ...(directory ? { directory } : {}),
          ...(options?.demo ? { demo: true } : {}),
          ...(options?.localProjectId ? { localProjectId: options.localProjectId } : {})
        }
      });
    },

    async demoHeartbeat(projectId, step) {
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/demo/heartbeat`,
        schema: z.object({ demo: ProjectSchema.shape.demo }),
        body: { step }
      });
      return { demo: result.demo };
    },

    async demoEnd(projectId, reason) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/demo/end`,
        schema: z.object({ ok: z.boolean() }),
        body: { reason }
      });
    },

    async ensureWorkingDirectory(projectId, name) {
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/working-directory`,
        // A backend from before joining existed does not say; its folders were never chosen at join time.
        schema: z.object({ localDirectory: z.string(), chosen: z.boolean().optional() }),
        body: name ? { name } : {},
        init: { method: "POST" }
      });
      return { localDirectory: result.localDirectory, chosen: result.chosen === true };
    },

    async renameProject(projectId, name) {
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}`,
        schema: z.object({ project: ProjectSchema }),
        body: { name },
        init: { method: "PATCH" }
      });
      return result.project;
    },

    async setInstructions(projectId, text) {
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}`,
        schema: z.object({ project: ProjectSchema }),
        body: { instructions: text },
        init: { method: "PATCH" }
      });
      return result.project;
    },

    async deleteProject(projectId) {
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}`,
        // An old backend does not carry this field, which counts as nothing written back and the UI stays quiet.
        schema: z.object({ ok: z.literal(true), instructions: z.enum(["saved", "none"]).optional() }),
        init: { method: "DELETE" }
      });
      return { instructions: result.instructions ?? "none" };
    },

    async bindLocalProject(projectId, localProjectId) {
      await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/binding`,
        schema: OkResponseSchema,
        body: { localProjectId },
        init: { method: "PUT" }
      });
    },

    async ensureMemorySpace(projectId) {
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/memory-space/ensure`,
        schema: z.object({ queued: z.boolean().optional() }),
        body: {},
        init: { method: "POST" }
      });
      return { queued: result.queued === true };
    },

    async listSessions(projectId, options) {
      const query = new URLSearchParams();
      if (options?.query) query.set("q", options.query);
      if (options?.member) query.set("member", options.member);
      if (options?.offset !== undefined) query.set("offset", String(options.offset));
      if (options?.limit !== undefined) query.set("limit", String(options.limit));
      if (options?.members !== undefined) query.set("members", String(options.members));
      if (options?.perMember !== undefined) query.set("perMember", String(options.perMember));
      if (options?.offsetMembers !== undefined) query.set("offsetMembers", String(options.offsetMembers));
      if (options?.memberId !== undefined) query.set("memberId", options.memberId);
      const suffix = query.toString();
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/sessions${suffix ? `?${suffix}` : ""}`,
        schema: ProjectSessionsResponseSchema
      });
      const { limits, ...page } = result;
      // A backend that predates paging sends every session and no total; treat that as one full page.
      return {
        ...page,
        total: result.total ?? result.sessions.length,
        sessionsPerMember: limits?.sessionsPerMember ?? DEFAULT_SESSIONS_PER_MEMBER
      };
    },

    async readSessionDetail(sessionId) {
      return requestJson({
        config,
        path: `/api/collab/sessions/${encodeURIComponent(sessionId)}`,
        schema: SessionDetailResponseSchema
      });
    },

    async readReference(reference) {
      return requestJson({
        config,
        path: "/api/collab/sessions/read",
        schema: z.object({ session: ProjectSessionSchema, text: z.string() }),
        body: { reference }
      });
    },

    async listCandidateSessions(input) {
      const query = new URLSearchParams({ projectId: input.projectId });
      if (input.query) query.set("q", input.query);
      if (input.limit !== undefined) query.set("limit", String(input.limit));
      const suffix = query.toString();
      const result = await requestJson({
        config,
        path: `/api/collab/sessions/candidates${suffix ? `?${suffix}` : ""}`,
        schema: z.object({ sessions: z.array(ProjectSessionSchema) })
      });
      return result.sessions;
    },

    async listLocalSessions(input) {
      return requestJson({ config, path: "/api/collab/local-sessions", schema: LocalSessionsResponseSchema, body: input });
    },

    async getLinks(projectId) {
      return requestJson({ config, path: `/api/collab/projects/${encodeURIComponent(projectId)}/links`, schema: LinksSchema });
    },

    async listAddedAgents() {
      const result = await requestJson({ config, path: "/api/collab/agents", schema: AddedAgentsResponseSchema });
      return result.agents;
    },

    async removeAddedAgent(name) {
      return requestJson({ config, path: "/api/collab/agents/remove", schema: RemoveAgentResponseSchema, body: { name } });
    },

    async getAgentAccess() {
      return requestJson({ config, path: "/api/collab/agent-access", schema: CollabAgentAccessViewSchema });
    },

    async setAgentAccess(granted) {
      const result = await requestJson({
        config,
        path: "/api/collab/agent-access",
        schema: CollabAgentAccessResponseSchema,
        body: { granted },
        init: { method: "PUT" }
      });
      return { view: toAgentAccessView(result), results: result.results };
    },

    async installAgentAccess(sourceIds) {
      const result = await requestJson({
        config,
        path: "/api/collab/agent-access/install",
        schema: CollabAgentAccessResponseSchema,
        body: sourceIds && sourceIds.length ? { sourceIds: [...sourceIds] } : {}
      });
      return { view: toAgentAccessView(result), results: result.results };
    },

    async markAgentAccessAsked() {
      return requestJson({ config, path: "/api/collab/agent-access/asked", schema: CollabAgentAccessViewSchema });
    },

    async setAgentEnabled(sourceId, enabled) {
      const result = await requestJson({
        config,
        path: `/api/collab/agent-access/agents/${encodeURIComponent(sourceId)}`,
        schema: CollabAgentAccessResponseSchema,
        body: { enabled },
        init: { method: "PUT" }
      });
      return { view: toAgentAccessView(result), results: result.results };
    },

    async saveLinks(projectId, links) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/links`,
        schema: SyncResponseSchema,
        body: links,
        init: { method: "PUT" }
      });
    },

    projectTaskSettings,

    async listProjectTasks(projectId) {
      return (await projectTaskSettings(projectId)).tasks;
    },

    async saveProjectTasks(projectId, included, shareMode) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/tasks`,
        schema: SyncResponseSchema,
        body: { included, ...(shareMode ? { shareMode } : {}) },
        init: { method: "PUT" }
      });
    },

    async taskSharing(projectId, conversationId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(conversationId)}/sharing`,
        schema: TaskSharingSchema
      });
    },

    async setTaskSharing(projectId, conversationId, shared, shareMode) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(conversationId)}/sharing`,
        schema: TaskSharingSchema,
        body: { shared, ...(shareMode ? { shareMode } : {}) },
        init: { method: "PUT" }
      });
    },

    async syncSessions(options) {
      return requestJson({
        config,
        path: "/api/collab/sync",
        schema: SyncResponseSchema,
        body: options?.tasksOnly
          ? { tasks: true, ...(options.projectId ? { projectId: options.projectId } : {}) }
          : {},
        init: { method: "POST" }
      });
    },

    async getSyncProgress(projectId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/sync-progress`,
        schema: SyncProgressSchema
      });
    },

    async removeSession(projectId, sessionId) {
      await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`,
        schema: OkResponseSchema,
        init: { method: "DELETE" }
      });
    },

    async removeSessions(projectId, sessionIds) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/sessions/remove`,
        schema: SessionDeletionSchema,
        body: { sessionIds }
      });
    },

    async listMembers(projectId) {
      return requestJson({ config, path: `/api/collab/projects/${encodeURIComponent(projectId)}/members`, schema: MembersResponseSchema });
    },

    async joinRequests() {
      return (await requestJson({ config, path: "/api/collab/join-requests", schema: JoinRequestsResponseSchema })).requests;
    },

    async knowledge(projectId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/knowledge`,
        schema: KnowledgeViewSchema
      });
    },

    async addKnowledge(projectId, baseId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/knowledge`,
        schema: KnowledgeViewSchema,
        body: { baseId }
      });
    },

    async removeKnowledge(projectId, baseId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/knowledge/${encodeURIComponent(baseId)}`,
        schema: KnowledgeViewSchema,
        init: { method: "DELETE" }
      });
    },

    async createInvite(projectId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/invite`,
        schema: InviteSchema,
        init: { method: "POST" }
      });
    },

    async setJoinMode(projectId, joinMode) {
      return (await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}`,
        schema: z.object({ joinMode: JoinModeSchema }),
        body: { joinMode },
        init: { method: "PATCH" }
      })).joinMode;
    },

    async approveRequest(projectId, userId) {
      return (await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(userId)}/approve`,
        schema: z.object({ member: MemberSchema }),
        init: { method: "POST" }
      })).member;
    },

    async rejectRequest(projectId, userId) {
      await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(userId)}`,
        schema: OkResponseSchema,
        init: { method: "DELETE" }
      });
    },

    async setMemberRole(projectId, userId, role) {
      return (await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
        schema: z.object({ member: MemberSchema }),
        body: { role },
        init: { method: "PATCH" }
      })).member;
    },

    async removeMember(projectId, userId) {
      await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
        schema: OkResponseSchema,
        init: { method: "DELETE" }
      });
    },

    async leaveProject(projectId) {
      await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/leave`,
        schema: OkResponseSchema,
        init: { method: "POST" }
      });
    },

    async previewInvite(reference) {
      return (await requestJson({
        config,
        path: "/api/collab/invites/preview",
        schema: z.object({ invite: InvitePreviewSchema }),
        body: { reference }
      })).invite;
    },

    async joinProject(reference, directory, nickname) {
      const wanted = nickname?.trim() ?? "";
      return requestJson({
        config,
        path: "/api/collab/invites/join",
        schema: JoinResultSchema,
        body: {
          reference,
          ...(directory ? { directory } : {}),
          ...(wanted ? { nickname: wanted } : {})
        }
      });
    },

    async assistInbox() {
      return requestJson({
        config,
        path: "/api/collab/assist/inbox",
        schema: z.object({ requests: z.array(AssistInboxItemSchema) })
      });
    },

    async assistOutcomes() {
      return (await requestJson({
        config,
        path: "/api/collab/assist/outcomes",
        schema: z.object({ outcomes: z.array(AssistOutcomeSchema) })
      })).outcomes;
    },

    async dismissAssistOutcome(requestId) {
      await requestJson({
        config,
        path: `/api/collab/assist/outcomes/${encodeURIComponent(requestId)}`,
        schema: z.object({ ok: z.boolean() }),
        init: { method: "DELETE" }
      });
    },

    async assistReceiving(projectId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/receiving`,
        schema: AssistReceivingSchema
      });
    },

    async setAssistReceiving(projectId, enabled) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/receiving`,
        schema: AssistReceivingSchema,
        body: { enabled },
        init: { method: "PUT" }
      });
    },

    async assistAgents(projectId, requester) {
      const query = requester ? `?requester=${encodeURIComponent(requester)}` : "";
      const result = await requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/agents${query}`,
        schema: z.object({
          agents: z.array(AssistAgentSchema),
          defaultAgent: z.string().nullish().transform((value) => value ?? null)
        })
      });
      return { agents: result.agents.filter((agent) => agent.available), defaultAgent: result.defaultAgent };
    },

    async assistRequest(requestId, options) {
      // Attachment bodies are excluded by default, since polling every 2 seconds must not carry 2MB each time, and a
      // preview asks for them explicitly once.
      const query = options?.withAttachments ? "?attachments=true" : "";
      return (await requestJson({
        config,
        path: `/api/collab/assist/requests/${encodeURIComponent(requestId)}${query}`,
        schema: z.object({ request: AssistRequestSchema })
      })).request;
    },

    async decideAssist(requestId, decision) {
      return (await requestJson({
        config,
        path: `/api/collab/assist/requests/${encodeURIComponent(requestId)}/decision`,
        schema: z.object({ request: AssistRequestSchema }),
        body: {
          action: decision.action,
          ...(decision.agent ? { agent: decision.agent } : {}),
          ...(decision.scope ? { scope: decision.scope } : {}),
          ...(decision.scope === "timed" && decision.minutes ? { minutes: decision.minutes } : {})
        }
      })).request;
    },

    async noteAssist(requestId, note) {
      await requestJson({
        config,
        path: `/api/collab/assist/requests/${encodeURIComponent(requestId)}/note`,
        schema: OkResponseSchema,
        body: { note }
      });
    },

    async stopAssist(requestId) {
      return (await requestJson({
        config,
        path: `/api/collab/assist/requests/${encodeURIComponent(requestId)}/stop`,
        schema: z.object({ request: AssistRequestSchema }),
        body: {}
      })).request;
    },

    async cancelAssist(requestId) {
      return (await requestJson({
        config,
        path: `/api/collab/assist/requests/${encodeURIComponent(requestId)}/cancel`,
        schema: z.object({ request: AssistRequestSchema }),
        body: {}
      })).request;
    },

    async createAssistRequest(input) {
      return requestJson({
        config,
        path: "/api/collab/assist/requests",
        schema: z.object({ request: AssistRequestSchema, threadId: z.string(), text: z.string() }),
        body: input
      });
    },

    async assistExecutions() {
      const result = await requestJson({
        config,
        path: "/api/collab/assist/executions",
        schema: z.object({ executions: z.array(AssistExecutionSchema) })
      });
      return result.executions;
    },

    async assistGrants(projectId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/grants`,
        schema: z.object({ grants: z.array(AssistGrantSchema) })
      });
    },

    async setAssistGrantAgent(projectId, grantee, agent) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/grants/${encodeURIComponent(grantee)}`,
        schema: z.object({ grants: z.array(AssistGrantSchema) }),
        body: { agent },
        init: { method: "PATCH" }
      });
    },

    async revokeAssistGrant(projectId, grantee) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/grants/${encodeURIComponent(grantee)}`,
        schema: z.object({ grants: z.array(AssistGrantSchema) }),
        init: { method: "DELETE" }
      });
    },

    async assistThreads(projectId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/threads`,
        schema: z.object({
          threads: z.array(AssistThreadSchema),
          open: z.number(),
          retentionDays: z.number(),
          // An old local backend omits both, which counts as no limit to report.
          maxThreads: z.number().nullable().optional().transform((value) => value ?? null),
          prunedAt: z.string().nullable().optional().transform((value) => value ?? null)
        })
      });
    },

    async hideAssistThread(projectId, threadId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/threads/${encodeURIComponent(threadId)}`,
        schema: z.object({ threadId: z.string(), removed: z.enum(["hidden", "deleted"]) }),
        init: { method: "DELETE" }
      });
    },

    async assistThread(projectId, threadId) {
      return requestJson({
        config,
        path: `/api/collab/projects/${encodeURIComponent(projectId)}/assist/threads/${encodeURIComponent(threadId)}`,
        schema: AssistThreadDetailSchema
      });
    },

    async assistTask(chatId) {
      return requestJson({
        config,
        path: `/api/collab/assist/tasks/${encodeURIComponent(chatId)}`,
        schema: AssistTaskViewSchema
      });
    }
  };
}
