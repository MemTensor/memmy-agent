import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { enUSMessages, zhCNMessages } from "../../i18n/messages.js";
import {
  AgentCommandPalette,
  buildSkillSlashPrompt,
  buildVisibleSlashCommands,
  composeSlashCommands,
  filterSlashCommands,
  localizeSlashCommands,
  NO_SELECTED_COMMAND,
  readRecentSlashCommands,
  replaceSlashQuery,
  slashQueryMatch,
  slashQueryFromInput,
  updateRecentSlashCommands,
  writeRecentSlashCommands,
  type SlashCommandPaletteItem,
  type SlashCommandStorageLike
} from "../agent-command-palette.js";

const commands: SlashCommandPaletteItem[] = [
  { command: "/status", title: "Show status", description: "Display runtime status", icon: "activity", argHint: "" },
  { command: "/goal", title: "Goal", description: "Keep working on a goal", icon: "activity", argHint: "[objective]" },
  { command: "/model", title: "Switch model", description: "Switch the active preset", icon: "brain", argHint: "[preset]" },
  { command: "/dream", title: "Run Dream", description: "Trigger memory consolidation", icon: "sparkles", argHint: "" }
];

const skillEntry = (name: string, source?: string, title = name): SlashCommandPaletteItem => ({
  command: `/${name}`, title, description: "", icon: "wand", argHint: "", kind: "skill", skillName: name, ...(source ? { source } : {})
});

