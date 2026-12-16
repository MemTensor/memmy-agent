import { stat } from "node:fs/promises";
import path from "node:path";
import {
  errorOf,
  parseOfficeAuthorization,
  parseOfficeJson,
  structuredString,
  text,
} from "../cli-output.js";
import { capabilityIds, OfficeIdentityChangedError, type OfficeAdapter } from "../provider.js";

const profile = "memmy";
const authorizationLinks = { hosts: /(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/ };
const scopeGrants = {
  messages: [["im:message.send_as_user", "im:message"]],
  calendar: [["calendar:calendar.event:create"], ["calendar:calendar"]],
  documents: [["docx:document:create"], ["docx:document"]],
};

export const feishu: OfficeAdapter = {
  cli: {
    name: "lark-cli",
    version: "1.0.99",
    minimum: "1.0.96",
    repo: "larksuite/cli",
    source: { kind: "github", versionInFilename: true },
    supportsWindowsArm64: true,
    skillsFolder: "skills",
  },
  identity: "user",
  instructions: "业务命令使用 --as user。",
  authorizationLinks,
  externalAuthorization: {
    profile,
    async migrateProfile({ account, command }) {
      const { appId } = account.config;
      if (!appId) throw new Error("Cannot rename the Feishu profile without its app ID");
      // The CLI can resolve the app ID both before and after a partially completed migration.
      const result = await command(["profile", "rename", appId, profile]);
      if (result.code !== 0) throw errorOf(result, account.config);
    },
    async stamp(directory) {
      try {
        const info = await stat(path.join(directory, "config.json"), { bigint: true });
        return `${info.mtimeNs}:${info.size}:${info.ino}`;
      } catch {
        return undefined;
      }
    },
  },
  environment: (directory) => ({
    LARKSUITE_CLI_CONFIG_DIR: directory,
    LARKSUITE_CLI_PROFILE: profile,
    LARKSUITE_CLI_DEFAULT_AS: "user",
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
  }),
  credentials: (config) => ({
    fields: [config.appId, config.appSecret, config.domain],
    configured: Boolean(config.appId && config.appSecret),
  }),
  async authorize({ account, command, showAuthorization }) {
    const { appId, appSecret, domain } = account.config;
    if (!appId || (!account.profile && !appSecret))
      throw new Error("Connect a Feishu bot before enabling Office capabilities");
    if (!account.profile && appSecret) {
      const configured = await command(
        [
          "config",
          "init",
          "--app-id",
          appId,
          "--app-secret-stdin",
          "--brand",
          domain === "lark" ? "lark" : "feishu",
          "--name",
          profile,
        ],
        { stdin: appSecret + "\n" },
      );
      if (configured.code !== 0) throw errorOf(configured, account.config);
      account.profile = profile;
    }
    const request = await command([
      "auth",
      "login",
      "--domain",
      "im,calendar,docs,drive,contact",
      "--scope",
      "im:message.send_as_user im:message",
      "--no-wait",
      "--json",
    ]);
    if (request.code !== 0) throw errorOf(request, account.config);
    const device = structuredString(parseOfficeJson(request.stdout), ["device_code"]);
    const details = parseOfficeAuthorization(authorizationLinks, request.stdout);
    if (!device || !details.url) throw new Error("Feishu did not return a valid authorization URL");
    await showAuthorization(details.url, details);
    const completed = await command(["auth", "login", "--device-code", device, "--json"], {
      timeoutMs: 16 * 60_000,
    });
    const result = parseOfficeJson(completed.stdout);
    if (completed.code !== 0 && result?.event !== "authorization_complete")
      throw errorOf(completed, account.config);
    account.profile = profile;
    account.accountId = structuredString(result, ["user_open_id", "open_id"]);
  },
  async verify({ account, command }) {
    const result = await command(["auth", "status", "--json", "--verify"]);
    if (result.code !== 0) throw errorOf(result, account.config);
    const data = parseOfficeJson(result.stdout);
    const user = data?.identities?.user;
    if (user?.verified !== true || user?.available !== true || !text(user.openId)) return null;
    if (data.appId !== account.config.appId)
      throw new Error("The authorized Feishu app differs from the current messaging connection");
    if (account.accountId && account.accountId !== user.openId)
      throw new OfficeIdentityChangedError(
        "The authorized Feishu account has changed. Authorize again to confirm",
      );
    account.accountId = user.openId;
    const scopes = String(user.scope ?? "").split(/\s+/);
    return {
      accountLabel: text(user.userName),
      expiresAt: text(user.expiresAt),
      capabilities: capabilityIds.map((capability) => ({
        ...capability,
        status: scopeGrants[capability.id].some((group) =>
          group.every((grant) => scopes.includes(grant)),
        )
          ? "available"
          : "needsAuthorization",
      })),
    };
  },
};
