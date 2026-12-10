// @vitest-environment happy-dom

/**
 * The overlay's lit area has to keep up with the target: positions measured while the entrance is still moving
 * (sliding in, scaling, centering) must not be drawn, and once the element settles the lit area has to cover it
 * exactly, with the second ring wrapping exactly the control to be pointed at.
 *
 * From the sixth edition the dimming comes from the lit area itself (a 9999px shadow) and the four mask panels only
 * block clicks: the lit area's radius, what each screen says, and whether the joining screen is the board mask are
 * all pinned down here.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { zhCNMessages, type MessageKey } from "../../../i18n/messages.js";
import { DEMO_GUIDE_COPY_FALLBACK, type DemoGuidePhase, type DemoGuideState } from "../../../app/collab-demo-guide-store.js";
import { CollabDemoGuideOverlay } from "../collab-demo-guide-overlay.js";
import styles from "../collab-demo-guide.module.css";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A set of rectangles that can be changed at will: simulating a target that moves every frame during the entrance
 * animation. */
interface FakeRect { left: number; top: number; width: number; height: number }

function rect(overrides: Partial<FakeRect> = {}): FakeRect {
  return { left: 800, top: 80, width: 420, height: 680, ...overrides };
}

function stubRect(element: HTMLElement, read: () => FakeRect): void {
  element.getBoundingClientRect = (() => {
    const value = read();
    return {
      ...value,
      x: value.left,
      y: value.top,
      right: value.left + value.width,
      bottom: value.top + value.height,
      toJSON: () => value
    } as DOMRect;
  }) as typeof element.getBoundingClientRect;
}

/** Mounts an anchor on the page whose position is decided by `read`: the equivalent of the `data-demo-guide`
 * element in the real components. */
function anchor(name: string, read: () => FakeRect, tag = "div"): HTMLElement {
  const element = document.createElement(tag);
  element.setAttribute("data-demo-guide", name);
  stubRect(element, read);
  document.body.append(element);
  return element;
}

function activeState(phase: DemoGuideState["phase"]): DemoGuideState {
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
    scan: { status: "idle", count: 0 },
    prefill: null,
    endReason: null,
    cloudEnded: false
  };
}

/** The inline positioning is written on the lit area itself, and happy-dom cannot measure layout, so these four
 * numbers are read directly. */
function boxOf(element: HTMLElement): { left: number; top: number; width: number; height: number } {
  const style = element.style;
  return {
    left: Number.parseFloat(style.left),
    top: Number.parseFloat(style.top),
    width: Number.parseFloat(style.width),
    height: Number.parseFloat(style.height)
  };
}

/** The four mask panels: top, bottom, left, right. The lit area is derived back from their sizes. */
function holeOf(): { left: number; top: number; right: number; bottom: number } | null {
  const masks = Array.from(document.querySelectorAll<HTMLElement>("[data-demo-mask]"));
  if (masks.length !== 4) return null;
  const [top, bottom, left, right] = masks.map(boxOf);
  return {
    left: left!.width,
    top: top!.height,
    right: right!.left,
    bottom: bottom!.top
  };
}

/** The ring of the lit area: it does the dimming, and its radius is set per phase. */
function litRingOf(): (FakeRect & { radius: number; quiet: boolean }) | null {
  const element = document.querySelector<HTMLElement>("[data-demo-stroke]");
  if (!element) return null;
  return {
    ...boxOf(element),
    radius: Number.parseFloat(element.style.borderRadius),
    quiet: element.classList.contains(styles.quiet)
  };
}

/** The blocks inside the lit area that block clicks: their sizes tell which positions cannot be clicked. */
function blockersOf(): Array<FakeRect> {
  return Array.from(document.querySelectorAll<HTMLElement>(`.${styles.blocker}`)).map(boxOf);
}