describe("AgentCommandPalette", () => {
  it("detects a trailing slash query after arbitrary draft text", () => {
    expect(slashQueryFromInput("/")).toBe("");
    expect(slashQueryFromInput("/his")).toBe("his");
    expect(slashQueryFromInput("/history 5")).toBe("history 5");
    expect(slashQueryFromInput("/GOAL  p")).toBe("goal p");
    expect(slashQueryFromInput("/goal ")).toBe("goal ");
    expect(slashQueryFromInput("/goal\npause")).toBeNull();
    expect(slashQueryFromInput("show /history")).toBe("history");
    expect(slashQueryFromInput("show /weather later", "show /weather".length)).toBe("weather");
    expect(slashQueryFromInput("/weather", 0)).toBeNull();
    expect(slashQueryMatch("before /we after", "before /we".length)).toEqual({
      start: "before ".length, end: "before /we".length, query: "we"
    });
    expect(replaceSlashQuery("before /we after", { start: 7, end: 10, query: "we" }, "/weather "))
      .toEqual({ value: "before /weather after", caret: "before /weather ".length });
    expect(replaceSlashQuery("before/ after", { start: 6, end: 7, query: "" }, "/weather "))
      .toEqual({ value: "before /weather after", caret: "before /weather ".length });
  });

  it("filters by command-name prefix, case-insensitively, or by the start of a word in an English title", () => {
    expect(filterSlashCommands(commands, "go", []).map((command) => command.command)).toEqual(["/goal"]);
    expect(filterSlashCommands(commands, "MoD", []).map((command) => command.command)).toEqual(["/model"]);
    expect(filterSlashCommands(commands, "preset", [])).toEqual([]);
    expect(filterSlashCommands(commands, "oal", [])).toEqual([]);
    // The menu shows names, not commands, so the name has to find its entry.
    expect(filterSlashCommands(commands, "show", []).map((command) => command.command)).toEqual(["/status"]);
    expect(filterSlashCommands(commands, "dream", []).map((command) => command.command)).toEqual([]);
    expect(filterSlashCommands(commands, "s", []).map((command) => command.command)).toEqual(["/status"]);
  });

  it("lists plugins, conversation commands, skills, then the way to add more for a bare slash", () => {
    const builtin = ["/new", "/status", "/model", "/goal", "/project", "/tools"]
      .map((command) => ({ command, title: command, description: "Available command", icon: "activity", argHint: "" }));
    const plugin: SlashCommandPaletteItem = { command: "/teach-mode", title: "录制教学并生成技能", description: "", icon: "activity", argHint: "", synthetic: true, group: "plugin" };
    const available = [...builtin, skillEntry("weather", "builtin", "天气"), plugin];

    expect(filterSlashCommands(available, "", []).map((item) => item.command))
      .toEqual(["/teach-mode", "/new", "/model", "/goal", "/status", "/project", "/weather", "/tools"]);
    for (const command of available) {
      expect(filterSlashCommands(available, slashQueryFromInput(command.command)!, [])).toContainEqual(command);
    }
  });

  it("leaves runtime and channel commands out of the menu, even when searched", () => {
    const hidden = ["/restart", "/history", "/history-dag", "/last-compaction", "/help", "/pairing", "/dream", "/dream-log", "/dream-restore"];
    const available = [...hidden, "/status"].map((command) => ({ command, title: command, description: "", icon: "activity", argHint: "" }));

    expect(filterSlashCommands(available, "", []).map((item) => item.command)).toEqual(["/status"]);
    for (const command of hidden) {
      expect(filterSlashCommands(available, slashQueryFromInput(command)!, [])).toEqual([]);
    }
    expect(filterSlashCommands(available, "pairing ", [])).toEqual([]);
    expect(filterSlashCommands(available, "sta", []).map((item) => item.command)).toEqual(["/status"]);
    expect(filterSlashCommands(available, "", ["/restart", "/status"]).map((item) => item.command)).toEqual(["/status"]);
  });

  it("lists at most five skills for a bare slash: workspace, shared, plugin, then builtin", () => {
    const skills = [
      skillEntry("weather", "builtin"), skillEntry("github", "builtin"), skillEntry("cron", "builtin"),
      skillEntry("computer-history", "builtin"), skillEntry("image-generation", "builtin"), skillEntry("ui-craft", "builtin"),
      skillEntry("office-xlsx", "plugin", "Excel 表格"), skillEntry("weekly-report", "workspace", "整理周报"),
      skillEntry("dingtalk-shared", "agents", "钉钉操作")
    ];
    const bare = filterSlashCommands(skills, "", []).map((item) => item.command);

    expect(bare).toEqual(["/weekly-report", "/dingtalk-shared", "/office-xlsx", "/image-generation", "/computer-history"]);
    expect(filterSlashCommands(skills, "wea", []).map((item) => item.command)).toEqual(["/weather"]);
    expect(filterSlashCommands(skills, "", ["/weather"]).map((item) => item.command)).toEqual(["/weather", ...bare]);
  });

  it("finds entries by a non-ASCII title and keeps name matches nearest the input", () => {
    const available: SlashCommandPaletteItem[] = [
      { command: "/teach-mode", title: "录制教学并生成技能", description: "", icon: "activity", argHint: "", group: "plugin" },
      { command: "/meeting-notes", title: "整理会议录制", description: "", icon: "wand", argHint: "", kind: "skill", skillName: "meeting-notes" },
      { command: "/weather", title: "天气", description: "", icon: "wand", argHint: "", kind: "skill", skillName: "weather" }
    ];
    expect(filterSlashCommands(available, "录制", []).map((item) => item.command)).toEqual(["/teach-mode", "/meeting-notes"]);
    expect(filterSlashCommands(available, "天气", []).map((item) => item.command)).toEqual(["/weather"]);
    expect(filterSlashCommands(available, "天气 明天", [])).toEqual([]);
  });

  it("finds shared skills through description words such as DWS", () => {
    const shared: SlashCommandPaletteItem = {
      ...skillEntry("dingtalk-shared", "agents", "钉钉操作"),
      description: "Use when the user asks for DWS or DingTalk operations."
    };
    const plugin: SlashCommandPaletteItem = {
      command: "/other", title: "Other", description: "DWS helper", icon: "activity", argHint: "", group: "plugin"
    };
    expect(filterSlashCommands([plugin, shared], "dws", []).map((item) => item.command)).toEqual(["/dingtalk-shared"]);
    expect(filterSlashCommands([shared], "dingtalk", []).map((item) => item.command)).toEqual(["/dingtalk-shared"]);
  });

  it("matches every literal subcommand in the same flat candidate list", () => {
    const available = ["/goal", "/model", "/status"].map((command) => ({
      command, title: command, description: "", icon: "activity", argHint: ""
    }));
    const match = (input: string) => filterSlashCommands(available, slashQueryFromInput(input)!, []);
    const expected = {
      "/goal ": ["status", "help", "create", "pause", "resume", "edit", "budget", "budget none", "clear"],
      "/goal budget ": ["none"]
    };
    for (const [prefix, suffixes] of Object.entries(expected)) {
      expect(match(prefix).map((item) => item.command)).toEqual(suffixes.map((suffix) => prefix + suffix).sort((a, b) => b.length - a.length));
      for (const suffix of suffixes) {
        expect(match(prefix + suffix).at(-1)?.command).toBe(prefix + suffix);
        expect(match(prefix + suffix[0]).map((item) => item.command)).toContain(prefix + suffix);
      }
    }
    expect(match("/GOAL   P").map((item) => item.command)).toEqual(["/goal pause"]);
    expect(match("/model ")).toEqual([]);
    expect(match("/goal c").map((item) => item.command)).toEqual(["/goal create", "/goal clear"]);
    expect(match("/goal create")[0]?.argHint).toBe("<objective>");
    for (const input of ["/status 5", "/model fast", "/goal create write tests", "/goal budget 1000", "/goal status ", "/goal my objective"]) {
      expect(match(input)).toEqual([]);
    }
    expect(filterSlashCommands([], "goal p", [])).toEqual([]);
  });

  it("keeps subcommands folded until a space follows the parent command", () => {
    const available = ["/goal", "/pairing", "/model"].map((command) => ({
      command, title: command, description: "", icon: "activity", argHint: ""
    }));
    const match = (query: string) => filterSlashCommands(available, query, []).map((item) => item.command);
    expect(match("g")).toEqual(["/goal"]);
    expect(match("goal")).toEqual(["/goal"]);
    expect(match("goal ")).toEqual([
      "/goal budget none", "/goal status", "/goal create", "/goal resume", "/goal budget",
      "/goal pause", "/goal clear", "/goal help", "/goal edit"
    ]);
    expect(match("goal b")).toEqual(["/goal budget none", "/goal budget"]);
    expect(match("goal budget")).toEqual(["/goal budget none", "/goal budget"]);
    expect(match("goal budget ")).toEqual(["/goal budget none"]);
    expect(match("pairing")).toEqual([]);
    expect(match("model")).toEqual(["/model"]);
    expect(match("model ")).toEqual([]);
    expect(match("")).toEqual(["/model", "/goal"]);
  });

  it("describes each subcommand in the interface language", () => {
    const goal = { command: "/goal", title: "长期目标", description: "让 Agent 持续推进这件事，直到完成。", icon: "activity", argHint: "" };
    const zh = (query: string) => filterSlashCommands([goal], query, [], (key) => zhCNMessages[key]);
    expect(zh("goal p")[0]).toMatchObject({ command: "/goal pause", title: "暂停目标", description: "先停下推进，之后可以继续。", argHint: "" });
    expect(zh("goal cr")[0]).toMatchObject({ command: "/goal create", title: "新建目标", argHint: "<目标内容>" });
    expect(filterSlashCommands([goal], "goal cr", [], (key) => enUSMessages[key])[0]).toMatchObject({ title: "Create goal", argHint: "<objective>" });
    expect(filterSlashCommands([goal], "goal cr", [])[0]).toMatchObject({ title: "/goal create", description: goal.description, argHint: "<objective>" });
  });

  it("places closer prefix matches nearest the input and selects the bottom result", () => {
    const available = ["/weather", "/weather-alerts"].map((command) => ({
      command, title: command, description: "", icon: "activity", argHint: ""
    }));
    for (const query of ["w", "weather"]) {
      const matches = filterSlashCommands(available, query, []);
      expect(matches.map((item) => item.command)).toEqual(["/weather-alerts", "/weather"]);
      // The closest completion sits nearest the input, so it is the last row.
      expect(matches.at(-1)?.command).toBe("/weather");
    }
  });

  it("suggests only the model command, leaving model names as manual arguments", () => {
    const recent = ["/model memmy-account-db8cf6de6ab1-agent", "/model FastModel"];
    for (const query of ["m", "model"]) {
      const matches = filterSlashCommands(commands, query, recent);
      expect(matches.map((item) => item.command)).toEqual(["/model"]);
      expect(matches.at(-1)?.command).toBe("/model");
    }
    expect(filterSlashCommands(commands, "", recent).map((item) => item.command)).toEqual(["/model", "/goal", "/status"]);
    expect(filterSlashCommands(commands, "model ", recent)).toEqual([]);
    for (const query of ["model fa", "model FastModel", "model memmy-account-db8cf6de6ab1-agent"]) {
      expect(filterSlashCommands(commands, query, recent)).toEqual([]);
    }
  });

  it("puts recently used entries at the top of a bare slash without storing /stop", () => {
    const recent = updateRecentSlashCommands("/goal", updateRecentSlashCommands("/stop", ["/model"]));
    expect(recent).toEqual(["/goal", "/model"]);
    const available = ["/new", "/model", "/goal"].map((command) => ({ command, title: command, description: "", icon: "activity", argHint: "" }));
    const skills = [skillEntry("cron", "builtin"), skillEntry("weather", "builtin")];
    expect(filterSlashCommands([...available, ...skills], "", ["/weather", ...recent, "/missing"]).map((command) => command.command))
      .toEqual(["/weather", "/goal", "/model", "/new", "/cron"]);
  });

  it("stores recent commands through localStorage-compatible storage", () => {
    const storage = new MemoryStorage();

    writeRecentSlashCommands(["/weather", "/model"], storage);

    expect(readRecentSlashCommands(storage)).toEqual(["/weather", "/model"]);
  });

  it("shows /stop while streaming or searching, but not in idle default suggestions", () => {
    const stopCommand: SlashCommandPaletteItem = { command: "/stop", title: "Stop", description: "Cancel turn", icon: "square", argHint: "", synthetic: true };

    expect(buildVisibleSlashCommands(commands, false, stopCommand).map((command) => command.command)).not.toContain("/stop");
    expect(buildVisibleSlashCommands([{ ...stopCommand, synthetic: false }, ...commands], true, stopCommand).map((command) => command.command).slice(0, 2)).toEqual(["/stop", "/status"]);
    for (const input of ["/s", "/stop"]) {
      const query = slashQueryFromInput(input)!;
      const visible = buildVisibleSlashCommands([stopCommand, ...commands], false, stopCommand, query);
      const matches = filterSlashCommands(visible, query, []);
      expect(matches.filter((command) => command.command === "/stop")).toEqual([stopCommand]);
    }
    expect(filterSlashCommands(buildVisibleSlashCommands(commands, false, stopCommand, "model"), "model", [])).not.toContainEqual(stopCommand);
  });

  it("does not suggest /new when its description contains Stop", () => {
    const stopCommand: SlashCommandPaletteItem = { command: "/stop", title: "Stop", description: "Cancel turn", icon: "square", argHint: "", synthetic: true };
    const available = [
      ...commands,
      { command: "/new", title: "New chat", description: "Stop the current task and start a fresh conversation.", icon: "square-pen", argHint: "" }
    ];
    for (const isSending of [false, true]) {
      for (const [input, expected] of [["/s", ["/status", "/stop"]], ["/stop", ["/stop"]]] as const) {
        const query = slashQueryFromInput(input)!;
        const visible = buildVisibleSlashCommands(available, isSending, stopCommand, query);
        expect(filterSlashCommands(visible, query, []).map((command) => command.command)).toEqual(expected);
      }
    }
  });

  it("localizes builtin command titles and descriptions for Chinese UI", () => {
    const localized = localizeSlashCommands(
      [
        { command: "/new", title: "New", description: "New chat", icon: "square-pen", argHint: "" },
        { command: "/status", title: "Status", description: "Show status", icon: "activity", argHint: "" },
        { command: "/model", title: "Model", description: "Show model", icon: "brain", argHint: "[list|preset]" },
        { command: "/goal", title: "Goal", description: "Start goal", icon: "activity", argHint: "[status|create <objective>|pause]" },
        { command: "/plugin", title: "Plugin", description: "Plugin command", icon: "activity", argHint: "" }
      ],
      "zh-CN",
      (key) => zhCNMessages[key]
    );

    expect(localized).toEqual([
      { command: "/new", title: "新对话", description: "回到空白的输入界面，开始一段新对话。", icon: "square-pen", argHint: "" },
      { command: "/status", title: "上下文用量", description: "查看这段对话已经用了多少上下文。", icon: "activity", argHint: "" },
      { command: "/model", title: "切换模型", description: "选择当前对话使用的模型和思考强度。", icon: "brain", argHint: "" },
      { command: "/goal", title: "长期目标", description: "让 Agent 持续推进这件事，直到完成。", icon: "activity", argHint: "" },
      { command: "/plugin", title: "Plugin", description: "Plugin command", icon: "activity", argHint: "" }
    ]);
  });

  it("names the shipped skills in either language and keeps other skills as the agent reports them", () => {
    const skill = (name: string, title: string): SlashCommandPaletteItem => ({
      command: `/${name}`, title, description: "Model-facing trigger text.", icon: "wand", argHint: "", kind: "skill", skillName: name
    });
    const input = [skill("cron", "Cron"), skill("office-xlsx", "Office XLSX"), skill("weekly-report", "整理周报")];
    expect(localizeSlashCommands(input, "zh-CN", (key) => zhCNMessages[key]).map(({ title, description }) => [title, description])).toEqual([
      ["定时任务", "设置提醒，或定期自动执行的任务。"],
      ["Excel 表格", "创建、阅读或修改 Excel 表格。"],
      ["整理周报", "Model-facing trigger text."]
    ]);
    expect(localizeSlashCommands(input, "en-US", (key) => enUSMessages[key])[0]).toMatchObject({ title: "Scheduled tasks" });
  });

  it("leaves skills that a plugin command or a command name already owns out of the palette", () => {
    const plugin: SlashCommandPaletteItem = { command: "/teach-mode", title: "录制教学并生成技能", description: "", icon: "activity", argHint: "", synthetic: true };
    const skill = (name: string): SlashCommandPaletteItem => ({ command: `/${name}`, title: name, description: "", icon: "wand", argHint: "", kind: "skill", skillName: name });
    const composed = composeSlashCommands(
      [plugin],
      [commands[0]!, skill("teach-mode"), skill("status"), skill("weather")],
      ["teach-mode"]
    );
    expect(composed.map((item) => [item.command, item.group ?? item.kind ?? "builtin"])).toEqual([
      ["/teach-mode", "plugin"],
      ["/status", "builtin"],
      ["/weather", "skill"]
    ]);
  });

  it("gives every known entry an icon that matches what it does", () => {
    const entry = (command: string, extra: Partial<SlashCommandPaletteItem> = {}): SlashCommandPaletteItem =>
      ({ command, title: command, description: "", icon: "activity", argHint: "", ...extra });
    const iconOf = (item: SlashCommandPaletteItem) => renderToString(<AgentCommandPalette commands={[item]} heading="" selectedIndex={0} onSelect={() => undefined} />)
      .match(/lucide-([a-z0-9-]+)/)?.[1];
    expect(iconOf(entry("/goal"))).toBe("target");
    expect(iconOf(entry("/goal pause"))).toBe("pause");
    expect(iconOf(entry("/new"))).toBe("message-square-plus");
    expect(iconOf(entry("/model"))).toBe("cpu");
    expect(iconOf(entry("/project"))).toBe("folder-open");
    expect(iconOf(entry("/tools"))).toBe("puzzle");
    expect(iconOf(entry("/status"))).toBe("gauge");
    expect(iconOf(entry("/weather", { kind: "skill", skillName: "weather", icon: "wand" }))).toBe("cloud-sun");
    expect(iconOf(entry("/office-xlsx", { kind: "skill", skillName: "office-xlsx", icon: "wand" }))).toBe("file-spreadsheet");
    expect(iconOf(entry("/weekly-report", { kind: "skill", skillName: "weekly-report", icon: "wand" }))).toBe("wand-sparkles");
    expect(iconOf(entry("/dingtalk-shared", { kind: "skill", skillName: "dingtalk-shared", source: "agents", icon: "wand" }))).toBe("wand-sparkles");
    expect(iconOf(entry("/teach-mode", { icon: "disc", group: "plugin" }))).toBe("disc");
    expect(iconOf(entry("/unknown-plugin", { icon: "not-an-icon", group: "plugin" }))).toBe("activity");
  });

  it("sends skill and Agent-routed plugin shortcuts anywhere as explicit skill references", () => {
    const palette: SlashCommandPaletteItem[] = [
      commands[0]!,
      { command: "/weather", title: "天气", description: "", icon: "wand", argHint: "", kind: "skill", skillName: "weather" }
    ];
    expect(buildSkillSlashPrompt("/weather 明天北京\n要带伞吗", palette)).toBe("$weather 明天北京\n要带伞吗");
    expect(buildSkillSlashPrompt("  /WEATHER  ", palette)).toBe("$weather");
    expect(buildSkillSlashPrompt("/status", palette)).toBeNull();
    expect(buildSkillSlashPrompt("看看 /weather", palette)).toBe("看看 $weather");
    expect(buildSkillSlashPrompt("先 /weather 后 /WEATHER", palette)).toBe("先 $weather 后 $weather");
    expect(buildSkillSlashPrompt("先 /teach-mode 后 /weather", [
      ...palette, { command: "/teach-mode", title: "教学", description: "", icon: "activity", argHint: "", group: "plugin", skillName: "teach-mode" }
    ])).toBe("先 $teach-mode 后 $weather");
    expect(buildSkillSlashPrompt("$teach-mode 开始 /weather", palette)).toBe("$teach-mode 开始 $weather");
    expect(buildSkillSlashPrompt("/weather-report", palette)).toBeNull();
  });

  it("names known plugin commands in the interface language", () => {
    const command = { command: "/literature-review", title: "Literature Review", description: "Create or continue an evidence-grounded literature review.", icon: "book-open", argHint: "<topic>" };
    expect(localizeSlashCommands([command], "zh-CN", (key) => zhCNMessages[key])[0]).toEqual({
      ...command, title: "文献综述", description: "创建或继续基于文献证据的文献综述。", argHint: "<主题>"
    });
    expect(localizeSlashCommands([command], "en-US", (key) => enUSMessages[key])[0]).toEqual(command);
    expect(command.title).toBe("Literature Review");

    // The Teach manifest only has a Chinese name.
    const teach = { command: "/teach-mode", title: "录制教学并生成技能", description: "录制你接下来演示的电脑操作", icon: "disc", argHint: "" };
    expect(localizeSlashCommands([teach], "en-US", (key) => enUSMessages[key])[0]).toMatchObject({ title: "Record a demo and create a skill" });
    expect(localizeSlashCommands([teach], "zh-CN", (key) => zhCNMessages[key])[0]).toMatchObject({ title: "录制教学并生成技能" });
  });

  it("uses Memmy's wording for builtin commands in English too, and hides Model and Goal argument hints", () => {
    const localized = localizeSlashCommands(
      [
        { command: "/goal", title: "Goal", description: "Start goal", icon: "activity", argHint: "[status|create <objective>|pause]" },
        { command: "/model", title: "Model", description: "Show model", icon: "brain", argHint: "[list|preset]" },
        { command: "/new", title: "New", description: "New chat", icon: "square-pen", argHint: "" }
      ],
      "en-US",
      (key) => enUSMessages[key]
    );

    expect(localized[0]).toMatchObject({ title: "Long-running goal", description: "Have the Agent keep working on this until it is done.", argHint: "" });
    expect(localized[1]).toMatchObject({ title: "Switch model", description: "Choose the model and thinking level for this chat.", argHint: "" });
    // "/new" now returns to a blank composer rather than clearing the chat, so the agent's text no longer fits.
    expect(localized[2]).toMatchObject({ title: "New chat", description: "Go back to a blank composer and start a new chat." });
  });

  it("renders each entry on one row: icon, name, then description, without the command itself", () => {
    const html = renderToString(<AgentCommandPalette commands={commands.slice(0, 2)} heading="Commands" selectedIndex={1} onSelect={() => undefined} />);

    expect(html).toContain('role="listbox"');
    expect(html).toContain('role="option"');
    expect(html).toContain("Commands");
    expect(html).toContain("aria-labelledby=");
    expect(html).not.toContain('role="group"');
    expect(html.indexOf(">Show status<")).toBeLessThan(html.indexOf(">Display runtime status<"));
    // The command is kept only as data for lookups, not shown.
    expect(html).not.toContain(">/status<");
    expect(html).not.toContain(">/goal<");
    expect(html).not.toContain("[objective]");
    expect(html).not.toContain("font-mono");
    expect(html).toContain('data-command="/goal"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("w-full");
    expect(html).toContain("max-height:min(326px, calc(100vh - 260px))");
    expect(html).toContain("height:40px;box-sizing:border-box");
    expect(html).toContain("rounded-card");
    expect(html).toContain("flex items-center gap-2 ");
    expect(html).toContain("truncate text-[12px] font-medium text-text-ink");
    expect(html).toContain("truncate text-[12px] text-text-ink/50");
    expect(html).toContain("lucide-gauge");
    expect(html).not.toContain("grid-template-columns");

    // Opening the palette highlights nothing until the person arrows or clicks.
    const unselected = renderToString(<AgentCommandPalette commands={commands.slice(0, 2)} heading="Commands" selectedIndex={NO_SELECTED_COMMAND} onSelect={() => undefined} />);
    expect(unselected).not.toContain('aria-selected="true"');
    expect(unselected.match(/aria-selected="false"/g)).toHaveLength(2);
  });

  it("lists plugins, skills, and commands as one list, without headings or type tags", () => {
    const entries: SlashCommandPaletteItem[] = [
      { command: "/teach-mode", title: "录制教学并生成技能", description: "", icon: "activity", argHint: "", group: "plugin" },
      { command: "/weather", title: "天气", description: "", icon: "wand", argHint: "", kind: "skill", skillName: "weather" },
      { command: "/new", title: "新对话", description: "", icon: "square-pen", argHint: "" }
    ];
    const html = renderToString(<AgentCommandPalette commands={entries} heading="指令" selectedIndex={0} onSelect={() => undefined} />);

    expect(html).not.toContain('role="group"');
    expect(html.match(/role="option"/g)).toHaveLength(3);
    expect(html).toMatch(/<span id="[^"]+" class="sr-only">指令<\/span>/);
    expect(html).not.toContain("rounded-sm bg-canvas-oat/70");
    expect(html).toContain("lucide-cloud-sun");
  });
});

class MemoryStorage implements SlashCommandStorageLike {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}
