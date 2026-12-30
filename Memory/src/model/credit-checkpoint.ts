import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

interface Steps {
  read: (key: string) => unknown;
  save: (key: string, value: unknown) => void;
  occurrences: Map<string, number>;
  markEmbeddingDispatch?: () => void;
}
const current = new AsyncLocalStorage<Steps>();

/** Scope completed model steps to one durable job; credentials and prompts are not keys. */
export function withCreditCheckpoints<T>(
  read: Steps["read"], save: Steps["save"], run: () => Promise<T>, markEmbeddingDispatch?: () => void
): Promise<T> {
  return current.run({ read, save, occurrences: new Map(), markEmbeddingDispatch }, run);
}

export function creditCheckpoint(operation: string | undefined, body: unknown) {
  const store = current.getStore();
  if (!store) return undefined;
  const identity = body && typeof body === "object" && !Array.isArray(body) ? { ...body } as Record<string, unknown> : body;
  if (identity && typeof identity === "object" && !Array.isArray(identity)) {
    for (const field of ["model", "callId", "resumeToken"]) delete (identity as Record<string, unknown>)[field];
  }
  const hash = createHash("sha256").update(JSON.stringify([operation, identity])).digest("hex");
  const occurrence = store.occurrences.get(hash) ?? 0;
  store.occurrences.set(hash, occurrence + 1);
  const key = `${hash}_${occurrence}`;
  return {
    key, read: () => store.read(key), save: (value: unknown) => store.save(key, value),
    beforeAccountSend: operation === "embedding.document" || operation === "embedding.query"
      ? store.markEmbeddingDispatch : undefined
  };
}

export async function accountSpendable(config: { endpoint?: string; apiKey?: string; extraHeaders?: Record<string, string> }): Promise<number | undefined> {
  if (!config.endpoint) return undefined;
  if (!URL.canParse(config.endpoint)) return undefined;
  const url = new URL(config.endpoint);
  if (!/\/agentExternal(?:\/v1)?\/?$/.test(url.pathname)) return undefined;
  url.pathname = url.pathname.replace(/\/agentExternal(?:\/v1)?\/?$/, "/credits/v1/summary");
  url.search = ""; url.hash = "";
  try {
    const response = await fetch(url, { headers: { ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}), ...config.extraHeaders }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return undefined;
    const body = await response.json() as { code?: unknown; data?: { account?: { spendable?: unknown } } };
    const value = body.data?.account?.spendable;
    return body.code === 0 && typeof value === "string" && /^\d+(?:\.\d{1,2})?$/.test(value) && Number.isFinite(Number(value)) ? Number(value) : undefined;
  } catch { return undefined; }
}
