import path from "node:path";
import { deliverableArtifactKind, pathsFromScheduleTool, type EnterpriseScheduleRun } from "@memmy/local-api-contracts";

export interface ScheduleRunToolReceipt {
  name?: string;
  args?: Record<string, unknown>;
  result?: { ok: boolean; output: string };
}

export interface ScheduleRunMediaReceipt {
  path?: string;
}

/** Absolute paths of documents and images a finished turn actually wrote. */
export function collectScheduleRunArtifacts(input: {
  cwd?: string;
  tools?: ScheduleRunToolReceipt[];
  media?: ScheduleRunMediaReceipt[];
}): EnterpriseScheduleRun["artifacts"] {
  const seen = new Set<string>();
  const artifacts: EnterpriseScheduleRun["artifacts"] = [];
  const add = (target: string) => {
    const absolute = resolveDeliverablePath(input.cwd, target);
    if (!absolute || seen.has(absolute)) return;
    const name = path.basename(absolute);
    const kind = deliverableArtifactKind(name);
    if (!name || !kind) return;
    seen.add(absolute);
    artifacts.push({ id: absolute, name, kind, url: absolute });
  };
  for (const tool of input.tools ?? []) {
    if (!tool.name || !tool.result) continue;
    for (const candidate of pathsFromScheduleTool({
      name: tool.name,
      args: tool.args ?? {},
      ok: tool.result.ok,
      output: tool.result.output
    })) add(candidate);
  }
  for (const item of input.media ?? []) {
    if (item.path) add(item.path);
  }
  return artifacts;
}

function resolveDeliverablePath(cwd: string | undefined, target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  if (!cwd || !path.isAbsolute(cwd)) return null;
  return path.resolve(cwd, trimmed);
}
