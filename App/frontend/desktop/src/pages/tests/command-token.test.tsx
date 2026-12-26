import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  buildCommandTokenCatalog,
  buildSentMessageTokenCatalog,
  leadingCommandToken,
  splitCommandTokens,
  type SlashCommandPaletteItem
} from "../agent-command-palette.js";
import { CommandTokenCatalogContext, CommandTokenText } from "../command-token.js";
import { messageCatalogs } from "../../i18n/messages.js";

const entries: SlashCommandPaletteItem[] = [
  { command: "/teach-mode", title: "录制教学并生成技能", description: "", icon: "disc", argHint: "", group: "plugin", skillName: "teach-mode" },
  { command: "/weather", title: "天气", description: "", icon: "wand", argHint: "", kind: "skill", skillName: "weather" },
  { command: "/teach-mode", title: "teach-mode", description: "", icon: "wand", argHint: "", kind: "skill", skillName: "teach-mode" },
  { command: "/new", title: "新对话", description: "", icon: "square-pen", argHint: "" }
];
const catalog = buildCommandTokenCatalog(entries);

describe("command tokens", () => {
  it("covers skills and plugin commands, preferring the plugin's name for the skill it starts", () => {
    expect([...catalog.byCommand.keys()]).toEqual(["/teach-mode", "/weather"]);
    expect(catalog.bySkill.get("teach-mode")?.title).toBe("录制教学并生成技能");
    expect(catalog.bySkill.get("weather")?.title).toBe("天气");
  });

  it("finds a chosen command at the start of a draft once a space or line break follows it", () => {
    expect(leadingCommandToken("/weather 明天", catalog)).toMatchObject({ prefix: "/weather ", info: { title: "天气" } });
    expect(leadingCommandToken("/WEATHER\n明天", catalog)).toMatchObject({ prefix: "/WEATHER\n" });
    expect(leadingCommandToken("/weather", catalog)).toBeNull();
    expect(leadingCommandToken("/new 你好", catalog)).toBeNull();
    expect(leadingCommandToken("看 /weather 明天", catalog)).toBeNull();
  });

  it("reads `$name` and a leading `/name` in a sent message as the same token, and leaves other text alone", () => {
    const describe = (text: string) => splitCommandTokens(text, catalog)
      .map((segment) => segment.kind === "token" ? `[${segment.info.title}]` : segment.text).join("");
    expect(describe("$weather 明天北京要带伞吗")).toBe("[天气] 明天北京要带伞吗");
    expect(describe("/weather 明天北京要带伞吗")).toBe("[天气] 明天北京要带伞吗");
    expect(describe("$teach-mode")).toBe("[录制教学并生成技能]");
    expect(describe("预算 $100，$unknown-skill 和 $weather-report 不动")).toBe("预算 $100，$unknown-skill 和 $weather-report 不动");
  });

  it("renders the token with its icon and name, without `$`", () => {
    const html = renderToString(
      <CommandTokenCatalogContext.Provider value={catalog}>
        <CommandTokenText text="$teach-mode 录一下报销流程" />
      </CommandTokenCatalogContext.Provider>
    );
    expect(html).toContain('class="command-token"');
    expect(html).toContain("lucide-disc");
    expect(html).toContain("录制教学并生成技能");
    expect(html).toContain("录一下报销流程");
    expect(html).not.toContain("$teach-mode");
    // Without a catalog the text is shown as sent.
    expect(renderToString(<CommandTokenText text="$teach-mode 录一下" />)).toBe("$teach-mode 录一下");
  });

  it("keeps a sent Teach Mode reference styled after the live plugin command disappears", () => {
    const liveCatalog = buildCommandTokenCatalog([]);
    const sentCatalog = buildSentMessageTokenCatalog([], (key) => messageCatalogs["zh-CN"][key]);
    expect(leadingCommandToken("/teach-mode 录制", liveCatalog)).toBeNull();

    const html = renderToString(
      <CommandTokenCatalogContext.Provider value={sentCatalog}>
        <CommandTokenText text=" $teach-mode 录制我接下来的电脑操作，结束后整理成可复用的技能" />
      </CommandTokenCatalogContext.Provider>
    );
    expect(html).toContain('data-command="/teach-mode"');
    expect(html).toContain("lucide-disc");
    expect(html).toContain("录制教学并生成技能");
    expect(html).not.toContain("$teach-mode");
    expect(splitCommandTokens("$100 和 $unknown-skill", sentCatalog))
      .toEqual([{ kind: "text", text: "$100 和 $unknown-skill" }]);
  });

  it("uses a live plugin title before the sent-message fallback", () => {
    const sentCatalog = buildSentMessageTokenCatalog(
      [{ ...entries[0]!, title: "当前插件名称" }],
      (key) => messageCatalogs["zh-CN"][key]
    );
    expect(sentCatalog.bySkill.get("teach-mode")?.title).toBe("当前插件名称");
  });
});
