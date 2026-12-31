import { useEffect, useId, useRef, type Ref } from "react";
import {
  Activity,
  AppWindow,
  AudioLines,
  BookOpen,
  Brain,
  CalendarClock,
  CirclePlus,
  CircleQuestionMark,
  CircleStop,
  CloudSun,
  Coins,
  Cpu,
  Disc,
  FileSpreadsheet,
  FileText,
  FileType,
  FolderOpen,
  Gauge,
  GitBranch,
  GitPullRequest,
  Hammer,
  History,
  ImagePlus,
  InfinityIcon,
  Library,
  MessageSquarePlus,
  Mic,
  Pause,
  Pencil,
  Play,
  Presentation,
  Puzzle,
  RotateCw,
  Scale,
  ScrollText,
  Shield,
  Sparkles,
  Square,
  SquarePen,
  Target,
  Trash2,
  Undo2,
  Users,
  Video,
  WandSparkles,
  Workflow,
  type LucideIcon
} from "lucide-react";
import type { MemmyAgentSlashCommand } from "../api/memmy-agent-client.js";
import type { MessageKey, ResolvedLanguage } from "../i18n/messages.js";

export const RECENT_SLASH_COMMANDS_STORAGE_KEY = "memmy-agent-recent-slash-commands";
export const MAX_RECENT_SLASH_COMMANDS = 5;
const DEFAULT_VISIBLE_COMMAND_ROWS = 8;
const COMMAND_ROW_HEIGHT = 40;
const COMMAND_LIST_BOTTOM_PADDING = 6;

/**
 * Where a palette entry comes from.
 *
 * The menu is one list; the group only decides the order of a bare `/`:
 * plugin shortcuts, conversation commands, then a few skills. Commands in
 * `more` keep working but only appear once their name is typed.
 */
export type SlashCommandGroup = "plugin" | "skill" | "chat" | "more";
const CHAT_COMMANDS = new Set(["/new", "/stop", "/model", "/goal", "/status", "/project", "/tools"]);
/** Conversation commands in the order a bare `/` lists them. */
const CHAT_COMMAND_ORDER = ["/stop", "/new", "/model", "/goal", "/status", "/project"];
/** Listed after the skills: it leads to adding more of them. */
const TRAILING_COMMANDS = new Set(["/tools"]);
/** Commands left out of the menu: each has a clearer control, or only helps to diagnose the runtime. */
const HIDDEN_COMMANDS = new Set(["/help", "/history", "/history-dag", "/last-compaction", "/restart", "/pairing", "/dream", "/dream-log", "/dream-restore"]);
/** How many skills a bare `/` lists; the rest are found by typing. */
const MAX_DEFAULT_SKILLS = 5;
const SKILL_SOURCE_RANK: Record<string, number> = { workspace: 0, agents: 1, plugin: 2, builtin: 3 };
/** Builtin skills in the order a bare `/` prefers them. */
const BUILTIN_SKILL_ORDER = ["image-generation", "computer-history", "cron", "ui-craft", "memmy-project", "skill-creator", "weather", "github", "summarize"];

type SubcommandSpec = {
  suffix: string;
  /** Untranslated hint, used when no translator is given. */
  argHint: string;
  title: MessageKey;
  description: MessageKey;
  argHintKey?: MessageKey;
};

