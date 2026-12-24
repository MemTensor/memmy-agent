import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { loadConfig } from "../../config/loader.js";
import { readChannelSection } from "../../config/schema.js";
import { getDataDir } from "../../config/paths.js";
import { OfficeIntegrations } from "./service.js";

let refreshSequence = 0;
let current: { root: string; service: OfficeIntegrations; instructions: string } | undefined;
function officeStateRoot(config = loadConfig()): string {
  const owner = String(config.app.userId || "local-user");
  return path.join(getDataDir(), "office-users", createHash("sha256").update(owner).digest("hex"));
}

export function officeRuntime(): OfficeIntegrations {
  const root = officeStateRoot();
  if (current?.root !== root) {
    if (current) void current.service.dispose();
    current = {
      root,
      instructions: "",
      service: new OfficeIntegrations({
        getStateDirectory: () => root,
        getChannelConfig: (provider) => {
          if (provider !== "feishu" && provider !== "dingtalk" && provider !== "wecom") return null;
          const config = loadConfig();
          return officeStateRoot(config) === root ? readChannelSection(config.channels, provider) : null;
        },
      }),
    };
  }
  return current.service;
}
export async function refreshOfficeInstructions(): Promise<void> {
  if (!current && !fs.existsSync(path.join(officeStateRoot(), "office-integrations"))) return;
  const service = officeRuntime();
  const snapshot = current!;
  const sequence = ++refreshSequence;
  snapshot.instructions = "";
  const binding = await service.getEngineBinding();
  if (current === snapshot && sequence === refreshSequence)
    snapshot.instructions = binding.instructions;
}
export function officeInstructions(): string {
  return current && current.root === officeStateRoot() ? current.instructions : "";
}
export async function disposeOfficeRuntime(): Promise<void> {
  const service = current?.service;
  current = undefined;
  await service?.dispose();
}
