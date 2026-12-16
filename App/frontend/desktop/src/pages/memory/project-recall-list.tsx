import { useEffect, useRef, useState } from "react";
import type { ProjectRecallReference, ProjectRecallScope, RecallEvidenceOutput } from "@memmy/local-api-contracts";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { projectRecallKinds, type ProjectRecallDetail } from "../../api/project-memory-reader.js";
import { useTranslation } from "../../i18n/use-translation.js";

type ProjectRecallReader = MemoryRuntimeClient["readProjectRecallItem"];

export function projectRecallKey({ projectId, kind, id }: ProjectRecallReference): string {
  return JSON.stringify([projectId, kind, id]);
}

export function useProjectRecallDetails(
  read: ProjectRecallReader,
  scope: ProjectRecallScope | undefined,
  memories: readonly ProjectRecallReference[]
) {
  const [result, setResult] = useState<{
    reader: ProjectRecallReader;
    scope: ProjectRecallScope;
    entries: Map<string, ProjectRecallDetail | null>;
  }>();
  const cached = useRef<typeof result>(undefined);
  useEffect(() => {
    if (!read || !scope || !memories.length) return;
    const controller = new AbortController();
    const entries = cached.current?.scope === scope && cached.current.reader === read
      ? cached.current.entries : new Map<string, ProjectRecallDetail | null>();
    cached.current = { reader: read, scope, entries };
    const pending = [...new Map(memories.map(memory => [projectRecallKey(memory), memory])).entries()]
      .filter(([key]) => !entries.has(key));
    let offset = 0;
    const fetchNext = async () => {
      while (!controller.signal.aborted && offset < pending.length) {
        const [key, memory] = pending[offset++]!;
        const detail = await read(scope, memory, controller.signal).catch(() => null);
        if (controller.signal.aborted) return;
        entries.set(key, detail);
        setResult({ reader: read, scope, entries: new Map(entries) });
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, pending.length) }, fetchNext));
    return () => controller.abort();
  }, [read, scope, memories]);
  return result?.scope === scope && result?.reader === read ? result?.entries : undefined;
}

export function ProjectRecallCard({ memory }: {
  memory: NonNullable<RecallEvidenceOutput["projectMemories"]>[number];
}) {
  const { t } = useTranslation();
  const { id, kind, injectedContent } = memory;
  return (
    <article className="rounded-lg bg-canvas-oat/35 px-3 py-2.5">
      <div data-memory-evidence-header className="flex h-6 min-w-0 items-center gap-2 leading-none">
        <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-background-paper/80 px-1.5 text-[10px] font-medium leading-none text-text-ink/50">
          {projectRecallKinds[kind]}
        </span>
        <p className="min-w-0 truncate font-mono text-[11px] font-medium text-text-ink/70" title={id}>{id}</p>
      </div>
      <p className="agent-memory-evidence-content mt-2 text-[13px] leading-[1.6] text-text-ink/70">
        {injectedContent ? recallBody(id, injectedContent) : t("home.memoryEvidence.excerptUnavailable")}
      </p>
    </article>
  );
}

export function recallBody(id: string, content: string): string {
  const header = `id: ${id}\n`;
  return content.startsWith(header) ? content.slice(header.length) : content;
}