// Literal subcommands only; free-form arguments are displayed as hints.
const SUBCOMMANDS: Record<string, readonly SubcommandSpec[]> = {
  "/goal": [
    { suffix: "status", argHint: "", title: "home.command.goalStatusTitle", description: "home.command.goalStatusDescription" },
    { suffix: "help", argHint: "", title: "home.command.goalHelpTitle", description: "home.command.goalHelpDescription" },
    { suffix: "create", argHint: "<objective>", title: "home.command.goalCreateTitle", description: "home.command.goalCreateDescription", argHintKey: "home.command.goalObjectiveHint" },
    { suffix: "pause", argHint: "", title: "home.command.goalPauseTitle", description: "home.command.goalPauseDescription" },
    { suffix: "resume", argHint: "", title: "home.command.goalResumeTitle", description: "home.command.goalResumeDescription" },
    { suffix: "edit", argHint: "<objective>", title: "home.command.goalEditTitle", description: "home.command.goalEditDescription", argHintKey: "home.command.goalObjectiveHint" },
    { suffix: "budget", argHint: "<positive-int|none>", title: "home.command.goalBudgetTitle", description: "home.command.goalBudgetDescription", argHintKey: "home.command.goalBudgetHint" },
    { suffix: "budget none", argHint: "", title: "home.command.goalBudgetNoneTitle", description: "home.command.goalBudgetNoneDescription" },
    { suffix: "clear", argHint: "", title: "home.command.goalClearTitle", description: "home.command.goalClearDescription" }
  ]
};

export type SlashCommandPaletteItem = MemmyAgentSlashCommand & {
  synthetic?: boolean;
  /** Overrides the group derived from the command itself. */
  group?: SlashCommandGroup;
};

export type SlashCommandTranslator = (key: MessageKey) => string;

export interface AgentCommandPaletteProps {
  commands: SlashCommandPaletteItem[];
  heading: string;
  selectedIndex: number;
  onSelect: (command: SlashCommandPaletteItem) => void;
}

export interface SlashCommandStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

const iconByName: Record<string, LucideIcon> = {
  activity: Activity,
  "audio-lines": AudioLines,
  "book-open": BookOpen,
  brain: Brain,
  disc: Disc,
  "circle-help": CircleQuestionMark,
  "file-text": FileText,
  "git-branch": GitBranch,
  history: History,
  mic: Mic,
  "rotate-cw": RotateCw,
  scale: Scale,
  shield: Shield,
  sparkles: Sparkles,
  square: Square,
  "square-pen": SquarePen,
  "undo-2": Undo2,
  video: Video,
  wand: WandSparkles,
  workflow: Workflow
};

/**
 * Icons that match what each known entry does.
 *
 * The agent and older plugins name generic icons, so the menu picks one that
 * fits the entry's title. Subcommands get their own, so a row of Goal actions
 * does not repeat the same symbol.
 */
const commandIcons: Record<string, LucideIcon> = {
  "/new": MessageSquarePlus,
  "/stop": CircleStop,
  "/model": Cpu,
  "/project": FolderOpen,
  "/tools": Puzzle,
  "/goal": Target,
  "/goal status": Activity,
  "/goal help": CircleQuestionMark,
  "/goal create": CirclePlus,
  "/goal pause": Pause,
  "/goal resume": Play,
  "/goal edit": Pencil,
  "/goal budget": Coins,
  "/goal budget none": InfinityIcon,
  "/goal clear": Trash2,
  "/status": Gauge,
  "/literature-review": Library
};

const skillIcons: Record<string, LucideIcon> = {
  "computer-history": History,
  cron: CalendarClock,
  github: GitPullRequest,
  "image-generation": ImagePlus,
  "memmy-project": Users,
  "skill-creator": Hammer,
  summarize: ScrollText,
  "ui-craft": AppWindow,
  weather: CloudSun,
  docx: FileText,
  pdf: FileType,
  pptx: Presentation,
  xlsx: FileSpreadsheet,
  "office-docx": FileText,
  "office-pdf": FileType,
  "office-pptx": Presentation,
  "office-xlsx": FileSpreadsheet
};

/**
 * The icon shown beside a palette entry: one matched to the entry when Memmy
 * knows it, otherwise the icon the entry declares. A skill Memmy does not know
 * shows the general skill icon.
 */
export function slashCommandIcon(command: SlashCommandPaletteItem): LucideIcon {
  const known = commandIcons[command.command.toLowerCase()]
    ?? (command.kind === "skill" && command.skillName ? skillIcons[command.skillName] : undefined);
  return known ?? resolveContributionIcon(command.icon);
}

/**
 * Resolves an icon name declared by a plugin to a renderable icon.
 *
 * Plugins name an icon rather than shipping one, so the set is whatever this
 * map allows. An unknown name falls back rather than failing, since a manifest
 * can outlive the build that knows its icon.
 *
 * @param name The icon name from a manifest, if any.
 * @returns The icon component to render.
 */
