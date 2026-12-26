export const DEFAULT_MEMORY_URL = "http://127.0.0.1:18960";

/** The request header can only shorten the configured ceiling. Zero means expired. */
export function interactiveRetrievalTimeoutMs(
  env: Readonly<Record<string, string | undefined>>,
  header?: string | string[]
): number {
  const raw = env.MEMMY_INTERACTIVE_RETRIEVAL_TIMEOUT_MS?.trim() ?? "";
  const ms = Number(raw);
  // Larger values overflow Node's timer delay and would fire almost immediately.
  const ceiling = /^\d+$/.test(raw) && ms > 0 && ms <= 2_147_483_647 ? ms : 8_000;
  return typeof header === "string" && /^\d{1,10}$/.test(header)
    ? Math.min(Number(header), ceiling) : ceiling;
}

export function sameHttpOrigin(target: string, configured: string): boolean {
  try {
    const url = new URL(target);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === new URL(configured).origin;
  } catch {
    return false;
  }
}

export const MEMORY_CONNECTION_ENV_ALIASES = [
  ["MEMMY_MEMORY_URL", "MEMMY_MEMORY_TOKEN"],
  ["MEMORY_SERVICE_URL", "MEMORY_SERVICE_TOKEN"]
] as const;

/** An environment token belongs to its own URL alias, or to the file origin when that alias has no URL. */
export function resolveMemoryConnection(
  fileEndpoint: string, fileToken: string | undefined, env: Readonly<Record<string, string | undefined>>,
  targetEndpoint?: string,
  aliases: readonly (readonly [string, string])[] = MEMORY_CONNECTION_ENV_ALIASES
): { endpoint: string; token?: string } {
  const endpoint = targetEndpoint || aliases.map(([url]) => env[url]?.trim()).find(Boolean) || fileEndpoint;
  for (const [urlKey, tokenKey] of aliases) {
    const token = env[tokenKey]?.trim();
    if (token && sameHttpOrigin(endpoint, env[urlKey]?.trim() || fileEndpoint)) return { endpoint, token };
  }
  return { endpoint, token: sameHttpOrigin(endpoint, fileEndpoint) ? fileToken?.trim() || undefined : undefined };
}
