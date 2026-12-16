import { Gauge, X } from "lucide-react";
import type { MessageKey, MessageValues } from "../i18n/messages.js";
import type { SlashCommandPaletteItem } from "./agent-command-palette.js";

/**
 * Context usage for the composer, read from the agent's `/status` reply.
 *
 * The agent answers `/status` with plain English lines written by `buildStatusContent`
 * (memmy-agent `src/utils/helpers.ts`), for example:
 *
 *   Model: deepseek / deepseek-v4
 *   Last run tokens: 12034 in / 518 out (45% cached)
 *   Context: ~68k / 200k
 *   Conversation: 8 user turns
 *
 * A reply without a `Context:` line is treated as unknown, so the panel shows the raw text.
 */
export interface AgentContextUsage {
  /** Null when the agent reported that it could not estimate the context. */
  context: { usedTokens: number; windowTokens: number; percent: number } | null;
  model: string | null;
  lastRun: { inputTokens: number; outputTokens: number; cachedPercent: number | null } | null;
  userTurns: number | null;
}

type Translate = (key: MessageKey, values?: MessageValues) => string;

const CONTEXT_LINE = /^Context: ~(\d+)(k?) \/ (\d+)(k?)\s*$/m;
const CONTEXT_ERROR_LINE = /^Context: error\b/m;
const MODEL_LINE = /^Model: (?!error\b)(.+?)\s*$/m;
const LAST_RUN_LINE = /^Last run tokens: (\d+) in \/ (\d+) out(?: \((\d+)% cached\))?\s*$/m;
const TURNS_LINE = /^Conversation: (\d+) user turns?\s*$/m;
/** At or above this share of the window the bar turns to the warning colour. */
const HIGH_USAGE_PERCENT = 80;

/**
 * Reads a `/status` reply.
 *
 * @param text The reply text from the agent.
 * @returns The parsed usage, or null when the text has no context line.
 */
export function parseAgentContextUsage(text: string): AgentContextUsage | null {
  const context = CONTEXT_LINE.exec(text);
  if (!context && !CONTEXT_ERROR_LINE.test(text)) return null;
  const model = MODEL_LINE.exec(text)?.[1] ?? null;
  const lastRun = LAST_RUN_LINE.exec(text);
  const turns = TURNS_LINE.exec(text);
  return {
    context: context ? contextValue(tokenCount(context[1]!, context[2]!), tokenCount(context[3]!, context[4]!)) : null,
    // The agent writes `provider / model`; the model name is what people recognise.
    model: model ? model.slice(model.indexOf(" / ") + (model.includes(" / ") ? 3 : 0)) : null,
    lastRun: lastRun
      ? { inputTokens: Number(lastRun[1]), outputTokens: Number(lastRun[2]), cachedPercent: lastRun[3] ? Number(lastRun[3]) : null }
      : null,
    userTurns: turns ? Number(turns[1]) : null
  };
}

function tokenCount(digits: string, unit: string): number {
  return Number(digits) * (unit === "k" ? 1000 : 1);
}

function contextValue(usedTokens: number, windowTokens: number): AgentContextUsage["context"] {
  if (windowTokens <= 0) return null;
  return { usedTokens, windowTokens, percent: Math.min(100, (usedTokens / windowTokens) * 100) };
}

/** Writes a token count the way the menu and panel show it: 860, 68k, 1.05M. */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

/** Writes a share of the window; a small but non-zero share reads `<1%` rather than `0%`. */
export function formatUsagePercent(context: NonNullable<AgentContextUsage["context"]>): string {
  if (context.usedTokens > 0 && context.percent < 1) return "<1%";
  return `${Math.round(context.percent)}%`;
}

/**
 * Names the `/status` entry after what people use it for and, once known, shows the usage in its row.
 *
 * @param command The `/status` entry from the agent.
 * @param usage The last usage read for the open conversation, if any.
 */
