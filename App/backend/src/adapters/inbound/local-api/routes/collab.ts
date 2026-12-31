/** Online project routes: projects, associated sessions, and references from other agents. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { MAX_COLLAB_INSTRUCTIONS_CHARS } from "@memmy/local-api-contracts";
import { CollabError, sinceWindowMs, type CollabService, type DemoEndReason,
  type ExplicitSessionLink } from "../../../../services/collab-service.js";
import type { CollabAgentAccessService } from "../../../../services/collab-agent-access-service.js";
import { connectCollabAgent, removeCollabAgent } from "../../../../services/collab-added-agents.js";
import { withErrorEnvelope } from "../../../../services/error-envelope.js";

export interface RegisterCollabRoutesOptions {
  collab: CollabService;
  /** The "use collaboration projects in other agents" grant: the settings page and the authorization dialog read and
   * write it. */
  agentAccess?: CollabAgentAccessService;
  authenticateRuntimeToken: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  registerLinkedSession?: (session: ExplicitSessionLink) => Promise<void>;
  recallProjectKnowledge?: (query: string, projectId: string) => Promise<{ enabled: boolean; evidence: unknown[]; projectOnly?: boolean }>;
}

const ProjectIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,36}$/u, "项目 ID 无效");
/** Knowledge base ids are UUIDs, using the same character set as project ids. */
const BaseIdSchema = ProjectIdSchema;
const KnowledgeLinkSchema = z.object({ baseId: BaseIdSchema }).strict();
const CreateProjectSchema = z.object({
  name: z.string().trim().min(1, "请填写项目名称").max(20, "项目名称不超过 20 个字"),
  /** The folder the person picked for the project's tasks; a managed folder is used when absent. */
  directory: z.string().trim().min(1).max(4_000).optional(),
  /**
   * The guide's demo: only carried when the desktop app thinks this is the person's first shared project. Whether the
   * demo really runs is decided by the cloud; when it cannot, the project is just created as usual.
   */
  demo: z.boolean().optional(),
  /**
   * The local project that started this sharing: sharing the same local project again reuses its existing online
   * project, and the cloud deduplicates by it. Older clients do not send this field and behave as before.
   */
  localProjectId: z.string().trim().min(1).max(200).optional()
}).strict();
/** The demo's heartbeat and end: the step is only for diagnosis, and the end reason takes the agreed values. */
const DemoHeartbeatSchema = z.object({ step: z.enum(["1", "2", "3", "finish"]) }).strict();
const DemoEndSchema = z.object({ reason: z.enum(["finished", "exited", "skipped", "left"]) }).strict();
const BindProjectSchema = z.object({ localProjectId: z.string().min(1).max(200) }).strict();
const WorkingDirectorySchema = z.object({
  /** Names the managed folder after the project instead of its generated id. */
  name: z.string().trim().min(1).max(200).optional(),
  directory: z.string().trim().min(1).max(4_000).optional()
}).strict();
const SyncSchema = z.object({
  tasks: z.boolean().optional(),
  /** With `tasks`: only this project, which is what a board opening needs. */
  projectId: ProjectIdSchema.optional()
}).strict();
const SessionListSchema = z.object({
  q: z.string().max(200).optional(),
  member: z.enum(["me", "others"]).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  /** Members in one window; the board asks for 50 first and 10 more per click. */
  members: z.coerce.number().int().min(1).max(1_000).optional(),
  /** Rows per member in that window. */
  perMember: z.coerce.number().int().min(1).max(100).optional(),
  /** Members already loaded, so the next ask starts past them. */
  offsetMembers: z.coerce.number().int().min(0).max(10_000).optional(),
  /** One member's own section. */
  // The account id arrives as a string: a snowflake id exceeds the safe integer range, so a number would lose
  // digits and be rejected by int().
  memberId: z.string().regex(/^[1-9][0-9]{0,18}$/u).optional(),
  /** The project's most recent N sessions in one flat list, for callers that need an ordered list rather than sections. */
  recent: z.coerce.number().int().min(1).max(500).optional()
});
const CandidatesSchema = z.object({
  projectId: ProjectIdSchema,
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional()
});
const SourceIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u);
/** A user-added agent's sourceId looks like `added-qoder-82ef827e`, using the same characters as built-in sources. */
const AgentSourceSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,40}$/u, "Agent ID 无效");
const AgentAccessSchema = z.object({ granted: z.boolean() }).strict();
const AgentAccessInstallSchema = z.object({ sourceIds: z.array(AgentSourceSchema).max(100).optional() }).strict();
const AgentEnabledSchema = z.object({ enabled: z.boolean() }).strict();
const ConversationIdSchema = z.string().min(1).max(200);
const LinksSchema = z.object({
  groups: z.array(z.object({
    sourceId: SourceIdSchema,
    groupId: z.string().min(1).max(1_000),
    excluded: z.array(ConversationIdSchema).max(500)
  }).strict()).max(100),
  sessions: z.array(z.object({ sourceId: SourceIdSchema, conversationId: ConversationIdSchema }).strict()).max(500)
}).strict();
const LocalSessionsSchema = z.object({
  query: z.string().max(200).optional(),
  sourceIds: z.array(z.string().max(32)).max(20).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  fresh: z.boolean().optional()
}).strict();
const SearchSchema = z.object({
  q: z.string().max(200).optional(),
  sourceId: SourceIdSchema.optional(),
  conversationId: ConversationIdSchema.optional(),
  member: z.string().max(100).optional(),
  project: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
  since: z.string().max(10).optional()
    .refine((value) => value === undefined || sinceWindowMs(value) !== null, "--since 的写法如 7d、24h 或 2w")
}).refine((value) => Boolean(value.sourceId) === Boolean(value.conversationId), "会话身份不完整");
const TurnNumberSchema = z.number().int().min(1).max(100_000);
/** What `sessions read` prints inline; the CLI always sends one, the @ menu never does. */
const ReadViewSchema = z.object({
  turns: z.object({ from: TurnNumberSchema, to: TurnNumberSchema }).strict().optional(),
  around: TurnNumberSchema.optional(),
  find: z.string().trim().min(1).max(500).optional(),
  all: z.boolean().optional()
}).strict().refine((view) => Object.keys(view).length <= 1, "只能指定一种读取范围");
const ReadSchema = z.object({ reference: z.string().trim().min(1).max(2_000), view: ReadViewSchema.optional() }).strict();
const ConnectAgentSchema = z.object({
  name: z.string().trim().min(1).max(40),
  /** The skill directory the user filled in; when left empty the add task looks it up itself rather than guessing here. */
  skillDirectory: z.string().trim().min(1).max(4_000)
}).strict();
const RemoveAgentSchema = z.object({ name: z.string().trim().min(1).max(40) }).strict();
/** Adds the current local task. The project name is optional so a partial name can be answered with the next command. */
const AddSessionSchema = z.object({
  project: z.string().trim().min(1).max(100).optional(),
  cwd: z.string().trim().min(1).max(4_000).optional(),
  hint: z.string().trim().min(1).max(500).optional(),
  /** Set together: the conversation the command is running inside. */
  sourceId: SourceIdSchema.optional(),
  conversationId: ConversationIdSchema.optional(),
  /** The task a user-added agent hands over: every turn, with the source agent's name and title. */
  submission: z.object({
    agentName: z.string().trim().min(1).max(40),
    title: z.string().trim().min(1).max(200),
    turns: z.array(z.object({
      question: z.string().trim().min(1).max(8_000),
      reply: z.string().trim().min(1).max(20_000),
      at: z.string().trim().min(1).max(40).optional()
    }).strict()).min(1).max(500),
    /** The record file the agent names explicitly; without it Memmy searches that agent's config directory for the text. */
    sourcePath: z.string().trim().min(1).max(4_000).optional()
  }).strict().optional()
}).strict();
const SearchKnowledgeSchema = z.object({
  query: z.string().trim().min(1).max(8000),
  project: z.string().trim().min(1).max(100).optional(),
  sourceId: SourceIdSchema.optional(),
  conversationId: ConversationIdSchema.optional()
}).strict().refine((value) => Boolean(value.sourceId) === Boolean(value.conversationId), "会话身份不完整");
const RenameProjectSchema = z.object({
  name: z.string().trim().min(1, "请填写项目名称").max(20, "项目名称不超过 20 个字")
}).strict();
const InstructionsSchema = z.object({
  instructions: z.string().max(MAX_COLLAB_INSTRUCTIONS_CHARS * 4),
  /** The local project directory the board brings along: it only records which collaboration project this directory
   * belongs to, and is not the key for the guidelines. */
  directory: z.string().trim().min(1).max(4_096)
    .refine((value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value), "项目目录需为绝对路径")
    .optional()
}).strict();
const ProjectTasksSchema = z.object({
  /** Selected Memmy tasks. The mode determines whether members may read the transcript. */
  included: z.array(ConversationIdSchema).max(500),
  /** New clients may choose whether selected tasks expose full transcripts or only project memory. */
  shareMode: z.enum(["project_info", "full_task"]).optional()
}).strict();
/** The switch uses the saved project preference when no mode was specified. */
const TaskSharingSchema = z.object({
  shared: z.boolean(),
  shareMode: z.enum(["project_info", "full_task"]).optional()
}).strict();
/** Opens or closes this task's sharing with `memmy-project session share` inside a Memmy task. */
const ShareCurrentTaskSchema = z.object({
  conversationId: ConversationIdSchema,
  shared: z.boolean(),
  project: z.string().trim().min(1).max(100).optional()
}).strict();
/**
 * Cloud account IDs are numeric snowflake ids, 19 digits for accounts created by the assignment strategy (`agent_user.id`).
 * The upper bound matches a signed 64-bit column, so real accounts are never rejected by this local check.
 */
