import { errorOf, parseOfficeJson, structuredString } from "../cli-output.js";
import type { OfficeAdapter } from "../provider.js";

export const wecom: OfficeAdapter = {
  cli: {
    name: "wecom-cli",
    version: "1.3.4",
    minimum: "1.3.4",
    repo: "WecomTeam/wecom-cli",
    source: { kind: "npm", packagePrefix: "@wecom/cli" },
    supportsWindowsArm64: false,
    skillsFolder: "skills",
    skillsRef: "1d48b6c9ecd1b4897c4bf728d564bfda1d62fbde",
  },
  identity: "bot",
  instructions: "消息以机器人身份发送，对象取平台允许的真实会话。",
  authorizationLinks: { hosts: /(^|\.)(work\.weixin\.qq\.com|work\.weixin\.com|wecom\.qq\.com)$/ },
  environment: (directory) => ({ WECOM_CLI_CONFIG_DIR: directory, WECOM_CLI_LOG_LEVEL: "warn" }),
  credentials: (config) => ({
    fields: [config.botId, config.botSecret ?? config.secret],
    configured: Boolean(config.botId && (config.botSecret || config.secret)),
  }),
  async authorize({ account, command }) {
    const { botId } = account.config;
    const credential = account.config.botSecret ?? account.config.secret;
    if (!botId || !credential)
      throw new Error("Connect a WeCom AI bot before enabling Office capabilities");
    const result = await command(["auth", "init", "--bot-id", botId, "--secret", credential], {
      timeoutMs: 120_000,
    });
    if (result.code !== 0) throw errorOf(result, account.config);
    account.accountId = botId;
  },
  async verify({ account, command }) {
    const local = await command(["auth", "show"]);
    if (local.code !== 0 || !/^Status:\s*authorized\s*$/m.test(local.stdout)) return null;
    const savedBotId = local.stdout.match(/^Bot ID:\s*(\S+)\s*$/m)?.[1];
    if (!savedBotId || savedBotId !== account.config.botId)
      throw new Error("The WeCom Office bot differs from the messaging connection");
    const identity = await command(["identity", "whoami"]);
    if (identity.code !== 0) throw errorOf(identity, account.config);
    const data = parseOfficeJson(identity.stdout);
    if (!data || data.error || (typeof data.errcode === "number" && data.errcode !== 0))
      throw errorOf(identity, account.config);
    const botId = structuredString(data, ["botid", "bot_id"]);
    if (botId && botId !== account.config.botId)
      throw new Error("The WeCom Office bot differs from the messaging connection");
    // Verifying the bot does not establish write access to individual resources.
    return {
      accountLabel: structuredString(data, ["bot_name", "botName"]) ?? "Connected AI bot",
      organizationLabel: structuredString(data, ["corp_name", "corpName", "organization_name"]),
    };
  },
};
