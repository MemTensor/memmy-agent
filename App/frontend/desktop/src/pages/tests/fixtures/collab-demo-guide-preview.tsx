/**
 * The preview page for the guide: `assist-preview.html?view=demo-guide&step=<step>`.
 *
 * A set of fake project and member data puts up the board, the read panel, the composer, the assist dialog and the
 * assist list, with the real overlay drawn on top, so the lit area's position, whether the card covers the target and
 * whether a narrow window overflows can all be checked step by step without the local API.
 */
import type { CSSProperties, ReactNode } from "react";
import { Check, ChevronDown, LifeBuoy, Link2, Search, Settings, Send, UserPlus } from "lucide-react";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { CollabDemoGuideOverlay } from "../../../components/collab-demo-guide/collab-demo-guide-overlay.js";
import { demoGuideIsTourPhase, type DemoGuidePhase, type DemoGuideState } from "../../../app/collab-demo-guide-store.js";
import board from "../../collab-page.module.css";

/**
 * The steps in the preview: the names on the card map one to one onto {@link DemoGuidePhase}.
 *
 * `0-*` is the stretch before the project exists (the six screens on the create dialog plus the member highlight on the
 * board after joining), `t-*` the five board tour steps (explanation only), and `1-*`, `2-*`, `3-*` the three hands-on
 * steps.
 */
export const DEMO_GUIDE_PREVIEW_STEPS = {
  "0-intro": "intro",
  "0-name": "name",
  "0-folder": "folder",
  "0-collab": "collab",
  "0-join-entry": "join-entry",
  "0-create-project": "create-project",
  "0-joined": "joined",
  "t-board": "tour-board",
  "t-tabs": "tour-tabs",
  "t-associate": "tour-associate",
  "t-associate-pick": "tour-associate-pick",
  // The same stop, not authorized yet: the dialog is the authorization note and "Next" becomes "Authorize and view".
  "t-associate-lock": "tour-associate-pick",
  "t-new-task": "tour-new-task",
  "1-task-row": "task-row",
  "1-reader": "reader",
  "1-compose": "compose",
  "1-waiting": "reply-waiting",
  "1-done": "reply-done",
  "2-compose": "ask-compose",
  "2-waiting": "ask-waiting",
  "2-done": "ask-done",
  "3-waiting": "help-waiting",
  "3-dialog": "help-dialog",
  "3-running": "help-running",
  "3-done": "help-done",
  "3-rejected": "help-rejected"
} as const satisfies Record<string, DemoGuidePhase>;

export type DemoGuidePreviewStep = keyof typeof DEMO_GUIDE_PREVIEW_STEPS | "complete" | "error";

const MEMBER = "小饭团";

/**
 * The phases before the project exists: there is no cloud project yet and nobody knows who the demo member is, so the
 * card uses neutral wording here. The first five sit on the create dialog, and `create-project` sits on the dialog's
 * "Create project" button.
 */
const PRE_PROJECT_PHASES: readonly DemoGuidePhase[] = [
  "intro",
  "name",
  "folder",
  "collab",
  "join-entry",
  "create-project"
];

function stateFor(step: DemoGuidePreviewStep): DemoGuideState {
  const phase = step === "complete" || step === "error"
    ? (step === "complete" ? "complete" : "reply-waiting")
    : DEMO_GUIDE_PREVIEW_STEPS[step];
  const beforeProject = PRE_PROJECT_PHASES.includes(phase);
  // These phases of the third step mean the first two are done: the completion dialog and the card both list their
  // entries by it.
  const lateStep = step === "3-gear" || step === "3-settings" || step === "3-waiting" || step === "3-dialog" || step === "3-running" || step === "3-done";
  return {
    status: step === "complete" ? "complete" : "active",
    phase,
    projectId: beforeProject ? null : "preview-cloud",
    localProjectId: beforeProject ? null : "preview-local",
    memberUserId: beforeProject ? null : "9001",
    memberName: beforeProject ? "" : MEMBER,
    error: step === "error" ? "Agent 没有给出回复。" : null,
    done: {
      task: step === "complete" || lateStep,
      ask: step === "complete" || lateStep,
      help: step === "complete" || step === "3-done"
    },
    skipped: { task: false, ask: false, help: false },
    taskChatId: null,
    askSeen: false,
    askRequestId: null,
    askThreadId: null,
    askDelivered: step === "2-done",
    // The "linked session" screen: the preview simply shows it after the scan (list plus count) with the main button
    // usable; `t-associate-lock` shows the unauthorized version.
    scan: phase === "tour-associate-pick"
      ? (step === "t-associate-lock" ? { status: "locked", count: 0 } : { status: "done", count: 12 })
      : { status: "idle", count: 0 },
    prefill: null,
    endReason: step === "complete" ? "finished" : null,
    cloudEnded: false
  };
}

