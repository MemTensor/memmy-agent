// @vitest-environment happy-dom

/**
 * Every screenshot on the preview page maps to one guide phase: the `?view=demo-guide&step=…` keys must
 * line up one to one with the phases of the state machine.
 * This only guarantees two things: the new "before creating a project" phase can be drawn, and its lit
 * anchors also exist on the preview page.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DemoGuidePreview,
  DEMO_GUIDE_PREVIEW_STEPS,
  type DemoGuidePreviewStep
} from "./fixtures/collab-demo-guide-preview.js";


(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the demo guide preview", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(step: DemoGuidePreviewStep): Promise<void> {
    await act(async () => {
      root.render(<DemoGuidePreview step={step} />);
    });
    // The mask measures its position every frame: wait a few frames before asserting.
    for (let index = 0; index < 3; index += 1) {
      await act(async () => new Promise((resolve) => window.requestAnimationFrame(() => resolve(null))));
    }
  }

  it("covers the step before the project exists", async () => {
    expect(DEMO_GUIDE_PREVIEW_STEPS["0-create-project"]).toBe("create-project");
    await render("0-create-project");

    // The lit anchor is this button: the mask lights it only, and nothing else takes clicks.
    expect(document.querySelector("[data-demo-guide='create-project-submit']")).toBeTruthy();
    // The dialog's own dim backdrop yields to the mask, otherwise two layers of grey would stack.
    expect(document.querySelector("[data-demo-guide-yield-backdrop]")).toBeTruthy();
    // The name and the share switch are both filled in for the person.
    expect(document.body.textContent).toContain("项目协作体验");
  });

  it("lights the members on the board when the demo member joins", async () => {
    expect(DEMO_GUIDE_PREVIEW_STEPS["0-joined"]).toBe("joined");
    await render("0-joined");

    // Joining is no longer a centered prompt: the lit anchor is the member badge in the board header, and
    // the old [data-demo-join] is gone.
    expect(document.querySelector("[data-demo-guide='board-members']")).toBeTruthy();
    expect(document.querySelector("[data-demo-join]")).toBeNull();
    expect(document.body.textContent).not.toContain("小饭团加入了项目");
    expect(document.body.textContent).not.toContain("开始体验");
  });

  it("draws all six screens before the project exists, each on its own anchor", async () => {
    for (const [step, anchor] of [
      ["0-intro", "create-dialog"],
      ["0-name", "create-name"],
      ["0-folder", "create-folder"],
      ["0-collab", "create-collab"],
      ["0-join-entry", "create-join"],
      ["0-create-project", "create-project-submit"]
    ] as const) {
      await render(step);
      expect(document.querySelector(`[data-demo-guide='${anchor}']`)).toBeTruthy();
      // All six screens are on the create dialog: the name is filled in and the share switch is on.
      expect(document.body.textContent).toContain("项目协作体验");
    }
  });

  it("covers the tour steps on the board, ending on the board's new-task button", async () => {
    expect(DEMO_GUIDE_PREVIEW_STEPS["t-board"]).toBe("tour-board");
    expect(DEMO_GUIDE_PREVIEW_STEPS["t-tabs"]).toBe("tour-tabs");
    expect(DEMO_GUIDE_PREVIEW_STEPS["t-associate"]).toBe("tour-associate");
    expect(DEMO_GUIDE_PREVIEW_STEPS["t-associate-pick"]).toBe("tour-associate-pick");
    expect(DEMO_GUIDE_PREVIEW_STEPS["t-new-task"]).toBe("tour-new-task");

    // Every step's anchor exists on the preview page: the task list area, Request assist on a member row,
    // the linked tasks on the right of the toolbar, the link-session dialog,
    // and "New task" on the toolbar (no longer the "+" on a sidebar project row).
    // The "project name and members" step has been deleted and there is no board-header anchor; the tab row
    // on the board went away together with "Assist".
    for (const [step, anchor] of [
      ["t-board", "board-list"],
      ["t-tabs", "board-member-ask"],
      ["t-associate", "board-associate"],
      ["t-associate-pick", "associate-pick"],
      ["t-new-task", "board-new-task"]
    ] as const) {
      await render(step);
      expect(document.querySelector(`[data-demo-guide='${anchor}']`)).toBeTruthy();
      // The tour section has no stroke: no control there is marked as clickable.
      expect(document.querySelector("[data-demo-stroke]")).toBeNull();
    }
    // Five stops; the "link session" stop has a second preview for its unauthorized look.
    expect(new Set(Object.values(DEMO_GUIDE_PREVIEW_STEPS).filter((phase) => phase.startsWith("tour-")))).toHaveLength(5);
    // The "link session" stop really lays out scanned sessions and their count (the count renders in the
    // real client, so the preview only checks the dialog itself).
    await render("t-associate-pick");
    expect(document.body.textContent).toContain("共 3 个会话");
    expect(document.body.textContent).not.toContain("这里只做展示");
    // The unauthorized look of the same stop: the dialog is an authorization note, no session is listed and
    // no text sits at the bottom.
    await render("t-associate-lock");
    expect(document.body.textContent).toContain("允许 Memmy 读取本机 Agent 的任务？");
    expect(document.body.textContent).not.toContain("共 3 个会话");
    expect(document.querySelector("[data-demo-guide='associate-pick'] footer")).toBeNull();
    await render("t-board");
    expect(document.querySelector("[data-demo-guide='board-header']")).toBeNull();
  });

  it("shows the task page itself once the assist is allowed", async () => {
    expect(DEMO_GUIDE_PREVIEW_STEPS["3-running"]).toBe("help-running");
    expect(DEMO_GUIDE_PREVIEW_STEPS["3-done"]).toBe("help-done");
    await render("3-running");
    // Standing inside that task: the assist chip says whose request it is, that it is once only, and running.
    expect(document.querySelector("[data-collab-assist-chip]")?.textContent).toBe("小饭团的 Memmy 请求");
    expect(document.querySelector("[data-collab-assist-chip]")?.getAttribute("data-state")).toBe("running");
    expect(document.body.textContent).toContain("执行中");
    // The lit anchor is on this task page (the assist row on the board is not the target).
    expect(document.querySelector("[data-demo-guide='assist-task']")).toBeTruthy();
    expect(document.querySelector("[data-demo-guide='assist-row']")).toBeNull();

    await render("3-done");
    // After the run: the assist chip reaches done, one bottom line states who received the result, and the
    // card offers Done.
    // Finishing is the success tier and must not share the red used for "stopped".
    expect(document.querySelector("[data-collab-assist-chip]")?.getAttribute("data-state")).toBe("done");
    expect(document.querySelector("[data-collab-assist-dock]")?.textContent).toContain("结果已发给小饭团");
    expect(document.body.textContent).toContain("完成");
  });

  it("still draws every other step", async () => {
    for (const step of [...Object.keys(DEMO_GUIDE_PREVIEW_STEPS), "complete", "error"] as DemoGuidePreviewStep[]) {
      await render(step);
      expect(document.body.textContent?.length ?? 0).toBeGreaterThan(0);
    }
  });
});
