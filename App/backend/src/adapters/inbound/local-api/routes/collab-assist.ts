/**
 * Local API for member assist: the executor side (authorization, execution, records) and the requester side (request
 * cards, waiting for the result).
 *
 * <p>The cloud endpoints are not exposed to the interface and the command line directly: they need account credentials
 * and have to give readable messages at the wrong moment, and all of that happens in {@link CollabAssistService}.
 * This file only validates parameters and forwards them.</p>
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import type { CollabAssistService } from "../../../../services/collab-assist-service.js";
import { withErrorEnvelope } from "../../../../services/error-envelope.js";

export interface RegisterCollabAssistRoutesOptions {
  assist: CollabAssistService;
  authenticateRuntimeToken: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

const ProjectIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,36}$/u, "项目 ID 无效");
const RequestIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,36}$/u, "协助请求 ID 无效");
/** A member can be an account id or a name: the command line uses names and the interface uses ids. */
const MemberSchema = z.string().trim().min(1).max(100);
const AgentSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u, "执行方无效");
const ItemsSchema = z.array(z.string().trim().min(1).max(4_000)).min(1).max(20);
/**
 * Attachments sent along with a request: text and scripts only, transferred inline (no upload endpoint).
 * A single note is not capped again per text/script kind — the widest text kind is applied — and the total size is
 * guarded by the cloud and by the requester side.
 */
const AssistAttachmentSchema = z.object({
  name: z.string().trim().min(1).max(120),
  content: z.string(),
  sha256: z.string().trim().max(128).optional(),
  /** What this file is and how the receiver should use it: written into the executor agent's prompt. */
  note: z.string().trim().max(500).optional()
}).strict();
/** Which session of which agent the requester started from: the machine reads the requester side's record by it. Only a
 * record file path is accepted (the service validates the file name again). */
const RequesterSessionSchema = z.object({
  sourceId: z.enum(["memmy", "deepseek_harness"]),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u, "会话 ID 无效"),
  recordPath: z.string().min(1).max(1024).optional()
}).strict();
const CreateRequestSchema = z.object({
  project: z.string().trim().min(1).max(100),
  member: MemberSchema,
  title: z.string().trim().min(1).max(200),
  reason: z.string().trim().max(2_000).optional(),
  items: ItemsSchema,
  /** Text and scripts sent with the request: at most 8, carrying their content inline. */
  attachments: z.array(AssistAttachmentSchema).max(8).optional(),
  /** Name of the requester's agent: the dialog has to say whose agent is asking. */
  via: z.string().trim().max(40).optional(),
  /** Continuing the same investigation: carries the previous request's id (full or the 6-digit short id). */
  thread: z.string().regex(/^[A-Za-z0-9-]{1,36}$/u).optional(),
  /** Which Memmy task it started in: the result is delivered back to that task. */
  sourceTask: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).optional(),
  requesterSession: RequesterSessionSchema.optional()
}).strict();
const ChatIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u, "任务 ID 无效");
/** A time-limited grant has only four sizes: 30 minutes, 1 hour, 2 hours, 4 hours. */
const GrantMinutesSchema = z.union([z.literal(30), z.literal(60), z.literal(120), z.literal(240)]);
const DecisionSchema = z.object({
  action: z.enum(["allow", "reject"]),
  agent: AgentSchema.optional(),
  scope: z.enum(["once", "timed"]).optional(),
  minutes: GrantMinutesSchema.optional()
}).strict()
  .refine((value) => value.action === "reject" || Boolean(value.agent), "允许时需要指定执行方")
  .refine((value) => value.minutes === undefined || value.scope === "timed", "只有限时授权需要时长");
const GrantAgentSchema = z.object({ agent: AgentSchema }).strict();
const ReceivingSchema = z.object({ enabled: z.boolean() }).strict();
const UserIdQuerySchema = z.object({ requester: z.string().regex(/^[0-9]{1,19}$/u).optional() }).passthrough();
const WaitSchema = z.object({
  timeoutMs: z.number().int().min(1_000).max(16 * 60 * 1000).optional(),
  requesterSession: RequesterSessionSchema.optional()
}).strict();
const StatusSchema = z.object({ requesterSession: RequesterSessionSchema.optional() }).strict();
const NoteSchema = z.object({ note: z.string().trim().min(1).max(2_000) }).strict();
const EndAssistSchema = z.object({
  project: z.string().trim().min(1).max(100),
  member: MemberSchema.optional()
}).strict();

/**
 * Body limit for sending an assist request: the body tops out at 32KB, attachments at 8 and 2MB in total, and with
 * headroom for JSON escaping 4MB is taken. Fastify defaults to 1MiB and this route is not widened on its own, so a
 * request with attachments is rejected with 413 first; the value lines up with the cloud's
 * `MAX_ASSIST_WRITE_REQUEST_BYTES`.
 */
const ASSIST_MAX_REQUEST_BYTES = 4 * 1024 * 1024;