const card: CSSProperties = {
  background: "#fff",
  borderRadius: 12,
  boxShadow: "0 1px 2px rgba(16,26,25,.06)"
};

/** One column of the board: title, task rows, project settings on the right, with the same class names and look as the
 * real board. */
function BoardSurface(props: { withSettings: boolean; withMembersAnchor?: boolean }) {
  return (
    <div
      className={board.page}
      data-demo-guide="board-main"
      style={{
        position: "absolute",
        inset: 0,
        background: "var(--color-canvas-oat, #f4f7f6)"
      }}
    >
      <div className={board.scroller}>
        <div className={board.wrap}>
          <header className={board.boardHeader}>
            <h1 className={board.boardName}>项目协作体验</h1>
            <span className={board.boardScope} {...(props.withMembersAnchor ? { "data-demo-guide": "board-members" } : {})}>2 位成员</span>
            <span className={board.grow} />
            <button type="button" className="button button-ghost button-sm">
              <UserPlus size={15} aria-hidden="true" />邀请
            </button>
            <button type="button" className="button button-ghost button-sm" aria-label="项目设置" data-demo-guide="board-settings">
              <Settings size={15} aria-hidden="true" />
            </button>
          </header>
          {/*
           * The member row head: name, count and the collapse arrow; on hover a "Request help" appears on the right, and
           * the tour's second stop lights up that button. The "assist onboarding" screen keeps the hovered look
           * permanently (`groupHeadPreview`), and the highlight falls on this row.
           */}
          <div
            className={board.groupHead}
            role="button"
            tabIndex={0}
            aria-expanded
          >
            <span className={`${board.avatar} ${board.avatarSoft} ${board.groupHeadAvatar}`} style={{ "--member": "#c98b2f" } as CSSProperties} aria-hidden="true">
              丰
            </span>
            <span className={board.groupHeadName}>{MEMBER}的任务</span>
            <span className={board.groupHeadCount}>1 个任务</span>
            <span className={board.grow} />
            <button type="button" className={board.groupHeadAsk} data-demo-guide="board-member-ask">请求协助</button>
            <ChevronDown size={14} aria-hidden="true" className={board.groupHeadCaret} />
          </div>
          <div className={board.toolbar}>
            <label className={board.searchBox}>
              <Search size={14} aria-hidden="true" className={board.searchIcon} />
              <input readOnly placeholder="搜索任务" className={board.search} />
            </label>
            <span className={board.grow} />
            {/* "New task": the tour's last stop lights it up. */}
            <button type="button" className="button button-primary button-sm" data-demo-guide="board-new-task">
              新建任务
            </button>
            {/* "Link task": the only control the demo's second step lights up. */}
            <button type="button" className="button button-primary button-sm" data-demo-guide="board-associate">
              <Link2 size={14} aria-hidden="true" />关联任务
            </button>
          </div>
          {/* The tour's first step frames only the task list. */}
          <ul className={`${board.list} ${board.stream} ${board.flatStream}`} data-demo-guide="board-list">
            <li className={`${board.row} ${board.rowOpenable}`} data-demo-guide="board-task-row">
              <span className={`${board.avatar} ${board.avatarSoft}`} style={{ "--member": "#8fb6ae" } as CSSProperties} aria-hidden="true">
                小
              </span>
              <div className={board.rowText}>
                <span className={board.rowTitle}>下周五的团队分享会</span>
                <span className={board.rowSummary}>下周五下午想办一次团队分享会，主题是用 Agent 管好团队的上下文，大概 25 人。</span>
              </div>
              <span className={board.meta}>{MEMBER} · 10:24</span>
            </li>

          </ul>
        </div>
      </div>
    </div>
  );
}