export function resolveContributionIcon(name: string | undefined): LucideIcon {
  return (name ? iconByName[name] : undefined) ?? Activity;
}

/** The group an entry is listed under. */
export function slashCommandGroup(command: SlashCommandPaletteItem): SlashCommandGroup {
  if (command.group) return command.group;
  if (command.kind === "skill") return "skill";
  const base = command.command.split(" ", 1)[0]?.toLowerCase() ?? "";
  return CHAT_COMMANDS.has(base) ? "chat" : "more";
}

const localizedCommandKeys: Record<string, { title: MessageKey; description: MessageKey; argHint?: MessageKey; hideArgHint?: boolean }> = {
  "/literature-review": {
    title: "plugins.ui.literatureReview",
    description: "plugins.command.literatureReviewDescription",
    argHint: "plugins.command.literatureReviewTopicHint"
  },
  // The Teach plugin's manifest names its command in Chinese only.
  "/teach-mode": {
    title: "plugins.command.teachModeTitle",
    description: "plugins.command.teachModeDescription"
  },
  "/new": {
    title: "home.command.newTitle",
    description: "home.command.newDescription"
  },
  "/stop": {
    title: "home.command.stopTitle",
    description: "home.command.stopDescription"
  },
  "/status": {
    title: "home.command.statusTitle",
    description: "home.command.statusDescription"
  },
  "/model": {
    title: "home.command.modelTitle",
    description: "home.command.modelDescription",
    hideArgHint: true
  },
  "/goal": {
    title: "home.command.goalTitle",
    description: "home.command.goalDescription",
    hideArgHint: true
  }
};

/**
 * Readable names for the skills Memmy ships.
 *
 * Their frontmatter is written for the model, in English, so the menu uses
 * these instead in either language. Office plugin skills share the entries of
 * the builtin Office skills they replace.
 */
const localizedSkillKeys: Record<string, { title: MessageKey; description: MessageKey }> = {
  "computer-history": { title: "home.skillMenu.computerHistoryTitle", description: "home.skillMenu.computerHistoryDescription" },
  cron: { title: "home.skillMenu.cronTitle", description: "home.skillMenu.cronDescription" },
  github: { title: "home.skillMenu.githubTitle", description: "home.skillMenu.githubDescription" },
  "image-generation": { title: "home.skillMenu.imageGenerationTitle", description: "home.skillMenu.imageGenerationDescription" },
  "memmy-project": { title: "home.skillMenu.memmyProjectTitle", description: "home.skillMenu.memmyProjectDescription" },
  "skill-creator": { title: "home.skillMenu.skillCreatorTitle", description: "home.skillMenu.skillCreatorDescription" },
  summarize: { title: "home.skillMenu.summarizeTitle", description: "home.skillMenu.summarizeDescription" },
  "ui-craft": { title: "home.skillMenu.uiCraftTitle", description: "home.skillMenu.uiCraftDescription" },
  weather: { title: "home.skillMenu.weatherTitle", description: "home.skillMenu.weatherDescription" },
  docx: { title: "home.skillMenu.docxTitle", description: "home.skillMenu.docxDescription" },
  pdf: { title: "home.skillMenu.pdfTitle", description: "home.skillMenu.pdfDescription" },
  pptx: { title: "home.skillMenu.pptxTitle", description: "home.skillMenu.pptxDescription" },
  xlsx: { title: "home.skillMenu.xlsxTitle", description: "home.skillMenu.xlsxDescription" },
  "office-docx": { title: "home.skillMenu.docxTitle", description: "home.skillMenu.docxDescription" },
  "office-pdf": { title: "home.skillMenu.pdfTitle", description: "home.skillMenu.pdfDescription" },
  "office-pptx": { title: "home.skillMenu.pptxTitle", description: "home.skillMenu.pptxDescription" },
  "office-xlsx": { title: "home.skillMenu.xlsxTitle", description: "home.skillMenu.xlsxDescription" }
};

