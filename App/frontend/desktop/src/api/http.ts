import { requestCreditsExhaustedPrompt } from "../app/credits-exhausted-prompt.js";
import { ApiErrorBodySchema, type ApiErrorCode, type RuntimeConfig } from "@memmy/local-api-contracts";
import { userTimeZone } from "../lib/user-time-zone.js";

export interface ParsableSchema<T> {
  parse(value: unknown): T;
}

export interface RequestJsonInput<T> {
  config: RuntimeConfig;
  path: string;
  schema: ParsableSchema<T>;
  init?: RequestInit;
  received?: (response: Response) => void;
  body?: unknown;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode | null;
  readonly requestId: string | null;
  readonly upstreamRequestId: string | null;
  readonly retryAfterSec: number | null;

  constructor(
    message: string,
    status: number,
    code: ApiErrorCode | null = null,
    requestId: string | null = null,
    upstreamRequestId: string | null = null,
    retryAfterSec: number | null = null
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.upstreamRequestId = upstreamRequestId;
    this.retryAfterSec = retryAfterSec;
  }
}

export async function requestJson<T>(input: RequestJsonInput<T>): Promise<T> {
  const headers: Record<string, string> = {
    "x-memmy-local-token": input.config.localToken,
    "x-memmy-time-zone": userTimeZone(input.config.timeZone)
  };
  if (input.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  const response = await fetch(new URL(input.path, input.config.baseUrl), {
    ...input.init,
    method: input.init?.method ?? (input.body === undefined ? "GET" : "POST"),
    headers: {
      ...headers,
      ...input.init?.headers
    },
    body: input.body === undefined ? undefined : JSON.stringify(input.body)
  });

  try { input.received?.(response); } catch { /* Local timing is optional. */ }
  if (!response.ok) {
    const error = await toApiRequestError(response, input.path);
    if (error.code === "CREDIT_INSUFFICIENT") requestCreditsExhaustedPrompt();
    throw error;
  }

  return input.schema.parse(await response.json());
}

async function toApiRequestError(response: Response, path: string): Promise<ApiRequestError> {
  // The local verification API emits Retry-After as integer seconds.
  const header = response.headers.get("retry-after");
  const seconds = header !== null && /^\d+$/.test(header) ? Number(header) : NaN;
  const retryAfterSec = Number.isSafeInteger(seconds) ? seconds : null;
  const rawBody = await readJsonSafely(response);
  const parsedError = ApiErrorBodySchema.safeParse(rawBody);

  if (parsedError.success) {
    return new ApiRequestError(
      parsedError.data.error.message,
      response.status,
      parsedError.data.error.code,
      parsedError.data.error.requestId ?? null,
      parsedError.data.error.upstreamRequestId ?? null,
      retryAfterSec
    );
  }

  if (response.status === 404 && typeof rawBody === "object" && rawBody !== null && "message" in rawBody
    && typeof rawBody.message === "string" && /^Route (GET|POST):.* not found$/i.test(rawBody.message)) {
    return new ApiRequestError(rawBody.message, 404, "not_found", null, null, retryAfterSec);
  }
  return new ApiRequestError(`Request ${path} failed with status ${response.status}`, response.status, null, null, null, retryAfterSec);
}

/**
 * Reads the JSON response body with fault tolerance.
 *
 * @param response The raw fetch response.
 * @returns The JSON object; returns null for non-JSON or empty responses.
 */
async function readJsonSafely(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