/**
 * The create-project dialog as the experience entry looks: the name is filled in, the collaboration switch is on, and
 * the "Create project" at the bottom is the only control the overlay lights up. The dialog hands over its own scrim
 * (see DEMO_GUIDE_YIELD_BACKDROP), or two layers of grey stack under the overlay.
 *
 * All six phases before the project use this dialog: `intro` frames the whole dialog, the other four frame the name,
 * the folder, the collaboration switch and the "join project" at the bottom left, and `create-project` frames the button
 * at the bottom. The anchors correspond one to one with the real dialog's `data-demo-guide`.
 */
function CreateProjectSurface() {
  const field: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 10,
    height: 44,
    padding: "0 12px",
    border: "1px solid rgba(16,26,25,.14)",
    borderRadius: 10,
    background: "#fff",
    fontSize: 13.5
  };
  return (
    <div
      data-demo-guide-yield-backdrop=""
      style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}
    >
      <div
        className={board.simpleCreateModal}
        data-demo-guide="create-dialog"
        style={{ width: 520, background: "#fff", borderRadius: 16, padding: "20px 22px 16px" }}
      >
        <b style={{ fontSize: 15 }}>新建项目</b>
        <div data-demo-guide="create-name" style={{ marginTop: 16, ...field }}>
          <span style={{ color: "rgba(16,26,25,.4)" }} aria-hidden="true">▣</span>
          <span style={{ flex: 1 }}>项目协作体验</span>
        </div>
        <div className={board.simpleSectionLabel}>文件夹</div>
        <div className={board.simpleFolderBox} data-demo-guide="create-folder">
          <div className={board.simpleFolderEmpty}>
            <span>还没有选文件夹，创建时会为你新建一个</span>
          </div>
        </div>
        <div
          data-demo-guide="create-collab"
          style={{ ...field, height: 40, marginTop: 8, border: "none", borderRadius: 8, background: "transparent" }}
        >
          <span style={{ color: "#2f8f7f" }} aria-hidden="true">◉</span>
          <span style={{ flex: 1 }}>开启项目协作</span>
          <button type="button" role="switch" aria-checked="true" aria-label="开启项目协作" className={board.settingsSwitchOn} />
        </div>
        {/* "Join project" at the bottom left, cancel and create at the bottom right: the same footer as the real dialog (all
            three buttons the same size). */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginTop: 20 }}>
          <button
            type="button"
            className={`button button-secondary ${board.simpleCreateFooterButton}`}
            data-demo-guide="create-join"
          >
            加入项目
          </button>
          <span style={{ display: "flex", gap: 8 }}>
            <button type="button" className={`button button-ghost ${board.simpleCreateFooterButton}`}>取消</button>
            <button
              type="button"
              className={`button button-primary ${board.simpleCreateFooterButton}`}
              data-demo-guide="create-project-submit"
            >
              创建项目
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}