/** A second ring inside the lit area around one more control: it does not dim, it only outlines that control. */
function innerRingOf(): (FakeRect & { radius: number }) | null {
  const element = document.querySelector<HTMLElement>("[data-demo-stroke2]");
  if (!element) return null;
  return { ...boxOf(element), radius: Number.parseFloat(element.style.borderRadius) };
}

function cardText(): string {
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="新手引导"]')?.textContent ?? "";
}

/** The main button at the bottom of the card: "Next / Start collaborating / Done". */
function nextButton(): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((entry) => entry.textContent?.trim() === "下一步");
  if (!found) throw new Error("no next button on the card");
  return found;
}

async function frames(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    });
  }
}

describe("demo guide overlay tracking", () => {
  let container: HTMLDivElement;
  let root: Root;
  let panelRect: FakeRect;
  let continueRect: FakeRect;

  async function mount(
    phase: DemoGuidePhase,
    extra: { onSkipJoinEntry?: () => void; onBack?: () => void; state?: Partial<DemoGuideState> } = {}
  ): Promise<void> {
    const { state: overrides, ...rest } = extra;
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabDemoGuideOverlay
            state={{ ...activeState(phase), ...overrides }}
            onNext={vi.fn()}
            onBack={vi.fn()}
            onSkip={vi.fn()}
            onExit={vi.fn()}
            onRetry={vi.fn()}
            onCloseComplete={vi.fn()}
            onInvite={vi.fn()}
            {...rest}
          />
        </I18nProvider>
      );
    });
    await frames(6);
  }

  beforeEach(() => {
    panelRect = rect();
    continueRect = rect({ left: 1130, top: 96, width: 74, height: 28 });
    anchor("reader-panel", () => panelRect, "aside");
    anchor("reader-continue", () => continueRect, "button");

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    for (const element of Array.from(document.querySelectorAll("[data-demo-guide]"))) element.remove();
  });

  it("keeps the step name but drops the pointless 1 / 1 progress on the single hands-on step", async () => {
    await mount("reader");

    const text = cardText();
    // The hands-on experience has a single step: "1 / 1" progress says nothing, so the header keeps only the step name.
    expect(text).toContain("接续成员的任务");
    expect(text).not.toContain("1 / 1");
    expect(document.querySelector(`.${styles.head}`)).not.toBeNull();
  });

  it("covers the settled target and keeps tracking while it is still moving", async () => {
    await mount("reader");

    // Once settled: the lit area is exactly the panel plus 6px, and the second ring wraps "Continue task" plus 3px.
    expect(holeOf()).toEqual({ left: 794, top: 74, right: 1226, bottom: 766 });
    expect(innerRingOf()).toMatchObject({ left: 1127, top: 93, width: 80, height: 34 });
    expect(litRingOf()).toMatchObject({ left: 794, top: 74, width: 432, height: 692 });

    // The entrance animation is still running: when the position changes the lit area has to change with it, not stay
    // where it was first measured.
    panelRect = rect({ left: 814, width: 399 });
    continueRect = rect({ left: 1144, top: 96, width: 70, height: 27 });
    // Only the rectangles change, no DOM event is fired: the tracking loop is left to notice by itself.
    const mask = document.querySelector<HTMLElement>("[data-demo-mask]");
    mask?.dispatchEvent(new Event("animationend"));
    await frames(6);

    expect(holeOf()).toEqual({
      left: panelRect.left - 6,
      top: panelRect.top - 6,
      right: panelRect.left + panelRect.width + 6,
      bottom: panelRect.top + panelRect.height + 6
    });
    expect(innerRingOf()).toMatchObject({
      left: continueRect.left - 3,
      top: continueRect.top - 3,
      width: continueRect.width + 6,
      height: continueRect.height + 6
    });
  });

  it("lights only Create project before the project exists", async () => {
    anchor("create-project-submit", () => rect({ left: 900, top: 600, width: 96, height: 32 }), "button");
    // Before the project exists nobody knows who the demo member is: no progress badge in the card, and neither
    // "Skip this step" nor "Next".
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabDemoGuideOverlay
            state={{ ...activeState("create-project"), projectId: null, localProjectId: null, memberUserId: null, memberName: "" }}
            onNext={vi.fn()}
            onBack={vi.fn()}
            onSkip={vi.fn()}
            onExit={vi.fn()}
            onRetry={vi.fn()}
            onCloseComplete={vi.fn()}
            onInvite={vi.fn()}
          />
        </I18nProvider>
      );
    });
    await frames(6);

    // The lit area is the button plus 7px (the pad this screen has in the spec), radius 10; no second ring.
    expect(holeOf()).toEqual({ left: 893, top: 593, right: 1003, bottom: 639 });
    expect(litRingOf()).toMatchObject({ left: 893, top: 593, width: 110, height: 46, radius: 10, quiet: false });
    expect(innerRingOf()).toBeNull();

    const text = cardText();
    expect(text).toContain(zhCNMessages["collab.demo.submit.body"]);
    expect(text).toContain("退出引导");
    expect(text).not.toContain("跳过这一步");
    expect(text).not.toContain("下一步");
    // No "step N of M" yet: neither the badge nor the step name appears.
    expect(text).not.toContain("接续成员的任务");
    expect(document.querySelector(`.${styles.head}`)).toBeNull();
  });

  it("does not let the settings screens be clicked inside the dialog", async () => {
    // Every screen before the project only explains a setting: nothing inside the lit area can be clicked, the item
    // the ring outlines included.
    for (const phase of ["intro", "name", "folder", "collab", "join-entry"] as const) {
      document.querySelectorAll("[data-demo-guide]").forEach((element) => element.remove());
      anchor("create-dialog", () => rect({ left: 336, top: 70, width: 528, height: 620 }));
      anchor("create-name", () => rect({ left: 360, top: 130, width: 480, height: 44 }), "input");
      anchor("create-folder", () => rect({ left: 360, top: 200, width: 480, height: 120 }));
      anchor("create-collab", () => rect({ left: 360, top: 340, width: 480, height: 40 }));
      anchor("create-join", () => rect({ left: 360, top: 620, width: 90, height: 32 }), "button");
      await mount(phase);

      const hole = holeOf()!;
      const blockers = blockersOf();
      const area = blockers.reduce((sum, entry) => sum + entry.width * entry.height, 0);
      // The whole lit area is blocked: the ringed item leaves no clickable gap.
      expect(area, phase).toBeCloseTo((hole.right - hole.left) * (hole.bottom - hole.top));
      // No ring, no breathing: a ring means "clickable here", and these screens give nothing to click.
      expect(litRingOf(), phase).toMatchObject({ quiet: true });
    }
  });

  it("narrows the card to the space beside the dialog instead of covering it", async () => {
    // In a 1200-wide window a 528-wide dialog centered leaves about 314px on each side: a 340px card does not fit.
    // It used to fall back to "on top of the lit area", covering the dialog's bottom-left corner (Add / Cancel); now
    // it narrows to just the right width and sits beside it.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    anchor("create-dialog", () => rect({ left: 336, top: 70, width: 528, height: 620 }));
    await mount("intro");

    const card = document.querySelector<HTMLElement>('[role="dialog"][aria-label="新手引导"]');
    expect(card).not.toBeNull();
    const left = Number.parseFloat(card!.style.left);
    const width = Number.parseFloat(card!.style.width);
    // Narrowed, but not so narrow that the text is squeezed out.
    expect(width).toBeLessThan(340);
    expect(width).toBeGreaterThanOrEqual(268);
    // The whole card is outside the dialog on its right: it covers no control inside the dialog.
    expect(left).toBeGreaterThanOrEqual(336 + 528);
  });

  it("only says the request was sent after the cloud has it", async () => {
    anchor("conversation", () => rect({ left: 794, top: 74, width: 432, height: 400 }), "section");
    await mount("ask-waiting");
    // The request is not confirmed yet: all it can say is that it is being sent, not that it has gone out.
    expect(cardText()).toContain("正在向小饭团发出协助请求…");
    expect(cardText()).not.toContain("协助请求已发出");

    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabDemoGuideOverlay
            state={{ ...activeState("ask-waiting"), askSeen: true }}
            onNext={vi.fn()}
            onSkip={vi.fn()}
            onExit={vi.fn()}
            onRetry={vi.fn()}
            onCloseComplete={vi.fn()}
            onInvite={vi.fn()}
          />
        </I18nProvider>
      );
    });
    await frames(6);
    expect(cardText()).toContain("协助请求已发出，正在等小饭团返回结果…");
  });

  it("lights the link-a-task button during the tour without ringing it", async () => {    anchor("board-associate", () => rect({ left: 1060, top: 250, width: 92, height: 28 }), "button");
    await mount("tour-associate");

    // The lit area is that button, but it is not ringed: a ring means "clickable here", while the tour only talks
    // and opens no link dialog, writes nothing.
    expect(holeOf()).toEqual({ left: 1054, top: 244, right: 1158, bottom: 284 });
    expect(litRingOf()).toMatchObject({ radius: 10, quiet: true });
    expect(innerRingOf()).toBeNull();

    const text = cardText();
    // The tour has no "1 / 3" style progress, only an "Introduction" badge; nor "Skip this step".
    expect(text).not.toContain("1 / 3");
    expect(text).toContain("介绍");
    expect(text).not.toContain("跳过这一步");
    expect(text).toContain("下一步");
  });

  it("holds the next button on the link-session step until the scan has a result", async () => {
    // "Linked sessions": the whole dialog is the lit area, and nothing inside can be clicked.
    anchor("associate-pick", () => rect({ left: 360, top: 90, width: 560, height: 560 }), "section");
    await mount("tour-associate-pick", { state: { scan: { status: "scanning", count: 0 } } });
    expect(cardText()).toContain("关联会话");
    expect(cardText()).toContain("正在扫描这台电脑上的历史会话…");
    const scanning = nextButton();
    expect(scanning.disabled).toBe(true);
    // Nothing inside the lit area takes clicks: none of the dialog's controls gets a ring.
    expect(innerRingOf()).toBeNull();
    expect(litRingOf()).toMatchObject({ quiet: true });

    // The button becomes clickable only once the scan has a result, and the card shows the count.
    await mount("tour-associate-pick", { state: { scan: { status: "done", count: 7 } } });
    expect(cardText()).toContain("已扫描到 7 个会话");
    expect(nextButton().disabled).toBe(false);
  });

  it("asks before leaving with a title and the line naming who leaves", async () => {
    await mount("reader");
    const exit = Array.from(document.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === "退出引导");
    await act(async () => {
      exit?.click();
    });
    await frames(4);

    // The settled copy splits this screen into a title and a body, and the name in the body is the hard-coded demo
    // member.
    const text = cardText();
    expect(text).toContain(zhCNMessages["collab.demo.exit.title"]);
    expect(text).toContain(zhCNMessages["collab.demo.exit.body"]);
    expect(text).not.toContain("{name}");
    const buttons = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"] button')).map((entry) => entry.textContent?.trim());
    expect(buttons).toContain(zhCNMessages["collab.demo.exit.continue"]);
    expect(buttons).toContain(zhCNMessages["collab.demo.exit.confirm"]);
  });

  it("asks the host to skip the join entry when the dialog has no join button", async () => {
    const skip = vi.fn();
    // None of the current anchors have create-join (in API Key mode that button does not render at all): the bubble
    // must not point at nothing.
    await mount("join-entry", { onSkipJoinEntry: skip });
    expect(skip).toHaveBeenCalledTimes(1);
  });

  it("keeps the join entry when the dialog really shows the join button", async () => {
    const skip = vi.fn();
    anchor("create-join", () => rect({ left: 320, top: 620, width: 88, height: 30 }), "button");
    await mount("join-entry", { onSkipJoinEntry: skip });
    expect(skip).not.toHaveBeenCalled();
    expect(litRingOf()).not.toBeNull();
  });

  it("draws the board mask on the join screen instead of a separate notice", async () => {
    anchor("board-members", () => rect({ left: 640, top: 48, width: 72, height: 26 }), "button");
    await mount("joined");

    // The joining screen is no longer a centered notice: the lit area wraps the member chip on the board, and the
    // card appears beside it as usual.
    expect(document.querySelector("[data-demo-join]")).toBeNull();
    expect(document.querySelector("[data-demo-mask]")).not.toBeNull();
    expect(litRingOf()).toMatchObject({ left: 633, top: 41, width: 86, height: 40, radius: 10, quiet: true });
    const text = cardText();
    expect(text).toContain(zhCNMessages["collab.demo.joined.body"]);
    expect(Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"] button')).map((entry) => entry.textContent?.trim()))
      .toContain(zhCNMessages["collab.demo.joined.continue"]);
    // No badge, no step name: the whole header row is absent.
    expect(document.querySelector(`.${styles.head}`)).toBeNull();
    expect(text).not.toContain("跳过这一步");
  });

  it("writes each of the six screens before the project with its own words and radius", async () => {
    const screens: Array<[DemoGuidePhase, string, number, MessageKey]> = [
      ["intro", "create-dialog", 18, "collab.demo.intro.body"],
      ["name", "create-name", 13, "collab.demo.name.body"],
      ["folder", "create-folder", 14, "collab.demo.folder.body"],
      ["collab", "create-collab", 13, "collab.demo.collab.body"],
      ["join-entry", "create-join", 10, "collab.demo.joinEntry.body"]
    ];
    for (const [phase, name, radius, key] of screens) {
      for (const element of Array.from(document.querySelectorAll("[data-demo-guide]"))) element.remove();
      anchor(name, () => rect({ left: 480, top: 300, width: 300, height: 60 }));
      await mount(phase);

      // The radius comes from the spec's table: one number per screen, and it is not in the CSS.
      expect(litRingOf(), phase).toMatchObject({ radius });
      // The body is exactly the sentence in the spec, checked screen by screen.
      expect(cardText(), phase).toContain(zhCNMessages[key]);
    }
  });

  it("keeps the intro screen's ring hidden and shows who is talking", async () => {
    anchor("create-dialog", () => rect({ left: 400, top: 120, width: 480, height: 560 }));
    await mount("intro");

    // The intro screen only dims and draws no ring: there is nothing on the identity card to click.
    expect(litRingOf()).toMatchObject({ radius: 18, quiet: true });
    const text = cardText();
    // The only screen before the project with a badge: the badge reads "Official" and the step name is the demo member.
    expect(text).toContain(zhCNMessages["collab.demo.intro.badge"]);
    expect(text).toContain(zhCNMessages["collab.demo.intro.name"]);
    expect(text).toContain(zhCNMessages["collab.demo.intro.body"]);
    expect(document.querySelector(`.${styles.head}`)).not.toBeNull();
  });

  it("closes the walkthrough with the approved words, invite before done", async () => {
    const invite = vi.fn();
    const close = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabDemoGuideOverlay
            state={{
              ...activeState("complete"),
              status: "complete",
              done: { task: true, ask: true, help: true },
              endReason: "finished"
            }}
            onNext={vi.fn()}
            onSkip={vi.fn()}
            onExit={vi.fn()}
            onRetry={vi.fn()}
            onCloseComplete={close}
            onInvite={invite}
          />
        </I18nProvider>
      );
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("体验完成");
    // Only one line about what comes next is left: the checklist (which steps were done) and the note about the
    // sharing mechanism are both gone.
    expect(dialog?.textContent).toContain("邀请其他同事进入项目，开启协作吧！");
    expect(dialog?.textContent).not.toContain("接续了成员的任务");
    expect(dialog?.textContent).not.toContain("结果回写到任务里");
    expect(dialog?.textContent).not.toContain("响应了成员的协助请求");
    expect(dialog?.textContent).not.toContain("成员之间可以直接接着推进");
    expect(dialog?.textContent).not.toContain("{name}");

    // The button order matches the prototype: the secondary "Invite teammates" on the left, the main "Done" on the right.
    const buttons = Array.from(dialog?.querySelectorAll("button") ?? []);
    expect(buttons.map((entry) => entry.textContent?.trim())).toEqual(["邀请同事", "完成"]);
    await act(async () => {
      buttons[0]?.click();
    });
    expect(invite).toHaveBeenCalledTimes(1);
    await act(async () => {
      buttons[1]?.click();
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("offers Back on every screen that has one, and keeps it off the ones that already happened", async () => {
    // The first step's read-only panel: the screen before it is the task row, so it can go back.
    await mount("reader");
    expect(cardText()).toContain("上一步");

    // The first step already has its reply: there is no going back, and the button does not appear.
    anchor("conversation", () => rect({ left: 100, top: 60, width: 1000, height: 620 }));
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabDemoGuideOverlay
            state={activeState("reply-done")}
            onNext={vi.fn()}
            onBack={vi.fn()}
            onSkip={vi.fn()}
            onExit={vi.fn()}
            onRetry={vi.fn()}
            onCloseComplete={vi.fn()}
            onInvite={vi.fn()}
          />
        </I18nProvider>
      );
    });
    await frames(6);
    expect(cardText()).toContain("任务已接续");
    expect(cardText()).not.toContain("上一步");
  });

  it("keeps Skip and Back in the same bottom row", async () => {
    const back = vi.fn();
    const skip = vi.fn();
    await mount("reader", { onBack: back, onSkip: skip });
    const labels = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .map((button) => button.textContent?.trim());
    expect(labels).toContain("退出引导");
    expect(labels).toContain("上一步");
    expect(labels).toContain("跳过这一步");

    // The three small texts and the buttons all belong in the bottom row: "Skip this step" used to take a line of
    // its own below the body and stacked into two rows against the right-aligned "Back", which looked cramped.
    const foot = document.querySelector<HTMLElement>(`.${styles.foot}`);
    expect(foot).not.toBeNull();
    const inFoot = Array.from(foot!.querySelectorAll<HTMLButtonElement>("button"))
      .map((button) => button.textContent?.trim());
    expect(inFoot).toEqual(["退出引导", "跳过这一步", "上一步"]);
    // No separate "Skip this step" line below the body any more.
    expect(document.querySelector(`.${styles.aside}`)).toBeNull();

    await act(async () => {
      foot!.querySelectorAll<HTMLButtonElement>("button")[2]?.click();
    });
    expect(back).toHaveBeenCalledTimes(1);
    await act(async () => {
      foot!.querySelectorAll<HTMLButtonElement>("button")[1]?.click();
    });
    expect(skip).toHaveBeenCalledTimes(1);
  });

  it("shakes once for a blocked click and never carries it into the next screen", async () => {
    await mount("reader");
    const shakeOf = () => document.querySelector<HTMLElement>("[data-demo-stroke]")?.classList.contains(styles.shake);
    // Clicking where clicks are blocked shakes once: that is the hint.
    document.querySelector<HTMLElement>("[data-demo-mask]")?.click();
    await frames(2);
    expect(shakeOf()).toBe(true);

    // Changing screens: the new screen no longer carries the previous screen's shake (it used to, so every press of
    // "Next" shook for no reason).
    anchor("board-task-row", () => rect({ left: 300, top: 300, width: 700, height: 60 }));
    await mount("task-row");
    expect(shakeOf()).toBe(false);
  });

  it("never prints a raw placeholder on the card", async () => {
    // The third step's waiting line carries no placeholder: nothing renders as a `{`.
    anchor("board-main", () => rect({ left: 100, top: 60, width: 1000, height: 620 }));
    await mount("help-waiting");

    expect(cardText()).toContain("小饭团");
    expect(cardText()).not.toContain("{");
    expect(document.body.textContent).not.toContain("{name}");
  });

  it("stands in the task itself on the last step and names who gets the result", async () => {
    anchor("assist-task", () => rect({ left: 100, top: 60, width: 1000, height: 620 }));
    await mount("help-running");

    // The person is in that task, and the card spells out who the result goes to; the third step's lit area is this
    // task page.
    expect(holeOf()).toEqual({ left: 94, top: 54, right: 1106, bottom: 686 });
    expect(document.body.textContent).toContain("3 / 3");
    expect(document.body.textContent).toContain("正在本机执行，完成后结果会回传给小饭团");
  });

  it("marks the one control a screen asks people to click with a breathing arrow", async () => {
    // The first step lights a whole task row: the tip is pinned to the midpoint of its lower edge, pointing up at it,
    // instead of running outside the row and covering the timestamp.
    anchor("board-task-row", () => rect({ left: 90, top: 300, width: 1000, height: 100 }));
    await mount("task-row");

    const hint = document.querySelector<HTMLElement>("[data-demo-click-hint]");
    expect(hint).toBeTruthy();
    // The ring is the task row plus 3px (87, 297, 1006, 106): tip = horizontal midpoint, lower edge.
    expect(hint!.dataset.demoClickHint).toBe("bottom");
    expect(Number.parseFloat(hint!.style.left)).toBe(590);
    expect(Number.parseFloat(hint!.style.top)).toBe(403);
    // Pointing at the control: pointing upwards from below is a 180° turn of the whole thing.
    expect(hint!.style.getPropertyValue("--hint-turn")).toBe("180deg");
    // One arrow plus two ripples: the breathing is left to CSS, and the ripple centre is this single anchor point of
    // the tip.
    expect(hint!.querySelectorAll("." + styles.clickRipple)).toHaveLength(2);
    expect(hint!.querySelector("." + styles.clickArrow)).toBeTruthy();
    // The arrow takes no clicks: lying on the control's edge must not block it.
    expect(hint!.getAttribute("aria-hidden")).toBe("true");

    // A small control ("Continue task" in the read panel's header): the tip lands on the midpoint of the button's
    // lower edge, and the whole arrow stays outside the button without covering the text.
    await mount("reader");
    const small = document.querySelector<HTMLElement>("[data-demo-click-hint]");
    expect(small).toBeTruthy();
    // The ring is "Continue task" plus 3px (1127, 93, 80, 34): tip = horizontal midpoint, lower edge.
    expect(small!.dataset.demoClickHint).toBe("bottom");
    expect(Number.parseFloat(small!.style.left)).toBe(1167);
    expect(Number.parseFloat(small!.style.top)).toBe(127);

    // Screens that only explain or only wait get no arrow at all: every stop of the board tour, and waiting for a
    // member to answer.
    anchor("board-list", () => rect({ left: 90, top: 132, width: 1000, height: 560 }));
    await mount("tour-board");
    expect(document.querySelector("[data-demo-click-hint]")).toBeNull();
    anchor("assist-task", () => rect({ left: 100, top: 60, width: 1000, height: 620 }));
    await mount("help-running");
    expect(holeOf()).not.toBeNull();
    expect(document.querySelector("[data-demo-click-hint]")).toBeNull();
  });

  it("waits for the target instead of drawing an overlay over nothing", async () => {
    for (const element of Array.from(document.querySelectorAll("[data-demo-guide]"))) element.remove();
    await mount("reader");
    expect(document.querySelector("[data-demo-mask]")).toBeNull();

    // The target shows up one beat later (a dialog or panel mounting after the guide): it still has to be drawn once
    // it appears.
    anchor("reader-panel", () => panelRect, "aside");
    anchor("reader-continue", () => continueRect, "button");
    await frames(6);

    expect(holeOf()).toEqual({ left: 794, top: 74, right: 1226, bottom: 766 });
  });
});
