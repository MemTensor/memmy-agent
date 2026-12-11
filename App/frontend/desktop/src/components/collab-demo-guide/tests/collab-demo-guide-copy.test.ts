/**
 * The words on the explanation cards: not one of them may miss a placeholder.
 *
 * `formatMessage` replaces only the values passed in, so a missing `{name}` stays in the sentence as it is — a
 * screen once printed "{name}'s question" onto its card that way. Every substate and both languages have their
 * card generated here, asserting that the body contains no literal `{`; the four tour steps and the sentence that
 * carries no name are pinned down along the way.
 */
import { describe, expect, it } from "vitest";
import { formatMessage, messageCatalogs, type MessageKey } from "../../../i18n/messages.js";
import { DEMO_GUIDE_COPY_FALLBACK, type DemoGuidePhase, type DemoGuideState } from "../../../app/collab-demo-guide-store.js";
import { demoGuideCard, demoGuideTourCard } from "../collab-demo-guide-overlay.js";

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

/** A sentence from the real catalogue: the same function as t() in the interface, which throws on a missing key
 * instead of quietly returning an empty string. */
function translate(language: "zh-CN" | "en-US"): Translate {
  return (key, values) => {
    const template = messageCatalogs[language][key];
    if (typeof template !== "string" || template.length === 0) {
      throw new Error(`missing message: ${language} ${String(key)}`);
    }
    return formatMessage(template, values);
  };
}

/** Every substate of the guide: after a step is removed they all still have to be looked at one by one. */
const PHASES: DemoGuidePhase[] = [
  "create-project",
  "joined",
  "tour-board",
  "tour-tabs",
  "tour-associate",
  "tour-associate-pick",
  "tour-new-task",
  "task-row",
  "reader",
  "compose",
  "reply-waiting",
  "reply-done",
  "ask-compose",
  "ask-waiting",
  "ask-done",
  "help-waiting",
  "help-dialog",
  "help-running",
  "help-done",
  "help-rejected",
  "complete"
];

function stateFor(phase: DemoGuidePhase): DemoGuideState {
  return {
    status: "active",
    phase,
    projectId: "cloud-1",
    localProjectId: "local-1",
    memberUserId: "9001",
    memberName: "小饭团",
    copy: DEMO_GUIDE_COPY_FALLBACK,
error: null,
    done: { task: false, ask: false, help: false },
    skipped: { task: false, ask: false, help: false },
    taskChatId: null,
    askSeen: false,
    askRequestId: null,
    askThreadId: null,
    askDelivered: false,
    scan: { status: "done", count: 12 },
    prefill: null,
    endReason: null,
    cloudEnded: false
  };
}