/**
 * Names known entries in the UI language.
 *
 * The agent and plugins describe their commands in one language, and the menu
 * now changes what several of them do, so Memmy's own wording is used in every
 * language. Entries Memmy does not know keep the text they came with.
 */
export function localizeSlashCommands<T extends MemmyAgentSlashCommand>(
  commands: T[],
  _language: ResolvedLanguage,
  t: SlashCommandTranslator
): T[] {
  return commands.map((command) => {
    if (command.kind === "skill") {
      const skillKeys = command.skillName ? localizedSkillKeys[command.skillName] : undefined;
      return skillKeys ? { ...command, title: t(skillKeys.title), description: t(skillKeys.description) } : command;
    }
    const keys = localizedCommandKeys[command.command];
    if (!keys) {
      return command;
    }
    return {
      ...command,
      title: t(keys.title),
      description: t(keys.description),
      ...(keys.argHint ? { argHint: t(keys.argHint) } : {}),
      ...(keys.hideArgHint ? { argHint: "" } : {})
    };
  });
}

/** How a skill or plugin command reads once chosen: its name and icon, never `/name` or `$name`. */
export interface CommandTokenInfo {
  command: string;
  skillName?: string;
  title: string;
  icon: LucideIcon;
}

/** The chosen-command lookups shared by the composer and the sent message. */
export interface CommandTokenCatalog {
  /** Keyed by the lowercase `/command`. */
  byCommand: ReadonlyMap<string, CommandTokenInfo>;
  /** Keyed by the skill name the agent receives as `$name`. */
  bySkill: ReadonlyMap<string, CommandTokenInfo>;
}

export const EMPTY_COMMAND_TOKEN_CATALOG: CommandTokenCatalog = { byCommand: new Map(), bySkill: new Map() };

/**
 * Entries that stay in the message once chosen: skills and plugin commands,
 * which wait for the request they work on. Conversation commands act at once.
 */
export function isCommandTokenEntry(command: SlashCommandPaletteItem): boolean {
  return command.kind === "skill" || slashCommandGroup(command) === "plugin";
}

