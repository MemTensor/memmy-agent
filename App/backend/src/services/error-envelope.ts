/** Error envelope module. */
import { ZodError } from "zod";
import { ApiErrorCodeSchema, type ApiErrorCode } from "@memmy/local-api-contracts";
import { VerificationRequestError } from "./verification-request-error.js";
import { MemoryLayerError, MemoryLayerNetworkError } from "../adapters/outbound/memory-client/index.js";
import type { FastifyReply, FastifyRequest, RouteHandlerMethod } from "fastify";

export const API_ERROR_CODES = [
  "invalid_argument",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "rate_limited",
  "internal",
  "memory_layer_unavailable",
  "missing_idempotency_key",
  "idempotency_body_mismatch",
  "scan_not_permitted",
  "memory_recall_not_permitted",
  "skill_write_not_permitted",
  "agent_source_unavailable",
  "composio_not_configured",
  "toolkit_unsupported",
  "model_config_changed",
  "config_write_busy",
  "account_model_preset_conflict",
  "CREDIT_INSUFFICIENT",
  "CREDIT_BALANCE_RESERVED",
  "ALREADY_PRO",
  "INVALID_APPLICATION",
  "ACCOUNT_NOT_REGISTERED",
  "BUSINESS_REQUEST_REUSED",
  "LEGACY_QUOTA_RETIRED",
  "PLAN_APPLICATION_NOT_ELIGIBLE",
  "REWARD_NOT_CONFIGURED",
  "CHECKIN_ALREADY_CLAIMED",
  "VERIFY_CODE_INVALID",
  "INVITATION_CODE_INVALID",
  "EXPORT_FAILED",
  "EXPORT_TOO_LARGE",
  "EXPORT_RANGE_TOO_LARGE",
  "USAGE_DATE_RANGE_TOO_LARGE",
  "OAUTH_PROVIDER_UNSUPPORTED",
  "REDIRECT_URI_NOT_ALLOWED",
  "VOUCHER_INVALID",
  "VOUCHER_ALREADY_REDEEMED",
  "VOUCHER_EXPIRED",
  "VOUCHER_EXHAUSTED",
  "VOUCHER_INELIGIBLE",
  "USAGE_FORBIDDEN",
  "USAGE_NOT_FOUND",
  "ASR_FORMAT_UNSUPPORTED",
  "RATE_LIMITED",
  "REWARD_RATE_LIMITED"
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const HTTP_STATUS_BY_CODE: Readonly<Record<ApiErrorCode, number>> = Object.freeze({
  invalid_argument: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
  memory_layer_unavailable: 503,
  memory_starting: 503,
  memory_upgrading: 503,
  memory_scan_upgrade_required: 503,
  missing_idempotency_key: 400,
  idempotency_body_mismatch: 409,
  scan_not_permitted: 403,
  memory_recall_not_permitted: 403,
  skill_write_not_permitted: 403,
  agent_source_unavailable: 409,
  composio_not_configured: 400,
  toolkit_unsupported: 400,
  model_config_changed: 409,
  config_write_busy: 409,
  account_model_preset_conflict: 409,
  CREDIT_INSUFFICIENT: 422,
  CREDIT_BALANCE_RESERVED: 409,
  ALREADY_PRO: 409,
  INVALID_APPLICATION: 400,
  ACCOUNT_NOT_REGISTERED: 401,
  BUSINESS_REQUEST_REUSED: 409,
  LEGACY_QUOTA_RETIRED: 410,
  PLAN_APPLICATION_NOT_ELIGIBLE: 409,
  REWARD_NOT_CONFIGURED: 503,
  CHECKIN_ALREADY_CLAIMED: 409,
  VERIFY_CODE_INVALID: 400,
  INVITATION_CODE_INVALID: 400,
  EXPORT_FAILED: 500,
  EXPORT_TOO_LARGE: 413,
  EXPORT_RANGE_TOO_LARGE: 400,
  USAGE_DATE_RANGE_TOO_LARGE: 400,
  OAUTH_PROVIDER_UNSUPPORTED: 400,
  REDIRECT_URI_NOT_ALLOWED: 400,
  VOUCHER_INVALID: 422,
  VOUCHER_ALREADY_REDEEMED: 409,
  VOUCHER_EXPIRED: 422,
  VOUCHER_EXHAUSTED: 409,
  VOUCHER_INELIGIBLE: 422,
  USAGE_FORBIDDEN: 403,
  USAGE_NOT_FOUND: 404,
  ASR_FORMAT_UNSUPPORTED: 400,
  RATE_LIMITED: 429,
  REWARD_RATE_LIMITED: 429
});

export interface ApiError extends Error {
  code: ApiErrorCode;
  cause?: unknown;
}

interface ErrorEnvelope {
  code: ApiErrorCode;
  status: number;
  message: string;
  retryAfterSec?: number;
  upstreamRequestId?: string;
}

/** Handles with error envelope. */
export function withErrorEnvelope<Reply>(
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<Reply>
): RouteHandlerMethod {
  return async (request, reply) => {
    try {
      return await handler(request, reply);
    } catch (error) {
      const envelope = toErrorEnvelope(error);
      if (envelope.status === 429 && error instanceof Error && "retryAfterSeconds" in error
          && typeof error.retryAfterSeconds === "number" && Number.isFinite(error.retryAfterSeconds) && error.retryAfterSeconds > 0)
        reply.header("Retry-After", Math.ceil(error.retryAfterSeconds));
      return reply.code(envelope.status).send({
        error: {
          code: envelope.code,
          message: envelope.message,
          requestId: extractRequestId(request),
          ...(envelope.upstreamRequestId ? { upstreamRequestId: envelope.upstreamRequestId } : {})
        }
      });
    }
  };
}

/** Handles to error envelope. */
function toErrorEnvelope(error: unknown): ErrorEnvelope {
  if (error instanceof VerificationRequestError) {
    return { code: error.code, status: error.status, message: error.message, retryAfterSec: error.retryAfterSec };
  }
  if (error instanceof ZodError) {
    return {
      code: "invalid_argument",
      status: HTTP_STATUS_BY_CODE.invalid_argument,
      message: error.issues[0]?.message ?? "invalid argument"
    };
  }

  if (error instanceof MemoryLayerError) {
    const code = isApiErrorCode(error.code) ? error.code : "internal";
    return {
      code,
      status: error.status,
      message: error.message,
      ...(error.requestId ? { upstreamRequestId: error.requestId } : {})
    };
  }

  if (error instanceof MemoryLayerNetworkError) {
    return {
      code: "memory_layer_unavailable",
      status: HTTP_STATUS_BY_CODE.memory_layer_unavailable,
      message: error.message
    };
  }

  if (error instanceof Error && hasApiErrorCode(error)) {
    return {
      code: error.code,
      status: HTTP_STATUS_BY_CODE[error.code],
      message: error.message
    };
  }

  if (error instanceof Error) {
    return {
      code: "internal",
      status: HTTP_STATUS_BY_CODE.internal,
      message: error.message
    };
  }

  return {
    code: "internal",
    status: HTTP_STATUS_BY_CODE.internal,
    message: "internal error"
  };
}

/** Handles extract request id. */
function extractRequestId(request: FastifyRequest): string {
  const body = request.body;
  if (body && typeof body === "object" && "requestId" in body) {
    const requestId = (body as { requestId?: unknown }).requestId;
    if (typeof requestId === "string" && requestId.length > 0) {
      return requestId;
    }
  }

  const headerValue = request.headers["x-request-id"] ?? request.headers["x-requestid"];
  const header = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return typeof header === "string" && header.length > 0 ? header : request.id;
}

/** Checks is api error code. */
function isApiErrorCode(code: string): code is ApiErrorCode {
  return (API_ERROR_CODES as readonly string[]).includes(code);
}

/** Checks has api error code. */
function hasApiErrorCode(error: Error): error is ApiError {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && isApiErrorCode(code);
}