describe("the demo guide copy", () => {
  it("never prints a raw placeholder on the card", () => {
    for (const language of ["zh-CN", "en-US"] as const) {
      const t = translate(language);
      const cards = [
        ...PHASES.map((phase) => demoGuideCard(stateFor(phase), t)),
        // The tour takes its copy by index: all four steps must exist, and none may fall back to an empty string.
        ...[0, 1, 2, 3].map((index) => demoGuideTourCard(index, t))
      ];
      for (const card of cards) {
        for (const text of [card.title, card.body, card.status, card.badge, card.stepName]) {
          if (text === null) continue;
          expect(text, `${language} ${card.stepName ?? ""}`).not.toContain("{");
        }
      }
    }
  });

  it("keeps the approved wording for the step whose name is written out", () => {
    const t = translate("zh-CN");
    // A sentence that carries no name still does not hard-code a wording: a running status only says the result goes
    // back to the requester.
    expect(demoGuideCard(stateFor("help-running"), t).status)
      .toBe("正在本机执行，完成后结果会回传给小饭团。");
  });

  it("never says the member's own computer is running the second step", () => {
    // The guide sends the second step's request itself and the cloud replays it: Xiaofantuan is only an identity,
    // no machine runs anything on his behalf, there is no "after he confirms" step either, and no agent has to run
    // the command line.
    const zh = translate("zh-CN");
    const en = translate("en-US");
    expect(demoGuideCard(stateFor("ask-compose"), zh).body)
      .toBe("签到表在小饭团那边，请他帮忙查一下。点发送就会向他发出协助请求，结果会回写到这条任务。");
    expect(demoGuideCard({ ...stateFor("ask-waiting"), askSeen: true }, zh).status)
      .toBe("协助请求已发出，正在等小饭团返回结果…");
    expect(demoGuideCard({ ...stateFor("ask-waiting"), askSeen: true, askDelivered: true }, zh).status)
      .toBe("结果已回到这条任务，正在等 Agent 接着回复…");
    // The assist record is deleted when the guide ends, so the card cannot say "the full execution record is in the
    // assist".
    expect(demoGuideCard(stateFor("ask-done"), zh).body)
      .toBe("查询结果直接回到任务里，不需要对方手动发送文件。");

    expect(demoGuideCard(stateFor("ask-compose"), en).body)
      .toBe("The sign-in sheet is on Xiaofantuan's side. Ask him to look it up: pressing send sends the assist request, and the result comes back into this task.");
    expect(demoGuideCard({ ...stateFor("ask-waiting"), askSeen: true }, en).status)
      .toBe("Request sent; waiting for Xiaofantuan to send the result back…");
    expect(demoGuideCard(stateFor("ask-done"), en).body)
      .toBe("The answer comes back into the task itself; no one has to send a file by hand.");
  });

  it("keeps the five tour steps in the approved words", () => {
    const zh = [0, 1, 2, 3, 4].map((index) => demoGuideTourCard(index, translate("zh-CN")));
    expect(zh.map((card) => card.stepName)).toEqual(["任务列表", "请求协助", "关联任务", "关联会话", "新建任务"]);
    // The "Request help" stop uses one short sentence: where to click, who runs it afterwards, where the result lands.
    expect(zh.map((card) => card.body)).toEqual([
      "成员共享的任务都在这里。每项任务的完整对话与进展都能读到，也可以接着往下推进，不用反复同步背景。",
      "成员那边的本地文件或环境无法访问时，点击「请求协助」可以让对方本地的Agent帮助你执行任务，执行结果自动回传",
      "你在 Claude Code、Cursor 等外部工具里做的工作，成员默认看不到。把那段会话关联进项目，成员就能读到完整上下文并接着处理，不用再讲一遍；关联整个分组后，该分组新增的会话也会自动进入项目。",
      "之后可以在这里选择对应的会话内容，共享给其他成员，不过这次我们先进入下面的环节吧。",
      "需要开展新工作时，从这里新建任务。项目内新建的任务默认对成员可见，方便他们查看进展、接着推进或发起协助。"
    ]);
    // Only "Request help" is bold: it is exactly the word written on that button.
    expect(zh[1]?.bodyParts?.filter((part) => part.strong).map((part) => part.text)).toEqual(["请求协助"]);
    expect(zh[1]?.bodyParts?.map((part) => part.text).join("")).toBe(zh[1]?.body);
    const en = [0, 1, 2, 3, 4].map((index) => demoGuideTourCard(index, translate("en-US")));
    expect(en.map((card) => card.stepName)).toEqual(["Task list", "Request help", "Linked tasks", "Linked sessions", "New task"]);
    expect(en.map((card) => card.body)).toEqual([
      "Tasks shared by members live here. You can read each task's full conversation and progress, and carry on from where it stopped without briefing each other again.",
      "When a member's local files or environment can't be reached, click Request help and the agent on her computer runs the task for you, with the result sent back automatically.",
      "Work you did in Claude Code, Cursor and other external tools is invisible to members by default. Link that session to the project and members can read the full context and carry on, without you retelling it. Link a whole group and its new sessions come in automatically.",
      "Later you can pick which sessions to share with members here. For now, let's move on to the next part.",
      "Start new work here. New tasks in this project are visible to members by default, so they can follow progress, carry on, or ask for assistance."
    ]);
  });

  it("asks for the authorization on the link-session step before it can scan anything", () => {
    const zh = translate("zh-CN");
    // Not authorized: the dialog only gives the authorization note, and the main button is "Authorize and view"
    // rather than "Next".
    const locked = demoGuideCard({ ...stateFor("tour-associate-pick"), scan: { status: "locked", count: 0 } }, zh);
    expect(locked.action).toBe("grant");
    expect(locked.actionDisabled).toBe(false);
    expect(locked.status).toBe("关联会话要读取这台电脑上的 Agent 记录，先授权一次即可。");

    // Authorizing: the same button is greyed out so it cannot be clicked twice.
    const granting = demoGuideCard({ ...stateFor("tour-associate-pick"), scan: { status: "granting", count: 0 } }, zh);
    expect(granting.action).toBe("next");
    expect(granting.actionDisabled).toBe(true);
    expect(granting.status).toBe("正在接入这台电脑上的 Agent…");

    // The English copy moves with it.
    const en = demoGuideCard({ ...stateFor("tour-associate-pick"), scan: { status: "locked", count: 0 } }, translate("en-US"));
    expect(en.action).toBe("grant");
    expect(en.status).toBe("Linking sessions reads this computer's agent history. Authorize once to look.");
  });

  it("holds the next button on the link-session step until the scan has a result", () => {
    const zh = translate("zh-CN");
    // Scanning: the button is greyed out, the card says a scan is running, and the main button still reads "Next".
    const scanning = demoGuideCard({ ...stateFor("tour-associate-pick"), scan: { status: "scanning", count: 0 } }, zh);
    expect(scanning.actionDisabled).toBe(true);
    expect(scanning.status).toBe("正在扫描这台电脑上的历史会话…");
    expect(scanning.action).toBe("next");
    // Sessions found: a count is given and the button becomes usable.
    const done = demoGuideCard({ ...stateFor("tour-associate-pick"), scan: { status: "done", count: 7 } }, zh);
    expect(done.actionDisabled).toBe(false);
    expect(done.status).toBe("已扫描到 7 个会话");
    // Finding none counts as a result too: the button does not stay greyed out forever.
    const empty = demoGuideCard({ ...stateFor("tour-associate-pick"), scan: { status: "done", count: 0 } }, zh);
    expect(empty.actionDisabled).toBe(false);
    expect(empty.status).toBe("这台电脑上暂时没有可以关联的会话。");
  });

  it("names the three experience steps the way the prototype does", () => {
    const names = (language: "zh-CN" | "en-US") => [1, 2, 3]
      .map((step) => translate(language)(("collab.demo.stepName." + String(step)) as MessageKey));
    expect(names("zh-CN")).toEqual(["接续成员的任务", "请求成员协助", "处理成员的协助请求"]);
    expect(names("en-US")).toEqual(["Continue a member's task", "Request a member's assistance", "Handle a member's assistance request"]);
  });

  it("reads the authorization step with a title and the notice that follows", () => {
    // The authorization dialog step: the title says who sent the request, the body why they need this computer, and
    // it mentions that the executor can be changed.
    expect(demoGuideCard(stateFor("help-dialog"), translate("zh-CN"))).toMatchObject({
      title: "小饭团发来了一条协助请求",
      body: "他请你电脑上的 Agent 确认这台电脑的系统版本。可以选择其他本地 Agent 执行，不过这次就先交给 Memmy 吧。"
    });
    // After a refusal there is only the sentence "The request was declined; nothing ran on this computer", and no
    // extra title.
    expect(demoGuideCard(stateFor("help-rejected"), translate("zh-CN"))).toMatchObject({
      title: null,
      body: "已拒绝本次协助请求，这台电脑未执行任何操作。"
    });
  });

  it("reads the scenario content from the cloud instead of writing its own", () => {
    // Not a single line of the script may be hard-coded in the client: when the cloud changes the task name and the
    // work to continue, the words on the cards follow.
    // Both sides used to keep their own copy, so after the cloud changed the script one screen showed the checklist
    // title and the share-meeting notice at the same time.
    const custom = {
      taskTitle: "下周五的团队分享会",
      taskNext: "写一段分享会的通知",
      askSentence: "查一下上次分享会一共来了多少人",
      helpSentence: "确认这台电脑的系统版本"
    };
    const t = translate("zh-CN");
    const state = (phase: DemoGuidePhase): DemoGuideState => ({ ...stateFor(phase), copy: custom });

    expect(demoGuideCard(state("task-row"), t).body).toContain("下周五的团队分享会");
    expect(demoGuideCard(state("reader"), t).body).toContain("写一段分享会的通知");
    // This dialog screen has to say what the requester needs this computer for, and that content comes from the
    // cloud as well.
    expect(demoGuideCard(state("help-dialog"), t).body).toContain("确认这台电脑的系统版本");
    expect(demoGuideCard(state("help-done"), t).body).toContain("确认这台电脑的系统版本");
    // With a different script, the old content of the client must not appear any more.
    const bodies = PHASES
      .map((phase) => demoGuideCard(state(phase), t))
      .flatMap((card) => [card.title, card.body, card.status])
      .filter((text): text is string => Boolean(text))
      .join(" ");
    // The self-referential old script (a checklist, an FAQ, a product introduction) must not appear on any screen
    // either.
    for (const stale of ["上手清单", "项目协作常见问题", "介绍一下 Memmy"]) {
      expect(bodies, stale).not.toContain(stale);
    }
  });

  it("keeps the six screens before the project exists and the joining screen", () => {
    // The six screens before the project exists and the joining screen: how these two stretches are mounted is
    // decided on the structure side, so the words are pinned here first; a changed word or a missing key fails right
    // away (`translate` throws on a missing key).
    const expected: Array<[MessageKey, string, string]> = [
      ["collab.demo.intro.badge", "官方", "Official"],
      ["collab.demo.intro.name", "小饭团", "Xiaofantuan"],
      ["collab.demo.intro.body", "你好，我是小饭团，接下来由我带你体验项目协作。开始前，先看创建项目时的几项设置。", "Hi, I am Xiaofantuan. I will take you through project collaboration. Before we start, a look at the settings when creating a project."],
      ["collab.demo.name.body", "项目建好后会按这个名字显示在左侧栏，成员看到的名称和你一致。本次已预填，可以直接使用。", "The project appears under this name in the sidebar, and members see the same name. It is already filled in for this walkthrough."],
      ["collab.demo.folder.body", "在这里指定 Agent 工作的本地文件夹。读写都在你的电脑上完成，文件夹内容不会上传。", "This is the local folder the Agent works in. Reading and writing happen on your computer, and the folder is not uploaded."],
      ["collab.demo.collab.body", "开启后成员可以加入这个项目、共享任务并互相请求协助；关闭后只作为你个人的本地项目。", "While it is on, members can join the project, share tasks and ask each other for assistance; turned off, it is only your own local project."],
      ["collab.demo.joinEntry.body", "如果其他成员已经建好项目并邀请了你，可以从这里直接加入。", "If a member has already created a project and invited you, you can join it right here."],
      ["collab.demo.submit.body", "各项已就绪，点击「创建项目」，接下来进入项目看板。", "Everything is ready. Choose Create and we move on to the project board."],
      ["collab.demo.joined.body", "项目里还没有其他成员。这次先由我加入项目，带你完成一次协作。", "There are no other members in this project yet. Let me join for this walkthrough and run one collaboration with you."],
      ["collab.demo.joined.continue", "继续", "Continue"]
    ];
    const zh = translate("zh-CN");
    const en = translate("en-US");
    for (const [key, zhText, enText] of expected) {
      expect(zh(key), `zh-CN ${String(key)}`).toBe(zhText);
      expect(en(key), `en-US ${String(key)}`).toBe(enText);
    }
  });
});
