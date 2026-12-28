import type { SkillPageTiming } from "../utils/skill-page-timing.js";
/** Runtime context module. */
import type { FastifyReply, FastifyRequest } from "fastify";
import { RETRIEVAL_BUDGET_HEADER, retrievalDeadlineAt } from "../utils/retrieval-budget.js";
import { normalizeTimeZoneOffset } from "../utils/time-zone.js";

/** Contract for runtime context. */
export interface RuntimeContext {
  skillTiming?: SkillPageTiming;
  adapterId: string;
  requestId?: string;
  signal?: AbortSignal;
  retrievalDeadlineAt?: number;
  timeZone?: string;
  userId?: string;
}

/** Builds runtime context from renderer request headers. */
export function runtimeContextFromRequest(request: FastifyRequest, configuredTimeZone?: string): RuntimeContext {
  const header = request.headers["x-memmy-time-zone"];
  const requestTimeZone = Array.isArray(header) ? header[0] : header;
  const timeZone = normalizeTimeZoneOffset(configuredTimeZone?.trim() || requestTimeZone);
  return {
    adapterId: "runtime",
    timeZone
  };
}

/** A disconnected renderer must release its Memory reader subscription too. */
export function cancellableRuntimeContextFromRequest(request: FastifyRequest, reply: FastifyReply, timeZone?: string) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const cleanup = () => {
    request.raw.off("aborted", abort);
    reply.raw.off("close", abort);
  };
  request.raw.once("aborted", abort);
  reply.raw.once("close", abort);
  reply.raw.once("finish", cleanup);
  if (request.raw.aborted || reply.raw.destroyed) abort();
  return { ...runtimeContextFromRequest(request, timeZone), signal: controller.signal };
}

/** Charge gateway parsing and authentication to the same clock used by retries. */
export function retrievalContextFromRequest(request: FastifyRequest, reply: FastifyReply, timeZone?: string): RuntimeContext {
  return {
    ...cancellableRuntimeContextFromRequest(request, reply, timeZone),
    retrievalDeadlineAt: retrievalDeadlineAt(request.headers[RETRIEVAL_BUDGET_HEADER], reply.elapsedTime)
  };
}