/** The read-only task panel on the right: the header has "Continue task", and the body holds two rounds of dialogue. */
function ReaderSurface() {
  return (
    <div
      className={board.readerPanel}
      data-demo-guide="reader-panel"
      // Absolutely positioned inside the stage with a fixed height: however the window is resized for a screenshot, the
      // measured position stays the same.
      style={{ position: "absolute", right: 28, top: 76, bottom: 24, width: 420 }}
    >
      <header className={board.readerHead}>
        <span className={`${board.avatar} ${board.avatarSoft} ${board.readerHeadAvatar}`} style={{ "--member": "#8fb6ae" } as CSSProperties} aria-hidden="true">
          小
        </span>
        <div className={board.readerHeadText}>
          <h2 className={board.readerTitle}>下周五的团队分享会</h2>
          <div className={board.readerHeadMeta}>
            <span>{MEMBER} · 今天 10:24</span>
            <span className={board.readerBadge}>只读</span>
          </div>
        </div>
        <div className={board.readerActions}>
          <button type="button" className={board.readerContinue} data-demo-guide="reader-continue">继续任务</button>
        </div>
      </header>
      <div className={board.readerBody}>
        <article className={board.readerTurn}>
          <span className={board.readerTurnIndex}>第 1 轮</span>
          <div className={board.readerUser} data-collab-role="user">
            <p className={board.readerUserBubble}>
              下周五下午想办一次团队分享会，主题是用 Agent 管好团队的上下文，大概 25 人。三楼哪个会议室合适？议程也帮我排一下。
            </p>
          </div>
          <div className={board.readerAgent} data-collab-role="agent">
            <div className={board.readerAgentHead}>
              <span className={board.readerAgentMark} aria-hidden="true">M</span>
              <span>Memmy</span>
            </div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, whiteSpace: "pre-line" }}>
              {"三楼大会议室能坐 30 人，有投屏，下周五 15:00–16:00 空闲；小会议室只能坐 12 人。\n\n议程建议：15:00 演示，15:10 主题分享，主讲小饭团，15:40 问答。还剩两件事：把通知发给团队，收集报名。"}
            </p>
          </div>
        </article>
      </div>
    </div>
  );
}

