import type { MemoryClient } from "../adapters/outbound/memory-client/index.js";

const source = "SideDive";
// Older traces carry both the old source and its matching preference tag.
const preferenceSources = [source, "sky-dive"];
const preferenceQuery = "我明确要求今后沿用的习惯和偏好有哪些？包括称呼、用语、格式和常用名称。";
const preferenceTag = `${source}-preference`;

// Narrow scope for cross-task reuse. A request to remember a one-off detail
// or a question about a preference is still an ordinary trace. This never
// promotes a generated voice summary to a permanent rule.
function declaredPreference(text: string) {
  if (text.length > 220 || /[\r\n?？]|这次|本次|临时|暂时|仅限|只用一次|不要记|别记|忘掉|取消|什么|是否|哪个|怎么|如何|吗[。！]?$/.test(text) ||
      /\b(?:this time|only once|one[- ]off|forget|do not remember|don't remember|what|which)\b/i.test(text)) return false;
  // The native summary can preserve the new default but omit "remember".
  const direct = text.replace(/^(?:请帮我|帮我|请)/, "");
  const statement = direct.replace(/^(?:记住|记下|记录|记得)[：:，,\s]*/, "");
  const personal = /^(?:我|用户)(?:的)?(?:偏好|习惯|喜欢|默认)/.test(statement);
  const ongoing = /^(?:(?:我|用户)(?:希望|要求|指定|设置)?)?(?:从现在起|以后|今后|往后|每次|始终|默认|一律)(?!再|有空)/.test(statement);
  const remember = statement !== direct && /偏好|习惯|喜欢|以后|今后|每次|始终|默认|固定|长期|一律|常用/.test(statement);
  return personal || ongoing || remember ||
    /^(?:please )?(?:(?:remember|note) .{0,90}\b(?:my preference|i prefer|always|from now on|by default|in future)\b|i prefer\b|from now on\b)/i.test(text);
}

/** Internal desktop port. Never return a raw trace, tool template, id or debug object. */
export function createSideDiveMemory(client: Pick<MemoryClient, "search" | "addMemory" | "sideDiveRecall" | "sideDivePrepare" | "sideDiveIndexStatus">) {
  let generation = new AbortController();
  const port = {
    get lifetime() { return generation.signal; },

    ...(client.sideDiveIndexStatus && {
      async indexStatus() {
        const { signal } = generation;
        const progress = await client.sideDiveIndexStatus!(signal);
        return signal.aborted ? undefined : progress;
      }
    }),

    ...(client.sideDiveRecall && {
      realtime: {
        get lifetime() { return generation.signal; },
        prepare: client.sideDivePrepare && ((signal: AbortSignal) =>
          client.sideDivePrepare!(AbortSignal.any([generation.signal, signal]))),
        async recall(query: string, signal: AbortSignal, report?: (metrics: Record<string, string | number>) => void,
          recheck?: Parameters<NonNullable<MemoryClient["sideDiveRecall"]>>[2], inputSource?: "typed" | "spoken_summary") {
          const current = AbortSignal.any([generation.signal, signal]);
          if (current.aborted || !query.trim() || query.length > 256) return [];
          const result = await client.sideDiveRecall!(query.trim(), current, recheck, inputSource);
          if (!current.aborted && result.metrics) report?.(result.metrics);
          return current.aborted ? [] : result.references;
        }
      }
    }),

    async search(query: string | undefined, signal: AbortSignal) {
      const result = await client.search({
        source, adapterId: source, query: query ?? preferenceQuery,
        ...(!query && { purpose: "preferences" as const }),
        layers: ["L1", "L2"], verbose: true, recordEvent: false
      }, { signal });
      if (signal.aborted || !("debug" in result)) return [];
      const { sections, hits } = result.debug;
      const selected = new Set(sections.flatMap(section => section.memoryIds));
      const excerpts: string[] = [];
      let remaining = 300;
      for (const hit of hits) {
        if (!selected.has(hit.id) || hit.status !== "activated") continue;
        // memory.add stores even a deliberate preference as an L1 trace.
        const declared = preferenceSources.some(id => hit.tags?.includes(id) && hit.tags.includes(`${id}-preference`));
        if (!(hit.memoryLayer === "L2" && hit.kind === "policy") &&
            !(hit.memoryLayer === "UserMemory" && hit.kind === "user_memory") &&
            !((query || declared) && hit.memoryLayer === "L1" && hit.kind === "trace")) continue;
        // Direct preference results are ordered by creation time. Ordinary
        // searches are ranked by relevance, so do not label those by age.
        const rank = result.debug.status?.includes("preferences:explicit") && hits.length > 1
          ? (hit === hits[0] ? "[较新] " : "[较早] ") : "";
        const snippet = hit.snippet.trim();
        const text = rank + snippet;
        if (!snippet || text.length > remaining || excerpts.includes(text) || /(?:…|\.{3})$/.test(text)) continue;
        excerpts.push(text);
        remaining -= text.length;
        if (excerpts.length === 2) break;
      }
      return excerpts;
    },

    async add(id: string, text: string, summary: boolean, signal: AbortSignal) {
      const turnId = source + ":" + id;
      const body = text.trim().replace(/^##\s+(user|assistant|system|tool)\s*$/gim, "> $&");
      if (!body || signal.aborted) return;
      const preference = declaredPreference(body);
      const tags = [...(summary ? ["spoken_summary"] : []), ...(preference ? [preferenceTag] : [])];
      const saved = await client.addMemory({
        source, adapterId: source, layer: "L1", turnId, requestId: turnId,
        content: "## user\n" + (summary ? "[语音任务摘要，非逐字原话] " : "") + body,
        ...(tags.length && { tags })
      }, { signal });
      // Invalidate the previous lookup. Only Search can supply model context.
      return preference && !signal.aborted && saved.status === "activated" &&
        saved.memoryLayer === "L1" && saved.tags.includes(preferenceTag);
    }
  };
  function invalidate() {
    const old = generation;
    generation = new AbortController();
    old.abort();
  }
  return { port, invalidate };
}

/** Drop cached and in-flight material on both sides of a destructive mutation. */
export function withMemoryInvalidation(client: MemoryClient, invalidate: () => void): MemoryClient {
  async function changing<T>(run: () => Promise<T>) {
    invalidate();
    try { return await run(); }
    finally { invalidate(); }
  }
  const watched: MemoryClient = Object.create(client);
  watched.reloadConfig = input => changing(() => client.reloadConfig(input));
  watched.deleteMemory = (input, ctx) => changing(() => client.deleteMemory(input, ctx));
  watched.deletePanelTask = (id, ctx) => changing(() => client.deletePanelTask(id, ctx));
  if (client.clearAllData) watched.clearAllData = () => changing(() => client.clearAllData!());
  return watched;
}
