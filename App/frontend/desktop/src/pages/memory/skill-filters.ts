import { useLayoutEffect, useRef, useState } from "react";
import type { PanelItemsInput } from "@memmy/local-api-contracts";
import { MEMORY_AGENT_SOURCE_VALUES } from "../agent-source-logos.js";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { OTHER_MEMORY_SOURCE_AGENT } from "./memory-agent-filter.js";
import { fromMemmy, memmyGroup, methods } from "./skill-navigation.js";

const first = ["codex", "claude_code", "cursor", "hermes"];
export const skillSources = [
  ...methods,
  ...first,
  ...MEMORY_AGENT_SOURCE_VALUES.filter((s) => s !== "memmy-agent" && !first.includes(s))
];
const statuses = ["all", "resolving", "activated", "archived"] as const;
export type SkillStatus = (typeof statuses)[number];
export type SkillCounts = Partial<Record<SkillStatus, number>>;

export function skillScope(query: string, filter: string, available: string[]): PanelItemsInput {
  const scope: PanelItemsInput = { layer: "Skill" };
  if (query.trim()) scope.q = query.trim();
  if (filter === OTHER_MEMORY_SOURCE_AGENT) scope.excludedSourceAgents = skillSources;
  else if (filter === memmyGroup) {
    const excluded = available.filter((s) => !fromMemmy(s)).sort();
    if (excluded.length) scope.excludedSourceAgents = excluded;
  } else if (filter) scope.sourceAgent = filter;
  return scope;
}

// Keep one set of counts for this client's currently visible query. A count
// request uses the independent items endpoint, never the selected browse view.
export function useSkillCounts(
  client: MemoryRuntimeClient,
  scope: PanelItemsInput,
  filter: string,
  visible: boolean
) {
  const key = JSON.stringify([filter, scope]);
  const batch = useRef<
    { controller: AbortController; totals: SkillCounts; pending: Set<SkillStatus> } | undefined
  >(undefined);
  const [counts, setCounts] = useState<SkillCounts>({});
  function reset() {
    batch.current?.controller.abort();
    batch.current = undefined;
    setCounts({});
  }
  useLayoutEffect(() => {
    reset();
    return () => batch.current?.controller.abort();
  }, [client, key, visible]);
  function update(status: SkillStatus, total: number, invalidate: boolean) {
    const prior = batch.current?.totals[status];
    if (invalidate || (prior !== undefined && prior !== total)) reset();
    const active = (batch.current ??= { controller: new AbortController(), totals: {}, pending: new Set() });
    active.totals[status] = total;
    setCounts({ ...active.totals });
    if (!client.countSkills) return;
    for (const target of statuses) {
      if (active.totals[target] !== undefined || active.pending.has(target)) continue;
      active.pending.add(target);
      const input = { ...scope, ...(target !== "all" ? { status: target } : {}), page: 1 };
      void client
        .countSkills(input, active.controller.signal)
        .then((value) => {
          // Navigation may have supplied a newer authoritative total.
          if (active.controller.signal.aborted || active.totals[target] !== undefined) return;
          active.totals[target] = value;
          setCounts({ ...active.totals });
        })
        .catch(() => {
          /* A missing count does not block the visible page. */
        })
        .finally(() => active.pending.delete(target));
    }
  }
  return { counts, reset, update };
}
