import path from "node:path";
import { errorOf, parseOfficeJson, structuredString, text } from "../cli-output.js";
import type { OfficeAdapter } from "../provider.js";

function decodeFragment(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

export const dingtalk: OfficeAdapter = {
  cli: {
    name: "dws",
    version: "1.0.67",
    minimum: "1.0.61",
    repo: "DingTalk-Real-AI/dingtalk-workspace-cli",
    source: { kind: "github", versionInFilename: false },
    supportsWindowsArm64: true,
    skillsFolder: "skills/multi",
  },
  identity: "user",
  instructions: "OAuth已核验。",
  pinProfile: true,
  authorizationLinks: {
    hosts: /(^|\.)dingtalk\.(com|io)$/,
    permissions(links) {
      // DWS emits a second PAT consent link after device login.
      const link = links.findLast(
        ({ url }) =>
          /personalAuthorization/i.test(decodeFragment(url.hash)) ||
          /\/personalAuthorization(?:\/|$)/i.test(url.pathname),
      );
      if (!link) return undefined;
      const fragment = decodeFragment(link.url.hash);
      const params = new URLSearchParams(fragment.slice(fragment.indexOf("?") + 1));
      return {
        url: link.value,
        userCode: link.url.searchParams.get("userCode") ?? params.get("userCode") ?? undefined,
        stage: "permissions",
      };
    },
  },
  environment: (directory) => ({
    DWS_CONFIG_DIR: directory,
    DWS_KEYCHAIN_DIR: path.join(directory, "keychain"),
    DWS_AGENT_PRODUCT: "MemMate",
  }),
  credentials: (config) => ({
    fields: [config.clientId, config.clientSecret],
    configured: Boolean(config.clientId && config.clientSecret),
  }),
  async authorize({ account, command }) {
    // The table flow keeps the platform's recommended PAT consent and polling in the CLI.
    const result = await command(
      ["auth", "login", "--device", "--no-browser", "--recommend", "--format", "table"],
      {
        watchAuthorization: true,
        timeoutMs: 32 * 60_000,
      },
    );
    if (result.code !== 0) throw errorOf(result, account.config);
    let data = parseOfficeJson(result.stdout);
    if (
      !structuredString(data, ["corp_id", "corpId"]) ||
      !structuredString(data, ["user_id", "userId"])
    ) {
      const selected = await command(["auth", "status", "--format", "json"]);
      if (selected.code !== 0) throw errorOf(selected, account.config);
      data = parseOfficeJson(selected.stdout);
      if (data?.authenticated !== true || data?.token_valid !== true)
        throw new Error("DingTalk account authorization is incomplete. Try again");
    }
    const corp = structuredString(data, ["corp_id", "corpId"]);
    const user = structuredString(data, ["user_id", "userId"]);
    if (!corp || !user)
      throw new Error("DingTalk authorization did not return an exact organization and user");
    account.profile = `${corp}:${user}`;
    account.accountId = account.profile;
    return { recommendedAuthorizationCompletedAt: new Date().toISOString() };
  },
  async verify({ account, command }) {
    if (!account.profile?.includes(":")) return null;
    const result = await command([
      "auth",
      "status",
      "--profile",
      account.profile,
      "--format",
      "json",
    ]);
    if (result.code !== 0) throw errorOf(result, account.config);
    const data = parseOfficeJson(result.stdout);
    if (
      data?.authenticated !== true ||
      data?.token_valid !== true ||
      !text(data.user_id) ||
      !text(data.corp_id)
    )
      return null;
    if (`${data.corp_id}:${data.user_id}` !== account.profile)
      throw new Error("The DingTalk authorization account does not match. Authorize again");
    if (account.config.organizationId && data.corp_id !== account.config.organizationId)
      throw new Error("The authorized DingTalk organization differs from the messaging connection");
    // OAuth does not verify the PAT write permissions for individual resources.
    return {
      accountLabel: text(data.user_name),
      organizationLabel: text(data.corp_name),
      expiresAt: text(data.expires_at),
    };
  },
};
