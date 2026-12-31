/** Only pass error metadata here, never chat messages, tool arguments or attachments. */
export function errorDiagnostics(error: {
  message: string;
  code?: string | null;
  status?: number;
  requestId?: string;
  occurredAt?: string | number | null;
}): string {
  const fields = [
    error.code && `Code: ${error.code}`,
    error.status !== undefined && `HTTP: ${error.status}`,
    error.requestId && `Request: ${error.requestId}`,
    error.occurredAt != null && `Time: ${error.occurredAt}`,
    error.message
  ].filter(Boolean).join("\n");
  return redactErrorDiagnostics(fields);
}

export function redactErrorDiagnostics(value: string): string {
  return value
    // Payloads may contain document text; omit the entire tail rather than guess its boundaries.
    .replace(/\b(?:request[_ -]?(?:body|payload)|response[_ -]?(?:body|payload)|body|payload|messages|prompt|content|attachments|file[_ -]?content|document[_ -]?content)["']?\s*[:=][\s\S]*/gi, "[REDACTED CONTENT]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,"'}]+/gi, "[REDACTED AUTH]")
    .replace(/\b(?:cookie|set-cookie)["']?\s*[:=][^\r\n]*/gi, "[REDACTED COOKIE]")
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|password|secret)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;}]+)/gi, "$1=[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
      try { return `${new URL(url).origin}/[REDACTED_PATH]`; }
      catch { return "[REDACTED URL]"; }
    })
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, "[REDACTED TOKEN]")
    .replace(/(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[^\s/\\]+/gi, "[USER]")
    .slice(0, 4_000);
}