/** The conversation page: composer, send button and the conversation area. */
function ChatSurface(props: { phase: DemoGuidePhase }) {
  const waiting = props.phase === "reply-waiting" || props.phase === "ask-waiting";
  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", background: "var(--color-canvas-oat, #f4f7f6)" }}>
      <div style={{ flex: 1, overflow: "auto", padding: "40px 56px" }} data-demo-guide="conversation">
        <div style={{ ...card, padding: 18, marginBottom: 14 }}>
          <b style={{ fontSize: 13 }}>你</b>
          <p style={{ margin: "8px 0 0", fontSize: 13, lineHeight: 1.6 }}>接着小饭团的安排，写一段分享会的通知</p>
        </div>
        <div style={{ ...card, padding: 18 }}>
          <b style={{ fontSize: 13 }}>Memmy</b>
          <p style={{ margin: "8px 0 0", fontSize: 13, lineHeight: 1.6 }}>
            {waiting
              ? "正在读取小饭团的任务…"
              : "分享会通知已写好：\n\n下周五 15:00，三楼大会议室，有投屏。\n\n议程：15:00 演示，15:10 主题分享（主讲小饭团），15:40 问答。\n\n请回复是否参加，方便统计报名。"}
          </p>
        </div>
      </div>
      <div style={{ padding: "0 56px 40px" }}>
        <div
          data-demo-guide="composer"
          style={{ ...card, border: "1px solid rgba(16,26,25,.08)", padding: "16px 16px 46px", position: "relative" }}
        >
          <p style={{ margin: 0, fontSize: 13, color: "rgba(16,26,25,.62)" }}>
            {props.phase === "ask-compose"
              ? `请${MEMBER}查一下上次分享会一共来了多少人`
              : "接着小饭团的安排，写一段分享会的通知"}
          </p>
          <button type="button" className="composer-action-submit" data-demo-guide="composer-send" style={{ position: "absolute", right: 14, bottom: 12 }}>
            发送
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The linked-session dialog: title, agent columns and the sessions the scan found; display mode has no footer.
 *
 * The real component still connects to the local API and really scans; the preview only lays out the anchors, and their
 * names match the real dialog's `data-demo-guide`.
 */
function AssociatePickSurface({ locked = false }: { locked?: boolean }) {
  const rows = [
    { title: "把分享会的议程拆成待办", meta: "10:24" },
    { title: "核对上次分享会的签到表", meta: "昨天" },
    { title: "给看板加上成员筛选", meta: "周一" }
  ];
  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <section
        data-demo-guide="associate-pick"
        style={{ width: 560, background: "#fff", borderRadius: 16, boxShadow: "0 18px 44px rgba(16,26,25,.18)", overflow: "hidden" }}
      >
        <header style={{ padding: "16px 18px 10px" }}>
          <h2 style={{ margin: 0, fontSize: 15 }}>管理其他 Agent 的任务</h2>
          <p style={{ margin: "4px 0 0", fontSize: 12, lineHeight: 1.6, color: "rgba(16,26,25,.55)" }}>
            所选任务将同步至「项目协作体验」，对项目成员可见；取消关联不会删除本地任务。
          </p>
        </header>
        {locked ? (
          <div style={{ padding: "18px 18px 22px", textAlign: "center" }}>
            <p style={{ margin: 0, fontSize: 13.5, fontWeight: 600 }}>允许 Memmy 读取本机 Agent 的任务？</p>
            <p style={{ margin: "6px 0 0", fontSize: 12.5, lineHeight: 1.7, color: "rgba(16,26,25,.55)" }}>
              读取这台电脑上 Claude Code、Cursor 等 Agent 的任务，供你关联到项目；只共享你选中的任务。
            </p>
          </div>
        ) : (
        <div style={{ display: "flex", gap: 12, padding: "4px 18px 12px" }}>
          <nav style={{ width: 148, display: "flex", flexDirection: "column", gap: 2 }} aria-label="Agent">
            {["Claude Code", "Cursor"].map((agent, index) => (
              <div
                key={agent}
                style={{
                  display: "flex",
                  alignItems: "center",
                  padding: "7px 8px",
                  borderRadius: 8,
                  fontSize: 12.5,
                  background: index === 0 ? "rgba(92,191,174,.12)" : "transparent"
                }}
              >
                {agent}
              </div>
            ))}
          </nav>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ height: 32, borderRadius: 8, border: "1px solid rgba(16,26,25,.1)", display: "flex", alignItems: "center", padding: "0 10px", fontSize: 12, color: "rgba(16,26,25,.45)", marginBottom: 8 }}>
              搜索 Claude Code 的会话
            </div>
            {rows.map((row) => (
              <div key={row.title} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 0", fontSize: 12.5 }}>
                <span style={{ width: 14, height: 14, borderRadius: 4, border: "1px solid rgba(16,26,25,.22)" }} aria-hidden="true" />
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.title}</span>
                <span style={{ fontSize: 11.5, color: "rgba(16,26,25,.45)" }}>{row.meta}</span>
              </div>
            ))}
            <p style={{ margin: "8px 0 0", fontSize: 11.5, color: "rgba(16,26,25,.45)" }}>{`共 ${rows.length} 个会话`}</p>
          </div>
        </div>
        )}

      </section>
    </div>
  );
}

