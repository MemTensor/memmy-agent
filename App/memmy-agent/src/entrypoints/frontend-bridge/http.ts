export type HttpLikeResponse = {
  status: number;
  headers: Record<string, string>;
  body: Buffer | string;
};

export function httpResponse(
  body: Buffer | string,
  {
    status = 200,
    contentType = "text/plain; charset=utf-8",
    extraHeaders = {},
  }: {
    status?: number;
    contentType?: string;
    extraHeaders?: Record<string, string>;
  } = {},
): HttpLikeResponse {
  const buffer = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  return {
    status,
    headers: {
      date: new Date().toUTCString(),
      connection: "close",
      "content-length": String(buffer.length),
      "content-type": contentType,
      ...extraHeaders,
    },
    body: buffer,
  };
}

export function httpJsonResponse(
  data: Record<string, any>,
  { status = 200 }: { status?: number } = {},
): HttpLikeResponse {
  return httpResponse(JSON.stringify(data), {
    status,
    contentType: "application/json; charset=utf-8",
  });
}

export function httpError(status: number, message?: string): HttpLikeResponse {
  return httpResponse(message ?? `HTTP ${status}`, { status });
}

export function requestBodyText(request: { body?: Buffer | string }): string {
  if (Buffer.isBuffer(request.body)) return request.body.toString("utf8");
  return typeof request.body === "string" ? request.body : "";
}