export function contextUsageSlashCommand(
  command: SlashCommandPaletteItem,
  usage: AgentContextUsage | null,
  t: Translate
): SlashCommandPaletteItem {
  const context = usage?.context;
  return {
    ...command,
    title: t("home.command.statusTitle"),
    description: context
      ? t("home.command.contextUsageDetail", {
        percent: formatUsagePercent(context),
        used: formatTokenCount(context.usedTokens),
        window: formatTokenCount(context.windowTokens)
      })
      : t("home.command.statusDescription"),
    argHint: ""
  };
}

/**
 * The panel opened from the `/status` entry: context usage as a bar, then the model and the last run.
 */
export function AgentContextUsageCard(props: {
  usage: AgentContextUsage;
  raw: string;
  t: Translate;
  onClose: () => void;
}) {
  const { usage, t } = props;
  const context = usage.context;
  const high = context ? context.percent >= HIGH_USAGE_PERCENT : false;
  const barColor = high ? "var(--color-status-error)" : "var(--color-action-sky)";
  const rows: Array<[string, string]> = [];
  if (usage.model) rows.push([t("home.contextUsage.model"), usage.model]);
  if (usage.lastRun) {
    const run = t("home.contextUsage.lastRunValue", {
      input: formatTokenCount(usage.lastRun.inputTokens),
      output: formatTokenCount(usage.lastRun.outputTokens)
    });
    rows.push([
      t("home.contextUsage.lastRun"),
      usage.lastRun.cachedPercent != null && usage.lastRun.cachedPercent > 0
        ? `${run}${t("home.contextUsage.cached", { percent: usage.lastRun.cachedPercent })}`
        : run
    ]);
  }
  if (usage.userTurns != null) rows.push([t("home.contextUsage.turns"), t("home.contextUsage.turnsValue", { count: usage.userTurns })]);

  return (
    <section role="status" aria-label={t("home.command.statusTitle")} className="rounded-card border border-border-stone/40 bg-background-paper shadow-xl px-4 pt-3 pb-3">
      <div className="flex items-center gap-2">
        <Gauge size={15} className="text-text-ink/60" aria-hidden="true" />
        <span className="flex-1 text-[13px] font-medium text-text-ink">{t("home.command.statusTitle")}</span>
        <button
          type="button"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={props.onClose}
          className="shrink-0 w-7 h-7 -mr-1.5 inline-flex items-center justify-center rounded-btn text-text-ink/45 hover:bg-canvas-oat/70 hover:text-text-ink/70 transition-all cursor-pointer"
        >
          <X size={14} />
        </button>
      </div>
      {context ? (
        <div className="mt-2">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-[22px] leading-7 font-semibold tabular-nums" style={{ color: high ? "var(--color-status-error)" : undefined }}>
              {formatUsagePercent(context)}
            </span>
            <span className="text-[12px] text-text-ink/55 tabular-nums">
              {t("home.contextUsage.usedOf", { used: formatTokenCount(context.usedTokens), window: formatTokenCount(context.windowTokens) })}
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(context.percent)}
            aria-label={t("home.command.statusTitle")}
            className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-canvas-oat"
          >
            <div className="h-full rounded-full" style={{ width: `${Math.max(context.percent, context.usedTokens > 0 ? 1 : 0)}%`, background: barColor }} />
          </div>
          {high ? <p className="mt-2 text-[11px] leading-4 text-text-ink/55">{t("home.contextUsage.highHint")}</p> : null}
        </div>
      ) : (
        <p className="mt-2 text-[12px] text-text-ink/55">{t("home.contextUsage.unavailable")}</p>
      )}
      {rows.length ? (
        <dl className="mt-3 border-t border-border-stone/30 pt-2.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[12px] leading-4">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-text-ink/45">{label}</dt>
              <dd className="min-w-0 truncate text-text-ink/75 tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <details className="mt-2.5 text-[11px] text-text-ink/45">
        <summary className="cursor-pointer select-none hover:text-text-ink/65">{t("home.contextUsage.raw")}</summary>
        <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono leading-5 text-text-ink/60">{props.raw}</pre>
      </details>
    </section>
  );
}