const UserIdSchema = z.string().regex(/^[0-9]{1,19}$/u, "成员 ID 无效");
const UpdateProjectSchema = z.object({ joinMode: z.enum(["direct", "approval"]) }).strict();
/** No one is made owner here: there is no ownership transfer. */
const MemberRoleSchema = z.object({ role: z.enum(["admin", "member"]) }).strict();
/** The pasted link, or the whole copied invite text. */
const InviteReferenceSchema = z.string().trim().min(1, "请粘贴邀请链接").max(2_000);
const PreviewInviteSchema = z.object({ reference: InviteReferenceSchema }).strict();
const JoinSchema = z.object({
  reference: InviteReferenceSchema,
  /** The folder the person picked for the project's tasks; a managed folder is used when absent. */
  directory: z.string().trim().min(1).max(4_000).optional(),
  /**
   * The nickname optionally changed while joining: leaving it out keeps the account's own name. When filled in it has to
   * be unique among this project's members, which the cloud decides; only the length is capped here.
   */
  nickname: z.string().trim().max(32, "昵称不超过 32 个字").optional()
}).strict();

export function registerCollabRoutes(app: FastifyInstance, options: RegisterCollabRoutesOptions): void {
  const guard = { preHandler: options.authenticateRuntimeToken };

  app.get("/api/collab/projects", guard, withErrorEnvelope(async (_request, reply) =>
    reply.send(await options.collab.listProjects())));

  // Agents added on this computer, read from its own file: the board names their tasks with these names,
  // and the cloud only knows the generated source id.
  app.get("/api/collab/agents", guard, withErrorEnvelope(async (_request, reply) =>
    reply.send({ agents: await options.collab.listAddedAgents() })));

  // Join requests waiting for the person's own review, given across projects at once: the inviter's Memmy polls it and
  // pops a dialog on screen.
  app.get("/api/collab/join-requests", guard, withErrorEnvelope(async (_request, reply) =>
    reply.send({ requests: await options.collab.joinRequests() })));

  app.post("/api/collab/projects", guard, withErrorEnvelope(async (request, reply) => {
    const input = CreateProjectSchema.parse(request.body ?? {});
    return reply.send(await options.collab.createProject(
      input.name,
      input.directory,
      input.demo === undefined && input.localProjectId === undefined
        ? undefined
        : { demo: input.demo, localProjectId: input.localProjectId }
    ));
  }));

  // The guide's demo: a heartbeat every 30 seconds while it runs, plus one immediately when the step changes; at the
  // end it asks the cloud to remove the demo member from the project.
  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/demo/heartbeat", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = DemoHeartbeatSchema.parse(request.body ?? {});
    return reply.send(await options.collab.demoHeartbeat(projectId, input.step));
  }));

  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/demo/end", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = DemoEndSchema.parse(request.body ?? {});
    return reply.send(await options.collab.demoEnd(projectId, input.reason as DemoEndReason));
  }));

  // Projects created before binding existed, and tasks that lost their local project, get one on demand.
  // The board polls this while an association runs, so sessions appear as they are uploaded.
  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/sync-progress", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.getSyncProgress(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/working-directory", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = WorkingDirectorySchema.parse(request.body ?? {});
    return reply.send(await options.collab.ensureWorkingDirectory(projectId, input.name, input.directory));
  }));

  app.put<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/binding", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = BindProjectSchema.parse(request.body ?? {});
    return reply.send(await options.collab.bindLocalProject(projectId, input.localProjectId));
  }));

  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/sessions", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = SessionListSchema.parse(request.query ?? {});
    return reply.send(await options.collab.listSessions(projectId, {
      ...(input.q === undefined ? {} : { query: input.q }),
      ...(input.member === undefined ? {} : { member: input.member }),
      ...(input.offset === undefined ? {} : { offset: input.offset }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.members === undefined ? {} : { members: input.members }),
      ...(input.perMember === undefined ? {} : { perMember: input.perMember }),
      ...(input.offsetMembers === undefined ? {} : { offsetMembers: input.offsetMembers }),
      ...(input.memberId === undefined ? {} : { memberId: input.memberId }),
      ...(input.recent === undefined ? {} : { recent: input.recent })
    }));
  }));

  // The board's session reader and the @ menu both read one session without downloading a file.
  app.get<{ Params: { sessionId: string } }>("/api/collab/sessions/:sessionId", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.readSessionDetail(ProjectIdSchema.parse((request.params as { sessionId: string }).sessionId)))));

  // The @ menu offers sessions of the project the task belongs to; a reference never leaves that project.
  app.get("/api/collab/sessions/candidates", guard, withErrorEnvelope(async (request, reply) => {
    const input = CandidatesSchema.parse(request.query ?? {});
    return reply.send(await options.collab.candidateSessions(input.projectId, {
      ...(input.q === undefined ? {} : { query: input.q }),
      ...(input.limit === undefined ? {} : { limit: input.limit })
    }));
  }));

  // Sharing a project uploads the Memmy sessions chosen here; the rest stay on this computer.
  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/tasks", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.listProjectTasks(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.put<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/tasks", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = ProjectTasksSchema.parse(request.body ?? {});
    return reply.send(await options.collab.saveProjectTasks(projectId, input.included, input.shareMode));
  }));

  // The sharing switch of one Memmy task: with no record it counts as unshared, only opening it uploads, and closing it
  // deletes the cloud copy. The desktop app defaults to on when a task is created in a shared project, and calls this
  // when the session is established to write it.
  app.get<{ Params: { projectId: string; conversationId: string } }>("/api/collab/projects/:projectId/tasks/:conversationId/sharing", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; conversationId: string };
    return reply.send(await options.collab.getTaskSharing(
      ProjectIdSchema.parse(params.projectId),
      ConversationIdSchema.parse(params.conversationId)
    ));
  }));

  app.put<{ Params: { projectId: string; conversationId: string } }>("/api/collab/projects/:projectId/tasks/:conversationId/sharing", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; conversationId: string };
    const input = TaskSharingSchema.parse(request.body ?? {});
    return reply.send(await options.collab.setTaskSharing(
      ProjectIdSchema.parse(params.projectId),
      ConversationIdSchema.parse(params.conversationId),
      input.shared,
      input.shareMode
    ));
  }));

  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/links", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.getLinks(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.put<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/links", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = LinksSchema.parse(request.body ?? {});
    return reply.send(await options.collab.saveLinks(projectId, input));
  }));

  app.delete<{ Params: { projectId: string } }>("/api/collab/projects/:projectId", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.deleteProject(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  // One PATCH per project: `name` renames it for every member (owner only, enforced by the cloud), `joinMode` says
  // how a link lets people in. Members, invite links, join requests and roles live below.
  app.patch<{ Params: { projectId: string } }>("/api/collab/projects/:projectId", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const body = request.body ?? {};
    if (typeof (body as { name?: unknown }).name === "string") {
      const input = RenameProjectSchema.parse(body);
      return reply.send(await options.collab.renameProject(projectId, input.name));
    }
    // The project guidelines are edited by the owner and admins (the cloud decides permissions); the backend caches the
    // content into the collaboration side's own file, so the project's tasks follow the new guidelines from then on.
    if (typeof (body as { instructions?: unknown }).instructions === "string") {
      const input = InstructionsSchema.parse(body);
      return reply.send(await options.collab.updateInstructions(projectId, input.instructions, input.directory));
    }
    const input = UpdateProjectSchema.parse(body);
    return reply.send(await options.collab.setJoinMode(projectId, input.joinMode));
  }));

  // Knowledge bases linked to the project: linking is open to every member of the project, and unlinking is decided by
  // the cloud (the linker themselves, or the owner and admins).
  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/knowledge", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.knowledge(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/knowledge", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = KnowledgeLinkSchema.parse(request.body ?? {});
    return reply.send(await options.collab.addKnowledge(projectId, input.baseId));
  }));

  app.delete<{ Params: { projectId: string; baseId: string } }>("/api/collab/projects/:projectId/knowledge/:baseId", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; baseId: string };
    return reply.send(await options.collab.removeKnowledge(
      ProjectIdSchema.parse(params.projectId),
      BaseIdSchema.parse(params.baseId)
    ));
  }));

  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/members", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.listMembers(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/invite", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.createInvite(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/leave", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.leaveProject(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  // Opening a board makes sure the project has a project memory space: one created before this existed has none, and
  // the cloud builds it in the background. Nothing here waits for that.
  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/memory-space/ensure", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.collab.ensureMemorySpace(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.post<{ Params: { projectId: string; userId: string } }>("/api/collab/projects/:projectId/requests/:userId/approve", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; userId: string };
    return reply.send(await options.collab.approveRequest(ProjectIdSchema.parse(params.projectId), UserIdSchema.parse(params.userId)));
  }));

  app.delete<{ Params: { projectId: string; userId: string } }>("/api/collab/projects/:projectId/requests/:userId", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; userId: string };
    return reply.send(await options.collab.rejectRequest(ProjectIdSchema.parse(params.projectId), UserIdSchema.parse(params.userId)));
  }));

  app.patch<{ Params: { projectId: string; userId: string } }>("/api/collab/projects/:projectId/members/:userId", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; userId: string };
    const input = MemberRoleSchema.parse(request.body ?? {});
    return reply.send(await options.collab.setMemberRole(ProjectIdSchema.parse(params.projectId), UserIdSchema.parse(params.userId), input.role));
  }));

  app.delete<{ Params: { projectId: string; userId: string } }>("/api/collab/projects/:projectId/members/:userId", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; userId: string };
    return reply.send(await options.collab.removeMember(ProjectIdSchema.parse(params.projectId), UserIdSchema.parse(params.userId)));
  }));

  // Joining starts from a pasted link: preview what it opens, then join or apply.
  app.post("/api/collab/invites/preview", guard, withErrorEnvelope(async (request, reply) => {
    const input = PreviewInviteSchema.parse(request.body ?? {});
    return reply.send(await options.collab.previewInvite(input.reference));
  }));

  app.post("/api/collab/invites/join", guard, withErrorEnvelope(async (request, reply) => {
    const input = JoinSchema.parse(request.body ?? {});
    return reply.send(await options.collab.joinProject(input.reference, input.directory, input.nickname));
  }));

  app.delete<{ Params: { projectId: string; sessionId: string } }>("/api/collab/projects/:projectId/sessions/:sessionId", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; sessionId: string };
    return reply.send(await options.collab.removeSession(ProjectIdSchema.parse(params.projectId), ProjectIdSchema.parse(params.sessionId)));
  }));

  app.post<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/sessions/remove", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const { sessionIds } = z.object({ sessionIds: z.array(ProjectIdSchema).min(1) }).strict().parse(request.body);
    return reply.send(await options.collab.removeSessions(projectId, sessionIds));
  }));

  // Opening a board syncs first, so a task finished a moment ago is already in its project's session list.
  // `tasks` keeps it to Memmy's own tasks, which needs no agent scan and returns in milliseconds.
  app.post("/api/collab/sync", guard, withErrorEnvelope(async (request, reply) => {
    const input = SyncSchema.parse(request.body ?? {});
    return reply.send(input.tasks
      ? await options.collab.syncProjectTasks(input.projectId)
      : await options.collab.syncLinkedSessions());
  }));

  app.post("/api/collab/local-sessions", guard, withErrorEnvelope(async (request, reply) => {
    const input = LocalSessionsSchema.parse(request.body ?? {});
    return reply.send(await options.collab.listLocalSessions(input));
  }));

  // The "use collaboration projects in other agents" grant: the settings page, the authorization dialog and the board's
  // prompt all read and write this state.
  app.get("/api/collab/agent-access", guard, withErrorEnvelope(async (_request, reply) => {
    if (!options.agentAccess) throw new CollabError("not_found", "这个版本不支持协作项目授权");
    return reply.send(await options.agentAccess.view());
  }));

  app.put("/api/collab/agent-access", guard, withErrorEnvelope(async (request, reply) => {
    if (!options.agentAccess) throw new CollabError("not_found", "这个版本不支持协作项目授权");
    const input = AgentAccessSchema.parse(request.body ?? {});
    const result = await options.agentAccess.setGranted(input.granted);
    // The state and the per-agent install results sit flat in one response: the interface gets both at once, and failed
    // ones can be retried.
    return reply.send({ ...result.view, results: result.results });
  }));

  // Reinstall when the grant exists but the install did not happen (the agent was absent at the time, or the install
  // failed); only the named ones can be installed.
  app.post("/api/collab/agent-access/install", guard, withErrorEnvelope(async (request, reply) => {
    if (!options.agentAccess) throw new CollabError("not_found", "这个版本不支持协作项目授权");
    const input = AgentAccessInstallSchema.parse(request.body ?? {});
    const result = await options.agentAccess.install(input.sourceIds);
    return reply.send({ ...result.view, results: result.results });
  }));

  // Records that the person has already been asked once in the project: choosing "not now" counts too, and after that
  // nothing asks again.
  app.post("/api/collab/agent-access/asked", guard, withErrorEnvelope(async (_request, reply) => {
    if (!options.agentAccess) throw new CollabError("not_found", "这个版本不支持协作项目授权");
    await options.agentAccess.markAsked();
    return reply.send(await options.agentAccess.view());
  }));

  // The per-item switches in settings: off stops reading and uninstalls the component; on installs it back when the
  // grant is there.
  app.put<{ Params: { sourceId: string } }>("/api/collab/agent-access/agents/:sourceId", guard, withErrorEnvelope(async (request, reply) => {
    if (!options.agentAccess) throw new CollabError("not_found", "这个版本不支持协作项目授权");
    const input = AgentEnabledSchema.parse(request.body ?? {});
    const result = await options.agentAccess.setAgentEnabled(
      AgentSourceSchema.parse((request.params as { sourceId: string }).sourceId),
      input.enabled
    );
    return reply.send({ ...result.view, results: result.results });
  }));

  app.get("/api/collab/sessions/search", guard, withErrorEnvelope(async (request, reply) => {
    const input = SearchSchema.parse(request.query ?? {});
    return reply.send(await options.collab.searchSessions({
      ...(input.sourceId && input.conversationId ? { session: { sourceId: input.sourceId, conversationId: input.conversationId } } : {}),
      ...(input.q === undefined ? {} : { query: input.q }),
      ...(input.member === undefined ? {} : { member: input.member }),
      ...(input.project === undefined ? {} : { project: input.project }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.since === undefined ? {} : { since: input.since, sinceMs: sinceWindowMs(input.since) ?? undefined })
    }));
  }));

  app.post("/api/collab/sessions/read", guard, withErrorEnvelope(async (request, reply) => {
    const input = ReadSchema.parse(request.body ?? {});
    return reply.send(await options.collab.readSession(input.reference, input.view));
  }));

  app.post("/api/collab/knowledge/search", guard, withErrorEnvelope(async (request, reply) => {
    const input = SearchKnowledgeSchema.parse(request.body ?? {});
    if (!options.recallProjectKnowledge) throw new CollabError("internal", "知识库服务未就绪");
    // With a project named the lookup goes by membership and does not care whether this session has sharing on; without
    // one it relies on the session's ownership to find the project.
    if (!input.project && (!input.sourceId || !input.conversationId)) {
      throw new CollabError("invalid_argument", "无法识别当前会话，请用 --project 指定项目名称");
    }
    const matches = input.project
      ? matchProject((await options.collab.listProjects()).projects, input.project)
      : await options.collab.projectsForAgentSession(input.sourceId!, input.conversationId!);
    if (!matches.length) throw new CollabError("not_found", missingProjectMessage(input.project));
    if (matches.length > 1) {
      // The two kinds of ambiguity differ: a named one hit duplicate names (only an id can separate them), while an
      // unnamed one means the session links several projects.
      const list = matches.map((project) => `${project.name} #${project.id.slice(0, 8)}`).join("、");
      throw new CollabError(
        "conflict",
        input.project
          ? `有多个项目叫「${input.project}」，请用 id 指定：${list}`
          : `当前会话关联多个项目，请用 --project 指定：${list}`
      );
    }
    const project = matches[0]!;
    const result = await options.recallProjectKnowledge(input.query, project.id);
    return reply.send({ project: { id: project.id, name: project.name }, ...result });
  }));

  // Adds an agent of the user's own: it only installs memmy-project into its skill directory, and the reply is the text
  // `memmy-project agent connect` prints.
  app.post("/api/collab/agents/connect", guard, withErrorEnvelope(async (request, reply) => {
    const input = ConnectAgentSchema.parse(request.body ?? {});
    try {
      const result = await connectCollabAgent({
        name: input.name,
        skillDirectory: input.skillDirectory
      });
      return reply.send({ text: result.text, sourceId: result.sourceId });
    } catch (error) {
      const message = error instanceof Error ? error.message : "没有添加这个 Agent。";
      return reply.send({ text: message });
    }
  }));

  app.post("/api/collab/agents/remove", guard, withErrorEnvelope(async (request, reply) => {
    const input = RemoveAgentSchema.parse(request.body ?? {});
    return reply.send({ text: await removeCollabAgent(input.name) });
  }));

  app.post("/api/collab/sessions/add", guard, withErrorEnvelope(async (request, reply) => {
    const input = AddSessionSchema.parse(request.body ?? {});
    const { linkedSession, ...result } = await options.collab.addCurrentSession({
      ...(input.project === undefined ? {} : { project: input.project }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.hint === undefined ? {} : { hint: input.hint }),
      ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }),
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      ...(input.submission === undefined ? {} : { submission: input.submission })
    });
    if (linkedSession && options.registerLinkedSession) {
      try {
        await options.registerLinkedSession(linkedSession);
      } catch (error) {
        request.log.warn(error, "Failed to register linked session for project memory");
        return reply.send({ ...result, text: `${result.text}\n项目记忆同步未启动，可重试同一条关联命令。` });
      }
    }
    return reply.send(result);
  }));

  // One Memmy task shares or stops sharing itself with its own project. The reply is the text `session share` prints.
  app.post("/api/collab/sessions/share", guard, withErrorEnvelope(async (request, reply) => {
    const input = ShareCurrentTaskSchema.parse(request.body ?? {});
    return reply.send(await options.collab.shareCurrentTask({
      conversationId: input.conversationId,
      shared: input.shared,
      ...(input.project === undefined ? {} : { project: input.project })
    }));
  }));
}

/** Why a knowledge search found no project: no project was named, or the named one is not linked to this session. */
/**
 * Finds a project by the value of --project: an id first (short prefixes included), then an exact name, and only then a
 * prefix attempt. Projects sharing a name can only be told apart by id, so id matches come before name matches.
 */
function matchProject<T extends { id: string; name: string }>(projects: readonly T[], want: string): T[] {
  const value = want.trim();
  if (!value) return [...projects];
  const byId = projects.filter((project) => project.id === value);
  if (byId.length) return byId;
  const byName = projects.filter((project) => project.name === value);
  if (byName.length) return byName;
  return projects.filter((project) => project.id.startsWith(value));
}

function missingProjectMessage(project: string | undefined): string {
  if (project) return `没有名为「${project}」的协作项目，或你不是它的成员`;
  return "当前会话没有关联任何协作项目，检索不到项目知识库；可以用 --project 指定项目，或先用 memmy-project session add 把当前任务加入项目。";
}
