export type MemoryAuthentication = "authenticated" | "anonymous" | "mismatch" | "unsupported" | "starting";

const AUTH_REQUEST_TIMEOUT_MS = 2_500;

/** Health is public. Both rejection without a credential and acceptance with it are required. */
export async function probeMemoryAuthentication(baseUrl: string, token: string): Promise<MemoryAuthentication> {
  if (!token.trim()) return "mismatch";
  const url = `${baseUrl.replace(/\/$/, "")}/api/v1/auth/check`;
  const deadline = AbortSignal.timeout(2 * AUTH_REQUEST_TIMEOUT_MS);
  const request = (credential?: string) => fetch(url, {
    headers: credential ? { authorization: `Bearer ${credential}` } : {},
    cache: "no-store", redirect: "error",
    signal: AbortSignal.any([deadline, AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS)])
  });
  const anonymous = await request();
  const anonymousStatus = anonymous.status;
  await anonymous.body?.cancel();
  if (anonymousStatus >= 500 || anonymousStatus === 429) return "starting";
  if (anonymousStatus >= 200 && anonymousStatus < 300) return "anonymous";
  const authorized = await request(token);
  if (authorized.status === 401 || authorized.status === 403) {
    await authorized.body?.cancel();
    return "mismatch";
  }
  if (authorized.status >= 500 || authorized.status === 429) { await authorized.body?.cancel(); return "starting"; }
  if (anonymousStatus !== 401 || !authorized.ok) {
    await authorized.body?.cancel();
    return "unsupported";
  }
  const body: unknown = await authorized.json();
  return body && typeof body === "object" && "authenticated" in body && body.authenticated === true
    && "authVersion" in body && body.authVersion === 1 ? "authenticated" : "unsupported";
}
