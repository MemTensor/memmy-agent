import { describe, expect, it } from "vitest";
import {
  applicationsFromMarkdown,
  compactEventEvidence,
  isNarrated,
  MAX_EVIDENCE_CHARS,
} from "../../../../src/tools/computer-history/mac/summary-writer.js";

const summary = [
  "---",
  'capture_policy: accessibility_events_and_page_urls_no_screenshots',
  'title: "Computer History 2026-09-08T03-30-00Z"',
  'description: "用户在「Computer History」中完成了一组电脑操作。"',
  "summary_state: pending",
  'applications: ["com.apple.Notes", "com.google.Chrome"]',
  "status: completed",
  "---",
  "",
  "## Memory summary",
  "",
  "用户打开 Notes 并记录了一段内容。",
  "",
  "## Memory summary",
  "",
  "（尚未生成）",
  "",
  "## Citations",
  "",
  "- segments/2026-09-08T03-30-00Z",
  "",
].join("\n");

describe("stored history and event evidence", () => {
  it("recognizes written legacy Markdown and reads its applications", () => {
    expect(isNarrated(summary)).toBe(false);
    expect(isNarrated(summary.replace("summary_state: pending", "summary_state: ready"))).toBe(true);
    expect(applicationsFromMarkdown(summary)).toEqual(["com.apple.Notes", "com.google.Chrome"]);
  });

  it("folds the event stream into activity arcs instead of a transcript", () => {
    const lines = [
      JSON.stringify({ timestamp: "2026-09-08T08:28:18Z", eventType: "mouse_click", application: { name: "钉钉" }, details: { accessibility: { title: "任欣悦: 消息内容" } } }),
      ...Array.from({ length: 40 }, () => JSON.stringify({
        timestamp: "2026-09-08T08:28:31Z", eventType: "text_input",
        application: { name: "Claude" }, details: { characterCount: 1, redacted: true },
      })),
      JSON.stringify({ timestamp: "2026-09-08T08:29:10Z", eventType: "key_press", application: { name: "Claude" }, details: { keys: ["return"] } }),
    ];

    const evidence = compactEventEvidence(lines);

    // Forty keystrokes become one line, not forty.
    expect(evidence.split("\n").filter((l) => l.includes("Claude"))).toHaveLength(1);
    expect(evidence).toContain("typed 40 character(s)");
    expect(evidence).toContain("keys: return");
    // The semantic label is what lets the summary say what happened.
    expect(evidence).toContain("任欣悦: 消息内容");
  });

  it("keeps canonical WeChat messages distinct from the same text seen on screen", () => {
    const message = {
      timestamp: "2026-09-27T12:00:00Z", eventType: "wechat_message",
      application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
      details: { messageId: "account:chat:server:42", senderId: "friend",
        text: "明天十点开会" },
    };
    const evidence = compactEventEvidence([
      JSON.stringify(message), JSON.stringify(message),
      JSON.stringify({ timestamp: "2026-09-27T12:00:10Z", eventType: "accessibility_snapshot",
        application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
        ax: { mode: "fullTree", text: "AXStaticText|||||明天十点开会" } }),
    ]);
    expect(evidence).toContain("WeChat message: friend: 明天十点开会");
    expect(evidence).toContain("on screen: 明天十点开会");
    expect(evidence.match(/WeChat message: friend: 明天十点开会/gu)).toHaveLength(1);
  });

  it("names the chat and whether the user sent the WeChat message", () => {
    const evidence = compactEventEvidence([JSON.stringify({
      timestamp: "2026-09-27T12:00:00Z", eventType: "wechat_message",
      application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
      details: {
        messageId: "account:chat:server:7", senderId: "wxid_me", senderName: "自己",
        fromSelf: true, chatKind: "private", chatName: "小王", text: "谢啦",
      },
    })]);
    expect(evidence).toContain("微信私聊「小王」");
    expect(evidence).toContain("自己：谢啦");
  });

  it("keeps authorized Mac WeChat UI text as screen evidence beside canonical messages", () => {
    const evidence = compactEventEvidence([
      // The sidebar row the user clicked: a contact name plus a message preview.
      JSON.stringify({ timestamp: "2026-09-27T12:00:00Z", eventType: "mouse_click",
        application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
        details: { accessibility: { title: "布布 你好 10:38" } } }),
      // The window's accessibility text may be chat-list chrome, not messages.
      JSON.stringify({ timestamp: "2026-09-27T12:00:05Z", eventType: "accessibility_snapshot",
        application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
        ax: { mode: "fullTree", text: ["AXStaticText|||||孙起、XiaohuiSu", "AXStaticText|||||文件传输助手 09/27"].join("\n") } }),
      // The real message comes from the local database reader.
      JSON.stringify({ timestamp: "2026-09-27T12:00:09Z", eventType: "wechat_message",
        application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
        details: { messageId: "a:c:server:1", fromSelf: true, chatKind: "group", chatName: "群聊123", senderName: "自己", text: "下班了" } }),
    ]);
    expect(evidence).toContain("interacted with: 布布 你好 10:38");
    expect(evidence).toContain("on screen: 孙起、XiaohuiSu");
    expect(evidence).toContain("文件传输助手 09/27");
    // The database message is separately labeled with its verified chat name.
    expect(evidence).toContain("微信群聊「群聊123」");
    expect(evidence).toContain("自己：下班了");
    expect(evidence).toContain("WeChat");
  });

  it("keeps authorized Windows WeChat UIA text as screen evidence too", () => {
    const evidence = compactEventEvidence([
      JSON.stringify({ timestamp: "2026-09-27T12:00:00Z", eventType: "mouse_click",
        application: { name: "Weixin", bundleId: "win32.weixin" },
        details: { accessibility: { title: "张三 在吗 10:38" } } }),
      JSON.stringify({ timestamp: "2026-09-27T12:00:05Z", eventType: "accessibility_snapshot",
        application: { name: "Weixin", bundleId: "win32.weixin" },
        ax: { mode: "fullTree", text: "ControlType.Text|||||李四 下午三点开会" } }),
      JSON.stringify({ timestamp: "2026-09-27T12:00:09Z", eventType: "wechat_message",
        application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
        details: { messageId: "a:c:server:1", fromSelf: true, chatKind: "private", chatName: "王五", senderName: "自己", text: "收到" } }),
    ]);
    expect(evidence).toContain("interacted with: 张三 在吗 10:38");
    expect(evidence).toContain("on screen: 李四 下午三点开会");
    expect(evidence).toContain("微信私聊「王五」");
    expect(evidence).toContain("自己：收到");
  });

  it("self-heals a WeChat name captured before contact sync from the fresh name map", () => {
    const raw = JSON.stringify({ timestamp: "2026-09-27T12:00:00Z", eventType: "wechat_message",
      application: { name: "WeChat", bundleId: "com.tencent.xinWeChat" },
      details: { messageId: "a:c:server:1", conversationId: "7689", senderId: "wxid_zhang",
        chatKind: "group", chatName: "56989921994@chatroom", senderName: "wxid_zhang", fromSelf: false, text: "明天中午吃小炒肉" } });
    // Without a map, only the raw id frozen at capture time is available.
    expect(compactEventEvidence([raw])).toContain("微信群聊「56989921994@chatroom」");
    // A fresher map heals both the chat title and the sender name.
    const healed = compactEventEvidence([raw], { weChatNames: {
      chats: { "7689": { display: "群聊123", kind: "group" } },
      people: { wxid_zhang: "张三" },
    } });
    expect(healed).toContain("微信群聊「群聊123」");
    expect(healed).toContain("张三：明天中午吃小炒肉");
    expect(healed).not.toContain("56989921994@chatroom");
    expect(healed).not.toContain("wxid_zhang");
  });

  it("returns nothing for an empty or unparseable stream", () => {
    expect(compactEventEvidence([])).toBe("");
    expect(compactEventEvidence(["", "not json"])).toBe("");
  });

  it("recovers a label from the enrichment when the click landed on a container", () => {
    const evidence = compactEventEvidence([
      JSON.stringify({
        timestamp: "2026-09-01T01:00:02Z", eventType: "mouse_click",
        application: { name: "Google Chrome" },
        // An anonymous container: the label lives in the enrichment.
        details: { accessibility: { role: "AXGroup", descendants: [{ role: "AXRadioButton", title: "512GB" }] } },
      }),
      JSON.stringify({
        timestamp: "2026-09-01T01:00:03Z", eventType: "mouse_click",
        application: { name: "Google Chrome" },
        details: { accessibility: { role: "AXGroup", focused: { role: "AXRadioButton", title: "Silver" } } },
      }),
      JSON.stringify({
        timestamp: "2026-09-01T01:00:04Z", eventType: "page_context",
        application: { name: "Google Chrome" },
        details: { url: "https://www.apple.com/shop/buy-iphone" },
      }),
    ]);

    expect(evidence).toContain("512GB");
    expect(evidence).toContain("Silver");
    expect(evidence).toContain("page: https://www.apple.com/shop/buy-iphone");
  });

});