export function registerCollabAssistRoutes(app: FastifyInstance, options: RegisterCollabAssistRoutesOptions): void {
  const guard = { preHandler: options.authenticateRuntimeToken };

  // Executor side: the inbox. The interface polls it every 5 seconds and pops a notice in the top right the first time
  // it has one.
  app.get("/api/collab/assist/inbox", guard, withErrorEnvelope(async (_request, reply) =>
    reply.send(await options.assist.inbox())));

  // Requester side: while a request sent by an external agent has a result the agent has not collected, the interface
  // pops a notice from it; the notice is deleted once shown.
  app.get("/api/collab/assist/outcomes", guard, withErrorEnvelope(async (_request, reply) =>
    reply.send({ outcomes: await options.assist.outcomes() })));
  app.delete<{ Params: { requestId: string } }>("/api/collab/assist/outcomes/:requestId", guard, withErrorEnvelope(async (request, reply) => {
    await options.assist.dismissOutcome(RequestIdSchema.parse((request.params as { requestId: string }).requestId));
    return reply.send({ ok: true });
  }));

  // Requester side: send a request, or continue the same investigation (with thread).
  app.post("/api/collab/assist/requests", { ...guard, bodyLimit: ASSIST_MAX_REQUEST_BYTES }, withErrorEnvelope(async (request, reply) => {
    const input = CreateRequestSchema.parse(request.body ?? {});
    const created = await options.assist.createRequest({
      project: input.project,
      member: input.member,
      title: input.title,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      items: input.items,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.via === undefined ? {} : { via: input.via }),
      ...(input.thread === undefined ? {} : { thread: input.thread }),
      ...(input.sourceTask === undefined ? {} : { sourceTask: input.sourceTask }),
      ...(input.requesterSession === undefined ? {} : { requesterSession: input.requesterSession })
    });
    return reply.send({ request: created.request, threadId: created.threadId, text: created.text, activeGrant: created.activeGrant });
  }));

  // The current status of one request: both the interface refreshing a card and the command line's `assist status` use
  // it. Attachment bodies are left out by default (polled every 2 seconds, up to 2MB a time); only previewing
  // attachments in the interface or writing them to disk before execution asks for them once with `attachments=true`.
  // `1` is accepted too, which is handier when typing the query on the command line.
  app.get<{ Params: { requestId: string } }>("/api/collab/assist/requests/:requestId", guard, withErrorEnvelope(async (request, reply) => {
    const requestId = RequestIdSchema.parse((request.params as { requestId: string }).requestId);
    const query = (request.query ?? {}) as { attachments?: string };
    const withAttachments = query.attachments === "true" || query.attachments === "1";
    return reply.send({ request: await options.assist.requestStatus(requestId, withAttachments ? { withAttachments: true } : {}) });
  }));

  // The command line's `assist status`: a paragraph describing the current status; the first read of a terminal state
  // records that paragraph as what the requester received. The interface refreshes cards through the GET above and not
  // through here, so a read by the interface is not taken for the agent having received the result.
  app.post<{ Params: { requestId: string } }>("/api/collab/assist/requests/:requestId/status", guard, withErrorEnvelope(async (request, reply) => {
    const input = StatusSchema.parse(request.body ?? {});
    return reply.send(await options.assist.agentStatus(
      RequestIdSchema.parse((request.params as { requestId: string }).requestId),
      input.requesterSession === undefined ? {} : { requesterSession: input.requesterSession }
    ));
  }));

  // Requester side waits for the result: when it does not arrive the current status is returned rather than pretending
  // it finished.
  app.post<{ Params: { requestId: string } }>("/api/collab/assist/requests/:requestId/wait", guard, withErrorEnvelope(async (request, reply) => {
    const requestId = RequestIdSchema.parse((request.params as { requestId: string }).requestId);
    const input = WaitSchema.parse(request.body ?? {});
    return reply.send(await options.assist.waitRequest(requestId, {
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.requesterSession === undefined ? {} : { requesterSession: input.requesterSession })
    }));
  }));

  // The executor allows or refuses. Once allowed, execution starts on this machine at once, and the interface need not
  // wait for the next poll.
  app.post<{ Params: { requestId: string } }>("/api/collab/assist/requests/:requestId/decision", guard, withErrorEnvelope(async (request, reply) => {
    const requestId = RequestIdSchema.parse((request.params as { requestId: string }).requestId);
    const input = DecisionSchema.parse(request.body ?? {});
    return reply.send({ request: await options.assist.decide({
      requestId,
      action: input.action,
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.minutes === undefined ? {} : { minutes: input.minutes })
    }) });
  }));

  // The executor stops the current execution: the requester sees who stopped it.
  app.post<{ Params: { requestId: string } }>("/api/collab/assist/requests/:requestId/stop", guard, withErrorEnvelope(async (request, reply) => {
    const requestId = RequestIdSchema.parse((request.params as { requestId: string }).requestId);
    return reply.send({ request: await options.assist.stop(requestId) });
  }));

  // The executor adds a note: it goes to the requester as a progress update.
  app.post<{ Params: { requestId: string } }>("/api/collab/assist/requests/:requestId/note", guard, withErrorEnvelope(async (request, reply) => {
    const requestId = RequestIdSchema.parse((request.params as { requestId: string }).requestId);
    const input = NoteSchema.parse(request.body ?? {});
    await options.assist.addNote(requestId, input.note);
    return reply.send({ ok: true });
  }));

  // The requester withdraws it: only effective for a request that has not started executing.
  app.post<{ Params: { requestId: string } }>("/api/collab/assist/requests/:requestId/cancel", guard, withErrorEnvelope(async (request, reply) => {
    const requestId = RequestIdSchema.parse((request.params as { requestId: string }).requestId);
    return reply.send({ request: await options.assist.cancelRequest(requestId) });
  }));

  // Ends the assist: it ends the person's own time-limited grants for members of this project, and later requests ask
  // them again.
  app.post("/api/collab/assist/end", guard, withErrorEnvelope(async (request, reply) => {
    const input = EndAssistSchema.parse(request.body ?? {});
    return reply.send(await options.assist.endAssist(input));
  }));

  // Executor side: the requests running and queued on this machine; the interface shows each step by it.
  app.get("/api/collab/assist/executions", guard, withErrorEnvelope(async (_request, reply) =>
    reply.send({ executions: options.assist.executions() })));

  // Executor side: the current concurrency (one runs at a time and the rest queue).
  app.get("/api/collab/assist/settings", guard, withErrorEnvelope(async (_request, reply) =>
    reply.send(options.assist.settings())));

  // Whether the person receives assist requests in this project: the switch in project settings. Off by default, and
  // only one's own can be changed.
  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/assist/receiving", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.assist.receiving(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.put<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/assist/receiving", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const input = ReceivingSchema.parse(request.body ?? {});
    return reply.send(await options.assist.setReceiving(projectId, input.enabled));
  }));

  // Candidates for the executor: the agents that can run on this machine, in two groups — used in this project and
  // others — with a default selection. The authorization dialog, the in-task confirmation and the "switch agent" in
  // project settings all use this one; when `requester` is given, the default follows their choice for this requester.
  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/assist/agents", guard, withErrorEnvelope(async (request, reply) => {
    const projectId = ProjectIdSchema.parse((request.params as { projectId: string }).projectId);
    const query = UserIdQuerySchema.parse(request.query ?? {});
    return reply.send(await options.assist.agents(projectId, query.requester));
  }));

  // Time-limited grants: project settings lists the remaining time, switches the executing agent and ends a grant.
  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/assist/grants", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.assist.grants(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  app.patch<{ Params: { projectId: string; grantee: string } }>("/api/collab/projects/:projectId/assist/grants/:grantee", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; grantee: string };
    const input = GrantAgentSchema.parse(request.body ?? {});
    return reply.send(await options.assist.setGrantAgent({
      projectId: ProjectIdSchema.parse(params.projectId),
      grantee: MemberSchema.parse(params.grantee),
      agent: input.agent
    }));
  }));

  app.delete<{ Params: { projectId: string; grantee: string } }>("/api/collab/projects/:projectId/assist/grants/:grantee", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; grantee: string };
    return reply.send(await options.assist.revokeGrant({
      projectId: ProjectIdSchema.parse(params.projectId),
      grantee: MemberSchema.parse(params.grantee)
    }));
  }));

  // Assists in the project: investigations the person is requester or executor of, one line per investigation, kept for
  // 30 days. The assist entries on the board use it.
  app.get<{ Params: { projectId: string } }>("/api/collab/projects/:projectId/assist/threads", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.assist.threads(ProjectIdSchema.parse((request.params as { projectId: string }).projectId)))));

  // Opens one assist: the prompt of each request, the execution process, the reply and what the requester received;
  // only the requester and the executor can read it.
  app.get<{ Params: { projectId: string; threadId: string } }>("/api/collab/projects/:projectId/assist/threads/:threadId", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; threadId: string };
    return reply.send(await options.assist.thread(ProjectIdSchema.parse(params.projectId), RequestIdSchema.parse(params.threadId)));
  }));

  // Removes a finished assist from the person's own list: hidden only for oneself, and deleted in the cloud once both
  // sides have removed it. Owners and admins cannot delete someone else's assist.
  app.delete<{ Params: { projectId: string; threadId: string } }>("/api/collab/projects/:projectId/assist/threads/:threadId", guard, withErrorEnvelope(async (request, reply) => {
    const params = request.params as { projectId: string; threadId: string };
    return reply.send(await options.assist.hideThread(ProjectIdSchema.parse(params.projectId), RequestIdSchema.parse(params.threadId)));
  }));

  // The assist on one Memmy task: either it is an assist this person executes, or a request was sent from inside it.
  // The task page shows the assist row and cards by this.
  app.get<{ Params: { chatId: string } }>("/api/collab/assist/tasks/:chatId", guard, withErrorEnvelope(async (request, reply) =>
    reply.send(await options.assist.taskAssist(ChatIdSchema.parse((request.params as { chatId: string }).chatId)))));
}