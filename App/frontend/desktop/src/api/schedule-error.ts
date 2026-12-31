/** Error envelope shared by model proxy, Engine Host, and the chat renderer. */
export interface AgentErrorEnvelope {
  code: string;
  message: string;
  diagnostic?: string;
  status?: number;
  retryable?: boolean;
  requestId?: string;
}

const DEFAULT_ERROR_CODE = "ENGINE_EXECUTION_FAILED";
const SECURITY_UNAVAILABLE_PATTERN = /(?:^|:\s*)ENGINE_SECURITY_UNAVAILABLE(?=\s*(?::|·|$))/;

/** Converts any transport/runtime failure into the public shape consumed by the chat UI. */
export function normalizeAgentError(value: unknown, fallbackCode = DEFAULT_ERROR_CODE, fallbackMessage = "The engine failed. Try again later."): AgentErrorEnvelope {
  if (isRecord(value)) {
    const nested = isRecord(value.error) ? value.error : undefined;
    const source = nested ?? value;
    // Electron preserves only Error.message. A public envelope in that message
    // must survive both its remote-method prefix and a subsequent Error object.
    const embedded = extractJsonObject(stringValue(source.message) ?? "");
    if (!stringValue(source.code) && embedded && (stringValue(embedded.code) || stringValue(embedded.message))) {
      const parsed = normalizeAgentError(stringValue(source.message)!, fallbackCode, fallbackMessage);
      const status = parsed.status ?? finiteStatus(source.status ?? value.status);
      const requestId = parsed.requestId ?? stringValue(source.requestId ?? value.requestId);
      return { ...parsed,
        ...(status !== undefined ? { status, code: parsed.code === fallbackCode ? `HTTP_${status}` : parsed.code } : {}),
        ...(parsed.retryable === undefined && typeof source.retryable === "boolean" ? { retryable: source.retryable } : {}),
        ...(requestId ? { requestId } : {}) };
    }
    const status = finiteStatus(source.status ?? value.status);
    const sourceError = stringValue(source.error);
    const code = stringValue(source.code)
      ?? (isMachineErrorCode(sourceError) ? sourceError : undefined)
      ?? (SECURITY_UNAVAILABLE_PATTERN.test(stringValue(source.message) ?? stringValue(source.detail) ?? "") ? "ENGINE_SECURITY_UNAVAILABLE" : undefined)
      ?? (status ? `HTTP_${status}` : undefined)
      ?? fallbackCode;
    const message = sanitizeErrorMessage(
      stringValue(source.message)
        ?? stringValue(source.detail)
        ?? (sourceError && sourceError !== code ? sourceError : undefined)
        ?? fallbackMessage,
      fallbackMessage
    );
    return {
      code,
      message,
      ...(stringValue(source.diagnostic) ? { diagnostic: sanitizeErrorMessage(stringValue(source.diagnostic)!, fallbackMessage) } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(typeof source.retryable === "boolean" ? { retryable: source.retryable } : {}),
      ...(stringValue(source.requestId) ? { requestId: stringValue(source.requestId)! } : {})
    };
  }

  if (typeof value === "string") {
    const text = value.trim();
    const embedded = extractJsonObject(text);
    if (embedded) {
      const parsed = normalizeAgentError(embedded, fallbackCode, fallbackMessage);
      const status = parsed.status ?? statusFromText(text);
      if (status === undefined || status === parsed.status) return parsed;
      return {
        ...parsed,
        ...(parsed.code === fallbackCode ? { code: `HTTP_${status}` } : {}),
        status,
      };
    }
    const status = statusFromText(text);
    return {
      code: SECURITY_UNAVAILABLE_PATTERN.test(text) ? "ENGINE_SECURITY_UNAVAILABLE" : status ? `HTTP_${status}` : fallbackCode,
      message: sanitizeErrorMessage(text || fallbackMessage, fallbackMessage),
      ...(status !== undefined ? { status } : {})
    };
  }

  return { code: fallbackCode, message: fallbackMessage };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** API error fields use uppercase identifiers for machine-readable codes. */
function isMachineErrorCode(value: string | undefined): value is string {
  return Boolean(value && /^[A-Z][A-Z0-9_.-]{2,}$/.test(value));
}

function finiteStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function statusFromText(value: string): number | undefined {
  const match = value.match(/(?:status|HTTP)\s*[:=]?\s*(\d{3})/i) ?? value.match(/\b(4\d{2}|5\d{2})\b/);
  return match ? Number(match[1]) : undefined;
}

function extractJsonObject(value: string): Record<string, unknown> | undefined {
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(value.slice(start, end + 1));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeErrorMessage(value: string, fallbackMessage: string): string {
  return value
    .replace(/Bearer\s+[^\s,}]+/gi, "Bearer [REDACTED]")
    .replace(/,?\s*url:\s*\S+/gi, "")
    .trim()
    .slice(0, 2_000) || fallbackMessage;
}
