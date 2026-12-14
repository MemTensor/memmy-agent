import path from "node:path";
import type { OfficeProvider, OfficeIntegrationState } from "@memmy/local-api-contracts";
import { shellQuote } from "./cli-runtime.js";

export type OfficeEngineBinding = {
  environment: Record<string, string>;
  skillsDirectories: string[];
  instructions: string;
  commands: Array<{
    provider: OfficeProvider;
    executable: string;
    arguments: string[];
    environment: Record<string, string>;
  }>;
};

export type VerifiedOfficeCommand = {
  provider: OfficeProvider;
  state: OfficeIntegrationState;
  wrapper: string;
  skillsDirectory: string;
  environment: Record<string, string>;
};

export function buildOfficeBinding(verified: VerifiedOfficeCommand[]): OfficeEngineBinding {
  const binding: OfficeEngineBinding = {
    environment: {},
    skillsDirectories: [],
    instructions: "",
    commands: [],
  };
  for (const { provider, state, wrapper, skillsDirectory, environment } of verified) {
    binding.commands.push({ provider, executable: wrapper, arguments: [], environment });
    binding.skillsDirectories.push(skillsDirectory);
    Object.assign(binding.environment, environment);
    const invocation =
      process.platform === "win32"
        ? `cmd.exe /d /s /c '"${wrapper}" --help'`
        : `${shellQuote(wrapper)} --help`;
    binding.instructions += `\n${state.cliName} 已绑定${state.identity === "bot" ? "机器人" : "用户"}：${state.accountLabel ?? "平台已核验账号"}${state.organizationLabel ? "（" + state.organizationLabel + "）" : ""}。查看命令：${invocation}。后续业务命令必须用此绝对入口，它已固定本次员工的配置${provider === "dingtalk" ? "与精确账号" : ""}；不要调用其他全局安装、切换全局profile或重新安装。官方Skills目录：${skillsDirectory}。仅在用户提出该平台办公需求时读取其中对应SKILL.md及必要引用，不在普通对话加载全部正文。${provider === "feishu" ? "业务命令使用 --as user。" : provider === "wecom" ? "消息以机器人身份发送，对象取平台允许的真实会话。" : "OAuth已核验。"}身份已连接不等于每项写权限已实测；PAT及具体业务权限按CLI原生动态授权gate与真实执行结果处理。沿既有执行与确认机制处理用户授权的操作；接口失败、权限申请或投递未知时保留真实结果，避免重复写入。\n`;
  }
  if (binding.commands.length)
    binding.environment.PATH = [
      ...new Set(binding.commands.map((command) => path.dirname(command.executable))),
      process.env.PATH ?? "",
    ].join(path.delimiter);
  return binding;
}