describe("evidence sent to the model", () => {
  const app = { name: "Claude", bundleId: "com.anthropic.claudefordesktop" };
  const event = (extra: Record<string, unknown>) => JSON.stringify({
    recordType: "human_event", timestamp: "2026-09-11T09:20:00Z", application: app, ...extra,
  });

  it("keeps authorized ordinary input and search queries without exposing redacted text", () => {
    const evidence = compactEventEvidence([
      event({ eventType: "text_input", details: { text: "new API pricing calculator", characterCount: 26, redacted: false, textPurpose: "search_query" } }),
      event({ eventType: "text_input", details: { text: "hidden search", characterCount: 13, redacted: true, textPurpose: "search_query" } }),
      event({ eventType: "text_input", details: { text: "not explicitly permitted", characterCount: 24, textPurpose: "search_query" } }),
      event({ eventType: "text_input", details: { text: "ordinary private draft", characterCount: 22, redacted: false } }),
      event({ eventType: "text_input", details: { text: "api_key=sample-secret-value search documentation", characterCount: 49, redacted: false, textPurpose: "search_query" } }),
    ]);
    expect(evidence).toContain('search query: "new API pricing calculator"');
    expect(evidence).toContain('entered text: "ordinary private draft"');
    expect(evidence).toContain("api_key=[REDACTED] search documentation");
    for (const excluded of ["hidden search", "not explicitly permitted", "sample-secret-value"]) {
      expect(evidence).not.toContain(excluded);
    }
    expect(evidence).toContain("typed 134 character(s)");
  });

  it("labels a Windows UIA value as the current field value and keeps its final state", () => {
    const input = (text: string) => event({ eventType: "text_input", details: {
      text, redacted: false, textSource: "focused_field_value", characterCount: 0,
      accessibility: { role: "AXTextField", identifier: "qt_chat.input" },
    } });
    const lines = [input("请"), input("请明天"), input("请明天发文档")];
    const evidence = compactEventEvidence(lines);
    expect(evidence).toContain('focused field value: "请明天发文档"');
    expect(evidence).not.toContain('entered text: "请明天发文档"');
    expect(evidence).not.toContain('focused field value: "请"');
    expect(compactEventEvidence(lines, { purpose: "retention" })).toContain('focused field value: "请明天发文档"');
  });

  it("includes selected text in model evidence only when the recorder retained it", () => {
    const evidence = compactEventEvidence([
      event({ eventType: "selection_changed", details: { text: "方案 A 已确认", redacted: false } }),
      event({ eventType: "selection_changed", details: { text: "PASSWORD_PROBE", redacted: true } }),
    ]);
    expect(evidence).toContain('selected text: "方案 A 已确认"');
    expect(evidence).not.toContain("PASSWORD_PROBE");
  });

  it("names what was clicked, masking credentials but never a password field's value", () => {
    const evidence = compactEventEvidence([
      event({ eventType: "mouse_click", details: { accessibility: { role: "AXTextField", value: "demo-secret-value-123" } } }),
      event({ eventType: "mouse_click", details: { accessibility: { role: "AXTextArea", value: "notes for the Friday review" } } }),
      event({ eventType: "mouse_click", details: { accessibility: { role: "AXTextField", subrole: "AXSecureTextField", value: "hunter2" } } }),
      event({ eventType: "mouse_click", details: { accessibility: { role: "AXSecureTextField", title: "role password", value: "role secret" } } }),
      event({ eventType: "mouse_click", details: { accessibility: { role: "ControlType.Edit", isPassword: true, description: "provider password", value: "provider secret" } } }),
    ]);
    expect(evidence).not.toContain("demo-secret-value");
    expect(evidence).toContain("notes for the Friday review");
    expect(evidence).not.toMatch(/hunter2|role password|role secret|provider password|provider secret/);
  });

  it("carries what was on screen, not only what was clicked", () => {
    // The window's text was captured all along and never reached the model,
    // which is why a window of reading summarized as "two clicks".
    const evidence = compactEventEvidence([
      event({ eventType: "application_changed", ax: { mode: "fullTree", text: [
        "AXWindow||Claude|||",
        "AXButton||Close|||",
        "AXHeading||Computer History privacy review|||",
        "AXStaticText||||| The redaction emptied the summaries",
      ].join("\n") } }),
      event({ eventType: "selection_changed", ax: { mode: "diffFromPrevious", text: [
        "- AXStaticText||||| The redaction emptied the summaries",
        "+ AXStaticText||||| Feed the window text to the model",
      ].join("\n") } }),
    ]);
    expect(evidence).toContain("on screen:");
    expect(evidence).toContain("Computer History privacy review");
    expect(evidence).toContain("The redaction emptied the summaries");
    // A diff contributes what came into view, not what left it.
    expect(evidence).toContain("Feed the window text to the model");
    expect(evidence).toContain("Close");
  });

  it("carries Windows 11 UIA text into the same summary evidence", () => {
    const evidence = compactEventEvidence([JSON.stringify({
      recordType: "human_event", eventType: "application_changed", timestamp: "2026-09-11T09:20:00Z",
      application: { name: "Notepad", bundleId: "win32.notepad" },
      ax: { mode: "fullTree", text: [
        "ControlType.Window||Notepad|||",
        "ControlType.Button||Close|||",
        "ControlType.Text||项目计划|||",
        "ControlType.Edit||正文|||周五完成 Windows 11 验证",
      ].join("\n") },
    })]);
    expect(evidence).toContain("项目计划");
    expect(evidence).toContain("周五完成 Windows 11 验证");
    expect(evidence).toContain("Close");
  });

  it("keeps readable names and values from unfamiliar UIA roles and buttons, except password controls", () => {
    const evidence = compactEventEvidence([event({ eventType: "accessibility_snapshot", ax: {
      mode: "fullTree", text: [
        "ControlType.Custom||Qt message|||请明天发文档",
        "ControlType.Button||Close|||",
        "ControlType.Button||消息气泡：请明天发文档|||",
        "ControlType.Button||Status|||已发送",
        "ControlType.Edit|AXSecureTextField|Password|||PASSWORD_PROBE",
      ].join("\n"),
    } })]);
    expect(evidence).toContain("Qt message");
    expect(evidence).toContain("请明天发文档");
    expect(evidence).toContain("已发送");
    expect(evidence).toContain("Close");
    expect(evidence).toContain("消息气泡：请明天发文档");
    expect(evidence).not.toContain("PASSWORD_PROBE");
  });

  it("does not resend what an application already showed", () => {
    const snapshot = { mode: "fullTree", text: "AXStaticText||||| The same sidebar" };
    const other = { name: "Notes", bundleId: "com.apple.Notes" };
    const evidence = compactEventEvidence([
      event({ eventType: "application_changed", ax: snapshot }),
      JSON.stringify({ recordType: "human_event", timestamp: "2026-09-11T09:21:00Z", application: other, eventType: "mouse_click", details: {} }),
      event({ eventType: "application_changed", ax: snapshot }),
    ]);
    expect(evidence.match(/The same sidebar/g)).toHaveLength(1);
  });

  it("keeps repeated readable text when it reappears or is seen in another window", () => {
    const line = "AXButton||收到|||";
    const evidence = compactEventEvidence([
      event({ eventType: "accessibility_snapshot", ax: { mode: "fullTree", windowKey: "chat-a", text: line } }),
      event({ eventType: "accessibility_snapshot", ax: { mode: "diffFromPrevious", windowKey: "chat-a", text: `- ${line}` } }),
      event({ eventType: "accessibility_snapshot", ax: { mode: "diffFromPrevious", windowKey: "chat-a", text: `+ ${line}` } }),
      event({ eventType: "accessibility_snapshot", ax: { mode: "fullTree", windowKey: "chat-b", text: line } }),
    ]);
    expect(evidence.match(/收到/gu)).toHaveLength(3);
  });

  it("samples a long single-app window through its final decision in the compacted evidence", async () => {
    const lines = Array.from({ length: 200 }, (_, index) => event({
      eventType: "accessibility_snapshot",
      timestamp: new Date(Date.parse("2026-09-11T09:20:00Z") + index * 2_000).toISOString(),
      ax: { mode: "fullTree", text: `AXStaticText||||| ${index === 0
        ? "WINDOW_START_CONTEXT: reviewing deployment choices"
        : index === 199 ? "DECISION_NOTE_218: approved release at 18:00"
        : `STATE_${index}_ ${"Reviewing the current release proposal. ".repeat(4)}`}` },
    }));
    const evidence = compactEventEvidence(lines);
    expect(evidence.length).toBeLessThanOrEqual(MAX_EVIDENCE_CHARS);
    expect(evidence).toContain("WINDOW_START_CONTEXT");
    expect(evidence).toContain("DECISION_NOTE_218");
    const states = [...evidence.matchAll(/STATE_(\d+)_/gu)].map((match) => Number(match[1]));
    for (const [from, to] of [[1, 50], [50, 100], [100, 150], [150, 199]]) {
      expect(states.some((index) => index >= from && index < to)).toBe(true);
    }
  });

  it("keeps the first and final arcs when the window contains more than forty", () => {
    const evidence = compactEventEvidence(Array.from({ length: 81 }, (_, index) => event({
      application: { name: `Application ${index}` },
      eventType: "accessibility_snapshot",
      ax: { mode: "fullTree", text: `AXStaticText||||| ARC_${index}_ ${index === 80 ? "DECISION_NOTE_218" : "Reviewing the proposal"}` },
    })));
    expect(evidence.length).toBeLessThanOrEqual(MAX_EVIDENCE_CHARS);
    expect(evidence).toContain("ARC_0_");
    expect(evidence).toContain("ARC_80_ DECISION_NOTE_218");
    const arcs = [...evidence.matchAll(/ARC_(\d+)_/gu)].map((match) => Number(match[1]));
    expect(arcs).toHaveLength(40);
    for (const [from, to] of [[0, 20], [20, 40], [40, 60], [60, 81]]) {
      expect(arcs.some((index) => index >= from && index < to)).toBe(true);
    }
    expect(arcs).toEqual([...arcs].sort((left, right) => left - right));
    expect(evidence).toContain("\n…\n");
  });

  it("returns unused space from short arcs to the substantive window", () => {
    const evidence = compactEventEvidence([
      event({ application: { name: "Launcher" }, eventType: "mouse_click", details: {} }),
      ...Array.from({ length: 100 }, (_, index) => event({
        eventType: "accessibility_snapshot",
        ax: { mode: "fullTree", text: `AXStaticText||||| NOTE_${index}_ ${"Release review notes. ".repeat(6)}` },
      })),
    ]);
    expect(evidence.length).toBeGreaterThan(MAX_EVIDENCE_CHARS * 0.9);
    expect(evidence.length).toBeLessThanOrEqual(MAX_EVIDENCE_CHARS);
    expect(evidence).toContain("Launcher — 1 click(s)");
    expect(evidence).toContain("NOTE_0_");
    expect(evidence).toContain("NOTE_99_");
  });

  it("budgets long URLs and action labels without crowding out late arcs or leaking credentials", async () => {
    const lines = Array.from({ length: 60 }, (_, index) => [
      ...Array.from({ length: 8 }, (_, page) => event({
        application: { name: `Browser ${index}` }, eventType: "page_context",
        details: { url: `https://example.com/${index}/${page}/${"long-path/".repeat(500)}?api_key=sample-secret-value` },
      })),
      event({ application: { name: `Browser ${index}` }, eventType: "mouse_click", details: {
        accessibility: { value: `${"long document title ".repeat(60)} api_key=another-secret-value` },
      } }),
      event({ application: { name: `Browser ${index}` }, eventType: "accessibility_snapshot",
        ax: { mode: "fullTree", text: `AXStaticText||||| STATE_${index}_ ${index === 59 ? "DECISION_NOTE_218" : "Reviewed proposal"}` },
      }),
    ]).flat();
    const evidence = compactEventEvidence(lines);
    expect(evidence.length).toBeLessThanOrEqual(MAX_EVIDENCE_CHARS);
    expect(evidence).toContain("Browser 0");
    expect(evidence).toContain("Browser 59");
    expect(evidence).toContain("STATE_59_ DECISION_NOTE_218");
    expect(evidence).not.toContain("sample-secret-value");
    expect(evidence).not.toContain("another-secret-value");
  });

  it("preserves final states inside long screen fields and beyond early action labels", () => {
    const evidence = compactEventEvidence([
      ...Array.from({ length: 12 }, (_, index) => event({ eventType: "mouse_click", details: {
        accessibility: { title: `ACTION_${index}_ ${index === 11 ? "Release approved" : "Review draft"}` },
      } })),
      event({ eventType: "accessibility_snapshot", ax: { mode: "fullTree", text:
        `AXStaticText||||| DOCUMENT_START ${"intermediate discussion ".repeat(100)} DECISION_NOTE_218` } }),
    ]);
    expect(evidence).toContain("ACTION_0_");
    expect(evidence).toContain("ACTION_11_ Release approved");
    expect(evidence).toContain("DOCUMENT_START");
    expect(evidence).toContain("DECISION_NOTE_218");
  });

});