/** The assist authorization dialog: who asks, what for, who executes it and how it is allowed. */
function AssistDialogSurface() {  return (
    <div style={{ position: "absolute", inset: 0, background: "rgba(16,26,25,.06)", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div
        data-demo-guide="assist-dialog"
        style={{ width: 520, background: "#fff", borderRadius: 16, padding: 22, boxShadow: "0 18px 44px rgba(16,26,25,.18)" }}
      >
        <h2 style={{ margin: "0 0 10px", fontSize: 16 }}>{MEMBER}请求你的电脑协助</h2>
        <p style={{ margin: "0 0 14px", fontSize: 13, lineHeight: 1.6, color: "rgba(16,26,25,.62)" }}>
          分享会要现场演示，他想先确认这台电脑的系统版本。
        </p>
        <div style={{ padding: 14, borderRadius: 10, background: "rgba(16,26,25,.03)", marginBottom: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>确认这台电脑的系统版本</div>
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: "rgba(16,26,25,.62)" }}>
            查看这台电脑的系统版本，把结果回传。
          </div>
        </div>
        <div style={{ padding: 14, borderRadius: 10, border: "1px solid rgba(16,26,25,.08)", marginBottom: 14 }}>
          <div style={{ fontSize: 12, color: "rgba(16,26,25,.55)", marginBottom: 8 }}>由谁执行</div>
          {["Memmy", "Claude Code", "Codex"].map((agent) => (
            <div key={agent} style={{ fontSize: 13, padding: "6px 0" }}>{agent}</div>
          ))}
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="button button-ghost">拒绝</button>
          <button type="button" className="button button-primary" data-demo-guide="assist-allow">允许</button>
        </div>
      </div>
    </div>
  );
}

/**
 * The task page: the request card and the execution process, an assist chip above the composer (whose request, this
 * once only, its status), and "Result sent to whom" at the bottom. After pressing Allow in the fourth step the person
 * should be standing on this page, not in an assist list on the board. `done` true is the look after execution finished;
 * false stays running.
 */
function AssistTaskSurface(props: { done: boolean }) {
  const chip = {
    display: "inline-flex",
    alignItems: "center",
    gap: 8,
    alignSelf: "flex-start",
    maxWidth: "100%",
    padding: "5px 12px 5px 10px",
    borderRadius: 999,
    // Running and finished are both mint (the breathing stops when finished); only stopped and failed are red.
    background: props.done ? "color-mix(in srgb, #5cbfae 12%, #fff)" : "color-mix(in srgb, #5cbfae 11%, #fff)",
    color: "#3aa893",
    fontSize: 12.5
  } as const;
  const pulseBar = (height: number, opacity: number): CSSProperties => ({
    width: 2,
    height,
    borderRadius: 1,
    background: "currentColor",
    opacity
  });
  const bubble = (mine: boolean): CSSProperties => ({
    ...card,
    padding: 16,
    alignSelf: mine ? "flex-end" : "flex-start",
    maxWidth: 620
  });
  return (
    <div
      data-demo-guide="assist-task"
      style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", background: "var(--color-canvas-oat, #f4f7f6)" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "14px 20px", fontSize: 12.5, color: "rgba(16,26,25,.55)" }}>
        <span>新手引导项目</span>
        <span aria-hidden="true">/</span>
        <span>Memmy 任务</span>
      </div>
      <div style={{ flex: 1, overflow: "auto", padding: "28px 56px", display: "flex", flexDirection: "column", gap: 14 }}>
        <div style={bubble(false)}>
          <b style={{ fontSize: 13 }}>{MEMBER} · 请求</b>
          <p style={{ margin: "8px 0 0", fontSize: 13, lineHeight: 1.6 }}>确认这台电脑的系统版本</p>
          <p style={{ margin: "6px 0 0", fontSize: 12.5, lineHeight: 1.6, color: "rgba(16,26,25,.62)" }}>
            分享会要现场演示，他想先确认这台电脑的系统版本。
          </p>
        </div>
        <div style={bubble(false)}>
          <b style={{ fontSize: 13 }}>Memmy</b>
          <p style={{ margin: "8px 0 0", fontSize: 13, lineHeight: 1.6 }}>
            {props.done
              ? "系统版本已确认：macOS 26.1（Darwin 25.1.0），芯片 Apple M3。"
              : "正在确认这台电脑的系统版本…"}
          </p>
        </div>
        {props.done ? (
          <div style={{ ...bubble(false), display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "rgba(16,26,25,.62)" }}>
            <Check size={13} aria-hidden="true" />
            <span>执行完成</span>
          </div>
        ) : null}
      </div>
      {/* The bottom of the task: once the result goes out it says who it went to. On the real page it sits with the composer
          in the centered column. */}
      <div style={{ width: 784, margin: "0 auto", paddingBottom: 28, display: "flex", flexDirection: "column", gap: 8 }}>
        <div
          style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 0 8px", fontSize: 12.5, color: "rgba(16,26,25,.62)" }}
          data-collab-assist-dock=""
        >
          <Send size={13} aria-hidden="true" />
          <span>{props.done ? `结果已发给${MEMBER}` : `执行中，结果会发给${MEMBER}`}</span>
        </div>
        {/* The executor's assist chip: it only says whose request, and running and finished are both green (the latter does not
          breathe); only a stop turns it red. */}
        <div style={chip} data-collab-assist-chip="" data-state={props.done ? "done" : "running"}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 2, height: 12 }} aria-hidden="true">
            <i style={pulseBar(4, 0.55)} />
            <i style={pulseBar(11, 1)} />
            <i style={pulseBar(6, 0.75)} />
          </span>
          <span>{`${MEMBER}的 Memmy 请求`}</span>
        </div>
        <div style={{ ...card, padding: "14px 16px", fontSize: 13, color: "rgba(16,26,25,.4)" }}>
          继续问点什么…
        </div>
      </div>
    </div>
  );
}

/**
 * The stage size: a fixed box with all the anchors inside, so the measured positions do not change with the scaling of the
 * screenshot window. The default is 1280 wide and 713 high (this Chrome's layout viewport is 87 shorter than the
 * window); a narrow window is set with `?w=&h=`.
 */
export function demoGuidePreviewStage(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1280, height: 713 };
  const params = new URLSearchParams(window.location.search);
  const read = (key: string, fallback: number) => {
    const value = Number.parseInt(params.get(key) ?? "", 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return { width: read("w", 1280), height: read("h", 713) };
}

export function DemoGuidePreview(props: { step: DemoGuidePreviewStep }) {
  const state = stateFor(props.step);
  const stage = demoGuidePreviewStage();

  const phase = state.phase;
  const chat = phase === "compose" || phase === "reply-waiting" || phase === "reply-done" || phase === "ask-compose" || phase === "ask-waiting" || phase === "ask-done";
  // The five board tour steps: only the board is put up (the linked-session stop adds a dialog, the last step adds a
  // sidebar row), and no page changes.
  const tour = demoGuideIsTourPhase(phase);
  let surface: ReactNode;
  // All six phases before the project sit on the create dialog, and only the lit area changes.
  if (PRE_PROJECT_PHASES.includes(phase)) surface = <CreateProjectSurface />;
  // After joining the person is already on the board: the lit area wraps only the member chip in the header, with no
  // notice of its own.
  else if (phase === "joined") surface = <BoardSurface withSettings withMembersAnchor />;
  else if (chat) surface = <ChatSurface phase={phase} />;
  else if (tour) {
    surface = (
      <>
        <BoardSurface withSettings />
        {phase === "tour-associate-pick" ? <AssociatePickSurface locked={props.step === "t-associate-lock"} /> : null}
      </>
    );
  }
  else if (phase === "reader") surface = (<><BoardSurface withSettings={false} /><ReaderSurface /></>);
  // Assist onboarding: both screens land on the board (the second lights up the row of tabs).
  else if (phase === "help-dialog") surface = <AssistDialogSurface />;
  // After allowing, the person is in that task: the assist chip, the execution process and "Result sent to whom" are
  // all on this page.
  else if (phase === "help-running") surface = <AssistTaskSurface done={false} />;
  else if (phase === "help-done") surface = <AssistTaskSurface done />;
  else surface = <BoardSurface withSettings />;

  return (
    <I18nProvider language="zh-CN">
      {/* A fixed-size box: positions are reproducible and the overlay draws by the anchors inside it. */}
      <div style={{ position: "fixed", left: 0, top: 0, width: stage.width, height: stage.height, overflow: "hidden" }}>
        {surface}
        <CollabDemoGuideOverlay
          state={state}
          onNext={() => undefined}
          onSkip={() => undefined}
          onExit={() => undefined}
          onRetry={() => undefined}
          onCloseComplete={() => undefined}
          onInvite={() => undefined}
          // When "join project" is not in the dialog the interface reports it itself and the state machine skips that screen.
          onSkipJoinEntry={() => undefined}
        />
      </div>
    </I18nProvider>
  );
}