export function buildCommandTokenCatalog(commands: readonly SlashCommandPaletteItem[]): CommandTokenCatalog {
  const byCommand = new Map<string, CommandTokenInfo>();
  const bySkill = new Map<string, CommandTokenInfo>();
  for (const command of commands) {
    if (!isCommandTokenEntry(command)) continue;
    const info: CommandTokenInfo = {
      command: command.command,
      ...(command.skillName ? { skillName: command.skillName } : {}),
      title: command.title.trim() || command.command.replace(/^\//, ""),
      icon: slashCommandIcon(command)
    };
    const key = command.command.toLowerCase();
    if (!byCommand.has(key)) byCommand.set(key, info);
    // A plugin command is listed before the skill it starts, so its name wins.
    if (command.skillName && !bySkill.has(command.skillName)) bySkill.set(command.skillName, info);
  }
  return { byCommand, bySkill };
}

/** Keeps known sent references readable after a plugin or skill leaves the live menu. */
export function buildSentMessageTokenCatalog(
  commands: readonly SlashCommandPaletteItem[],
  t: SlashCommandTranslator
): CommandTokenCatalog {
  const knownEntries: SlashCommandPaletteItem[] = [
    {
      command: "/teach-mode", title: t("plugins.command.teachModeTitle"), description: "",
      icon: "disc", argHint: "", group: "plugin", skillName: "teach-mode"
    },
    ...Object.entries(localizedSkillKeys).map(([skillName, keys]): SlashCommandPaletteItem => ({
      command: `/${skillName}`, title: t(keys.title), description: "", icon: "wand", argHint: "",
      kind: "skill", skillName
    }))
  ];
  // Live entries take precedence for their current title and icon. These
  // fallbacks affect sent bubbles only; they never add unavailable menu items.
  return buildCommandTokenCatalog([...commands, ...knownEntries]);
}

/** A stable key for a catalog, so it is rebuilt only when a name or icon changes. */
export function commandTokenCatalogSignature(commands: readonly SlashCommandPaletteItem[]): string {
  return commands.filter(isCommandTokenEntry)
    .map((command) => [command.command, command.skillName ?? "", command.title, command.icon, command.kind ?? ""].join("\u0001"))
    .join("\u0002");
}

/**
 * The skill or plugin command a draft starts with.
 *
 * It counts once a space or line break follows, which is what choosing it from
 * the menu leaves behind; the separator belongs to the token so the text after
 * it is exactly what the person typed.
 */
export function leadingCommandToken(
  input: string,
  catalog: CommandTokenCatalog
): { info: CommandTokenInfo; prefix: string } | null {
  const match = /^(\/[^\s/]+)(\s)/.exec(input);
  if (!match) return null;
  const info = catalog.byCommand.get(match[1]!.toLowerCase());
  return info ? { info, prefix: match[0] } : null;
}

export type CommandTokenSegment = { kind: "text"; text: string } | { kind: "token"; info: CommandTokenInfo };

/**
 * Splits a sent message into its text and the skills it called.
 *
 * The agent receives a skill as `$name`, while the message the composer shows
 * right after sending may still start with `/name`; both read as the same
 * token. Only names the catalog knows are replaced, so `$100` stays text.
 */
export function splitCommandTokens(text: string, catalog: CommandTokenCatalog): CommandTokenSegment[] {
  const segments: CommandTokenSegment[] = [];
  let rest = text;
  const leading = /^(\/[^\s/]+)(?=\s|$)/.exec(rest);
  const leadingInfo = leading ? catalog.byCommand.get(leading[1]!.toLowerCase()) : undefined;
  if (leading && leadingInfo) {
    segments.push({ kind: "token", info: leadingInfo });
    rest = rest.slice(leading[0].length);
  }
  let cursor = 0;
  for (const match of rest.matchAll(/\$[a-z0-9][a-z0-9-]{0,63}(?![a-z0-9-])|\/[^\s/]+/gu)) {
    const start = match.index ?? 0;
    const command = match[0];
    if (command.startsWith("/") && (start > 0 && !/\s/u.test(rest[start - 1]!))) continue;
    if (command.startsWith("/") && /[^\s]/u.test(rest[start + command.length] ?? " ")) continue;
    const info = command.startsWith("$")
      ? catalog.bySkill.get(command.slice(1))
      : catalog.byCommand.get(command.toLowerCase());
    if (!info) continue;
    if (start > cursor) segments.push({ kind: "text", text: rest.slice(cursor, start) });
    segments.push({ kind: "token", info });
    cursor = start + command.length;
  }
  if (cursor < rest.length) segments.push({ kind: "text", text: rest.slice(cursor) });
  return segments;
}

/**
 * Joins plugin shortcuts, builtin commands, and skills into one palette.
 *
 * A skill a plugin command already starts is left to that command. A skill
 * whose `/name` equals a command is left out, so the command keeps its meaning;
 * the skill stays reachable through `$name`.
 *
 * @param plugins Commands contributed by installed plugins.
 * @param others Builtin and local commands together with the skills from the agent.
 * @param coveredSkillNames Skills that a plugin command already starts.
 */
export function composeSlashCommands(
  plugins: readonly SlashCommandPaletteItem[],
  others: readonly SlashCommandPaletteItem[],
  coveredSkillNames: Iterable<string> = []
): SlashCommandPaletteItem[] {
  const covered = new Set(coveredSkillNames);
  const commands = others.filter((command) => command.kind !== "skill");
  const taken = new Set([...plugins, ...commands].map((command) => command.command.toLowerCase()));
  const skills = others.filter((command) => command.kind === "skill"
    && command.skillName && !covered.has(command.skillName)
    && !taken.has(command.command.toLowerCase()));
  return [...plugins.map((command) => ({ ...command, group: "plugin" as const })), ...commands, ...skills];
}

/** Turns selected skill shortcuts anywhere in a draft into explicit Agent skill references. */
export function buildSkillSlashPrompt(input: string, commands: readonly SlashCommandPaletteItem[]): string | null {
  const skills = new Map(commands.filter((command) => command.skillName && (command.kind === "skill" || command.group === "plugin"))
    .map((command) => [command.command.toLowerCase(), command.skillName!]));
  if (!skills.size) return null;
  const normalized = input.trim();
  let changed = false;
  const prompted = normalized.replace(/(^|\s)(\/[^\s/]+)(?=\s|$)/gu, (match, separator: string, command: string) => {
    const skillName = skills.get(command.toLowerCase());
    if (!skillName) return match;
    changed = true;
    return `${separator}$${skillName}`;
  });
  return changed ? prompted : null;
}

export function AgentCommandPalette(props: AgentCommandPaletteProps) {
  const selectedOptionRef = useRef<HTMLButtonElement>(null);
  const idPrefix = useId();
  const selectedCommand = props.commands[props.selectedIndex]?.command;

  useEffect(() => {
    selectedOptionRef.current?.scrollIntoView({ block: "nearest" });
  }, [props.selectedIndex, selectedCommand]);

  if (!props.commands.length) {
    return null;
  }

  const headingId = `${idPrefix}-heading`;

  return (
    <div className="w-full rounded-card border border-border-stone/40 bg-background-paper shadow-xl overflow-hidden">
      <span id={headingId} className="sr-only">{props.heading}</span>
      <div
        role="listbox"
        aria-labelledby={headingId}
        className="px-1.5 py-1.5 overflow-y-auto"
        style={{ maxHeight: `min(${DEFAULT_VISIBLE_COMMAND_ROWS * COMMAND_ROW_HEIGHT + COMMAND_LIST_BOTTOM_PADDING}px, calc(100vh - 260px))` }}
      >
        {props.commands.map((command, index) => (
          <CommandOption
            key={`${command.synthetic ? "synthetic" : command.kind ?? "command"}:${command.command}`}
            command={command}
            selected={index === props.selectedIndex}
            optionRef={index === props.selectedIndex ? selectedOptionRef : undefined}
            onSelect={props.onSelect}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * One row: icon, name, then the description on the same line.
 *
 * The `/command` itself is not shown: typing its name still finds it, and once
 * chosen the entry reads by name in the composer as well.
 */
function CommandOption(props: {
  command: SlashCommandPaletteItem;
  selected: boolean;
  optionRef: Ref<HTMLButtonElement> | undefined;
  onSelect: (command: SlashCommandPaletteItem) => void;
}) {
  const { command } = props;
  const Icon = slashCommandIcon(command);
  const title = command.title.trim() || command.command.replace(/^\//, "");
  return (
    <button
      type="button"
      role="option"
      aria-selected={props.selected}
      ref={props.optionRef}
      data-command={command.command}
      title={command.description || undefined}
      style={{ height: COMMAND_ROW_HEIGHT, boxSizing: "border-box" }}
      onClick={() => props.onSelect(command)}
      className={`w-full rounded-btn px-1.5 text-left cursor-pointer transition-colors flex items-center gap-2 ${props.selected ? "bg-canvas-oat/80" : "hover:bg-canvas-oat/50"}`}
    >
      <span className="w-4 h-4 shrink-0 inline-flex items-center justify-center text-text-ink/60">
        <Icon size={14} />
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2.5">
        <span className="min-w-0 max-w-[60%] shrink-0 truncate text-[12px] font-medium text-text-ink">{title}</span>
        {command.description ? <span className="min-w-0 flex-1 truncate text-[12px] text-text-ink/50">{command.description}</span> : null}
      </span>
    </button>
  );
}

export interface SlashQueryMatch {
  start: number;
  end: number;
  query: string;
}

/** The slash being edited ends at the caret; text on either side stays in the draft. */
export function slashQueryMatch(input: string, caret = input.length): SlashQueryMatch | null {
  if (caret < 0 || caret > input.length) return null;
  if (caret === 0) return null;
  const start = input.lastIndexOf("/", caret - 1);
  if (start < 0) return null;
  const rawQuery = input.slice(start + 1, caret);
  if (!/^(?:[^\s/]+(?:[\t ][^\r\n]*)?)?$/.test(rawQuery)) return null;
  return { start, end: caret, query: rawQuery.replace(/[\t ]+/g, " ").toLowerCase() };
}

export function slashQueryFromInput(input: string, caret = input.length): string | null {
  return slashQueryMatch(input, caret)?.query ?? null;
}

/** Replaces only the active slash query, adding boundaries for an inline command. */
export function replaceSlashQuery(input: string, match: SlashQueryMatch, replacement: string): { value: string; caret: number } {
  const before = input.slice(0, match.start);
  const remainder = input.slice(match.end);
  const after = /[ \t]$/u.test(replacement) && /^[ \t]/u.test(remainder)
    ? remainder.slice(1) : remainder;
  const leadingSpace = before && !/\s$/u.test(before) ? " " : "";
  const trailingSpace = after && !/^\s/u.test(after) && !/\s$/u.test(replacement) ? " " : "";
  const inserted = `${leadingSpace}${replacement}${trailingSpace}`;
  return { value: `${before}${inserted}${after}`, caret: before.length + inserted.length };
}

export function buildVisibleSlashCommands(
  commands: SlashCommandPaletteItem[],
  isSending: boolean,
  stopCommand: SlashCommandPaletteItem,
  query = ""
): SlashCommandPaletteItem[] {
  const filtered = commands.filter((command) => command.command !== "/stop");
  return isSending || query.length > 0 ? [stopCommand, ...filtered] : filtered;
}

/**
 * Picks the palette entries for what follows the slash.
 *
 * A bare `/` lists the entries used last, then plugin shortcuts, conversation
 * commands, and a few skills. Typing searches command names and titles;
 * skills also match words in their descriptions, so a local skill can be
 * found by its trigger terms. Literal subcommands appear once their parent
 * name is followed by a space.
 */
export function filterSlashCommands(
  commands: SlashCommandPaletteItem[],
  query: string,
  recentCommands: string[],
  translate?: SlashCommandTranslator
): SlashCommandPaletteItem[] {
  commands = commands.filter((command) => !HIDDEN_COMMANDS.has(command.command.toLowerCase()));
  const normalizedQuery = query.toLowerCase().replace(/[\t ]+/g, " ");
  if (!normalizedQuery) return defaultSlashCommands(commands, recentCommands);

  const descendants = commands.flatMap((parent) => {
    const parentName = parent.command.toLowerCase();
    if (!normalizedQuery.startsWith(`${parentName.slice(1)} `)) return [];
    return (SUBCOMMANDS[parentName] ?? []).map((spec) => subcommandItem(parent, spec, translate));
  });
  const candidates = [...commands, ...descendants];
  const byName = candidates.filter((command) => command.command.toLowerCase().startsWith(`/${normalizedQuery}`));
  // The menu shows names rather than commands, so a name finds its entry too: anywhere in a
  // Chinese name, or at the start of a word in an English one once two letters are typed.
  const byTitle = normalizedQuery.includes(" ")
    ? []
    : commands.filter((command) => !byName.includes(command) && titleMatches(command.title, normalizedQuery));
  const byDescription = normalizedQuery.includes(" ")
    ? []
    : commands.filter((command) => command.kind === "skill"
      && !byName.includes(command) && !byTitle.includes(command)
      && titleMatches(command.description, normalizedQuery));

  // Suggestions open above the input: the shortest remaining completion is closest.
  return [
    ...byDescription.sort((left, right) => right.description.toLowerCase().indexOf(normalizedQuery)
      - left.description.toLowerCase().indexOf(normalizedQuery)),
    ...byTitle.sort((left, right) => right.title.length - left.title.length),
    ...byName.sort((left, right) => right.command.length - left.command.length)
  ];
}

function subcommandItem(
  parent: SlashCommandPaletteItem,
  spec: SubcommandSpec,
  translate: SlashCommandTranslator | undefined
): SlashCommandPaletteItem {
  const command = `${parent.command} ${spec.suffix}`;
  return {
    ...parent,
    command,
    title: translate ? translate(spec.title) : command,
    description: translate ? translate(spec.description) : parent.description,
    argHint: translate && spec.argHintKey ? translate(spec.argHintKey) : spec.argHint
  };
}

function isPlainAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value);
}

function titleMatches(title: string, query: string): boolean {
  const normalized = title.toLowerCase();
  if (!isPlainAscii(query)) return normalized.includes(query);
  return query.length >= 2 && normalized.split(/[^a-z0-9]+/).some((word) => word.startsWith(query));
}

/**
 * No row is highlighted until the person arrows or clicks.
 *
 * Opening on a guessed row makes Enter look like it runs something the
 * person never chose, so the palette starts with no active option.
 */
export const NO_SELECTED_COMMAND = -1;

export function readRecentSlashCommands(storage: SlashCommandStorageLike | null = browserStorage()): string[] {
  if (!storage) {
    return [];
  }
  try {
    const parsed = JSON.parse(storage.getItem(RECENT_SLASH_COMMANDS_STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.startsWith("/")).slice(0, MAX_RECENT_SLASH_COMMANDS)
      : [];
  } catch {
    return [];
  }
}

export function writeRecentSlashCommands(commands: string[], storage: SlashCommandStorageLike | null = browserStorage()): void {
  if (!storage) {
    return;
  }
  storage.setItem(RECENT_SLASH_COMMANDS_STORAGE_KEY, JSON.stringify(commands.slice(0, MAX_RECENT_SLASH_COMMANDS)));
}

export function updateRecentSlashCommands(command: string, previous: string[]): string[] {
  if (command === "/stop") {
    return previous.slice(0, MAX_RECENT_SLASH_COMMANDS);
  }
  return [command, ...previous.filter((item) => item !== command)].slice(0, MAX_RECENT_SLASH_COMMANDS);
}

/** What a bare `/` lists: recent entries first, then plugin shortcuts, conversation commands, the top few skills, and the way to add more. */
function defaultSlashCommands(commands: SlashCommandPaletteItem[], recentCommands: string[]): SlashCommandPaletteItem[] {
  const ofGroup = (group: SlashCommandGroup) => commands.filter((command) => slashCommandGroup(command) === group);
  const plugins = ofGroup("plugin");
  const chat = ofGroup("chat").sort((left, right) => chatRank(left) - chatRank(right));
  const skills = ofGroup("skill").sort((left, right) => skillRank(left) - skillRank(right) || left.title.localeCompare(right.title));
  const trailing = chat.filter((command) => TRAILING_COMMANDS.has(command.command));
  const listed = [
    ...plugins,
    ...chat.filter((command) => !TRAILING_COMMANDS.has(command.command)),
    ...skills.slice(0, MAX_DEFAULT_SKILLS),
    ...trailing
  ];
  const recent = recentCommands
    .map((name) => commands.find((command) => command.command === name))
    .filter((command): command is SlashCommandPaletteItem => command != null);
  return [...recent, ...listed.filter((command) => !recent.includes(command))];
}

function chatRank(command: SlashCommandPaletteItem): number {
  const index = CHAT_COMMAND_ORDER.indexOf(command.command.split(" ", 1)[0]?.toLowerCase() ?? "");
  return index < 0 ? CHAT_COMMAND_ORDER.length : index;
}

/** The person's own skills come first, then plugin skills, then builtin ones in a fixed order. */
function skillRank(command: SlashCommandPaletteItem): number {
  const source = SKILL_SOURCE_RANK[command.source ?? ""] ?? 1;
  if (source !== SKILL_SOURCE_RANK.builtin) return source * 100;
  const index = BUILTIN_SKILL_ORDER.indexOf(command.skillName ?? "");
  return source * 100 + (index < 0 ? BUILTIN_SKILL_ORDER.length : index);
}

function browserStorage(): SlashCommandStorageLike | null {
  return typeof window === "undefined" ? null : window.localStorage;
}
