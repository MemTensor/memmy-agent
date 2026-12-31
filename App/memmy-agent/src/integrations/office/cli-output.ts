import type {
  AuthorizationDetails,
  AuthorizationLinks,
  OfficeChannelConfig,
  OfficeRunResult,
} from "./provider.js";

export const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
export const cleanError = (value: string, config: OfficeChannelConfig) => {
  let clean = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
  for (const secret of [config.appSecret, config.clientSecret, config.botSecret, config.secret])
    if (secret) clean = clean.split(secret).join("***");
  return clean
    .replace(
      /((?:access[_-]?token|refresh[_-]?token|app[_-]?secret|client[_-]?secret|device[_-]?code|authorization)\s*[=:]\s*["']?)[^\s,"'}]+/gi,
      "$1***",
    )
    .slice(0, 600);
};
export class OfficeCliError extends Error {
  constructor(
    message: string,
    readonly statusMessage: string,
  ) {
    super(message);
  }
}
export function errorOf(result: OfficeRunResult, config: OfficeChannelConfig): OfficeCliError {
  const data = parseOfficeJson(result.stderr) ?? parseOfficeJson(result.stdout);
  const message = structuredString(data?.error ?? data, [
    "message",
    "errmsg",
    "error_description",
    "hint",
  ]);
  // Do not expose an unrecognized JSON payload as an error message.
  const plain = [result.stderr, result.stdout]
    .find((output) => output.trim() && parseOfficeJson(output) == null)
    ?.trim();
  const fallback = `CLI command failed (${result.code})`;
  return new OfficeCliError(
    cleanError(message ?? plain ?? fallback, config),
    cleanError(message ?? fallback, config),
  );
}

export function parseOfficeJson(output: string): any {
  const clean = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
  try {
    return JSON.parse(clean);
  } catch {}
  const lines = clean.split(/\r?\n/);
  let result: unknown;
  for (let i = 0; i < lines.length; i++) {
    if (!/^[\[{]/.test(lines[i]!.trim())) continue;
    for (let j = i + 1; j <= lines.length; j++)
      try {
        result = JSON.parse(lines.slice(i, j).join("\n"));
        i = j - 1;
        break;
      } catch {}
  }
  return result;
}
export function structuredString(value: any, keys: string[]): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  for (const key of keys) if (typeof value[key] === "string" && value[key]) return value[key];
  for (const child of Object.values(value)) {
    const found = structuredString(child, keys);
    if (found) return found;
  }
}

/** Only public device-flow presentation data; private device_code is intentionally excluded. */
export function parseOfficeAuthorization(
  policy: AuthorizationLinks,
  output: string,
): AuthorizationDetails {
  const clean = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
  const parsed = parseOfficeJson(clean);
  const complete = structuredString(parsed, [
    "verification_uri_complete",
    "verificationUriComplete",
  ]);
  const fallback = structuredString(parsed, [
    "verification_url",
    "verification_uri",
    "verificationUri",
    "authorization_url",
    "auth_url",
  ]);
  const candidates = [
    ...(complete ? [complete] : []),
    ...(fallback ? [fallback] : []),
    ...(clean.match(/https:\/\/[^\s<>"'\u001b\u2500-\u257f]+/g) ?? []),
  ];
  const links: Array<{ value: string; url: URL }> = [];
  for (const value of [...new Set(candidates)])
    try {
      const url = new URL(value);
      const privateParameter = [...url.searchParams.keys()].some((key) =>
        [
          "devicecode",
          "accesstoken",
          "refreshtoken",
          "clientsecret",
          "appsecret",
          "secret",
          "token",
        ].includes(key.replace(/[-_]/g, "").toLowerCase()),
      );
      if (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !privateParameter &&
        policy.hosts.test(url.hostname) &&
        !/\/document\/|\/help2\//.test(url.pathname)
      )
        links.push({ value, url });
    } catch {}
  const permission = policy.permissions?.(links);
  if (permission) return permission;
  const link =
    links.find((item) => item.value === complete) ??
    links.find(
      (item) => item.url.searchParams.has("user_code") || item.url.searchParams.has("userCode"),
    ) ??
    links[0];
  const publicCode =
    structuredString(parsed, ["user_code", "userCode"]) ??
    clean.match(
      /(?:授权码|User\s+code|Authorization\s+code)\s*[:：]\s*([A-Za-z0-9]{4}-[A-Za-z0-9]{4}|[A-Za-z0-9]{8})(?=$|[^A-Za-z0-9-])/im,
    )?.[1] ??
    link?.url.searchParams.get("user_code") ??
    link?.url.searchParams.get("userCode") ??
    undefined;
  const number =
    parsed?.expires_in ?? parsed?.expiresIn ?? parsed?.data?.expires_in ?? parsed?.data?.expiresIn;
  const countdown = clean.match(
    /授权码将在\s*(\d+)\s*秒|(?:code\s+)?expires?\s+in\s+(\d+)\s+seconds?/i,
  );
  const expiresIn =
    typeof number === "number" && Number.isFinite(number) && number > 0
      ? number
      : countdown
        ? Number(countdown[1] ?? countdown[2])
        : undefined;
  return { url: link?.value, userCode: publicCode, expiresIn };
}
