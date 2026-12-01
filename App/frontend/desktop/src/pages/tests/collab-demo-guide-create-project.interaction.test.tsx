// @vitest-environment happy-dom

/**
 * Whether a new project carries the demo marker: only when the person has no online project yet and this
 * create shares it. Carrying the marker does not promise a demo — the cloud also weighs the switch,
 * the roster and whether the person has already tried it, and the walkthrough starts only when
 * `demo.active` comes back.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addCollabProject, getCollabProjectsSnapshot, loadCollabProjects, requestCreateProject, resetCollabProjectsStore } from "../../app/collab-projects-store.js";
import {
  clearDemoGuideDone,
  dispatchDemoGuide,
  markDemoGuideDone,
  setDemoGuideStateForTest,
  startDemoGuideBeforeProject
} from "../../app/collab-demo-guide-store.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { CreateProjectModal } from "../collab-create-project-dialog.js";

const mocks = vi.hoisted(() => ({
  mutateProject: vi.fn(),
  prepareDirectory: vi.fn(),
  createProject: vi.fn(),
  bindLocalProject: vi.fn()
}));

vi.mock("../../app/agent-runtime-bridge.js", () => ({
  useOptionalAgentRuntimeBridge: () => ({ taskStateCoordinator: { mutateProject: mocks.mutateProject } })
}));

vi.mock("../../app/providers.js", () => ({
  useOptionalApiClients: () => ({ clients: { runtimeConfig: { baseUrl: "http://127.0.0.1:1" } } })
}));

vi.mock("../../api/projects-client.js", () => ({
  prepareProjectDirectory: mocks.prepareDirectory
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  }
}

/**
 * Makes the cloud's "can this person try it now" answer a fixed value.
 *
 * `demoEligible` in the project list response is the result of the cloud's `eligible()`, and it decides
 * whether the create dialog runs the six screens.
 */
async function setDemoEligible(eligible: boolean): Promise<void> {
  await loadCollabProjects({
    listProjects: async () => ({ projects: [], demoEligible: eligible })
  } as never);
}

describe("new project dialog and the demo flag", () => {
  let container: HTMLDivElement;
  let root: Root;

  function nameInput(): HTMLInputElement {
    const input = document.querySelector<HTMLInputElement>(".modal-body input:not([type='checkbox'])");
    expect(input).toBeTruthy();
    return input!;
  }

  function type(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function submitButton(): HTMLElement {
    const target = Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((button) => button.textContent?.trim() === "创建项目");
    expect(target).toBeTruthy();
    return target!;
  }

  /** Starts the guide and walks "Next" to the last screen: only there does the name field accept
   * typing and "Create project" become clickable. */
  async function advanceToCreateScreen(): Promise<void> {
    // In the real path app-frame starts the guide after the dialog opens; this adds that step.
    await act(async () => {
      startDemoGuideBeforeProject();
    });
    for (let step = 0; step < 5; step += 1) {
      await act(async () => {
        dispatchDemoGuide({ type: "next" });
      });
    }
  }

  /** Opens the dialog the way the walkthrough entry does: the guide fills in the name and the share switch. */
  async function renderDemoDialog(overrides?: {
    shareAvailable?: boolean;
    onJoinProject?: boolean;
    /** An option on that helper that jumps straight to the last screen: cases really typing and submitting use it. */
    advanceToCreate?: boolean;
  }): Promise<void> {
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CreateProjectModal
            open
            defaultShare
            demo
            shareAvailable={overrides?.shareAvailable}
            onJoinProject={overrides?.onJoinProject === false ? undefined : vi.fn()}
            collab={{ createProject: mocks.createProject, bindLocalProject: mocks.bindLocalProject } as never}
            onClose={vi.fn()}
            onCreated={vi.fn()}
            onShared={vi.fn()}
            onBound={vi.fn()}
            onBindFailed={vi.fn()}
            onShareFailed={vi.fn()}
          />
        </I18nProvider>
      );
    });
    await flush();
    if (overrides?.advanceToCreate) await advanceToCreateScreen();
  }

  /** All the guide anchors on the dialog. */
  function anchors(): string[] {
    return Array.from(document.querySelectorAll<HTMLElement>("[data-demo-guide]"))
      .map((element) => element.getAttribute("data-demo-guide") ?? "");
  }

  async function createNamed(name: string): Promise<void> {
    await act(async () => type(nameInput(), name));
    await act(async () => submitButton().click());
    await flush();
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    resetCollabProjectsStore();
    // The local "guide already exited" marker is irrelevant here; every case starts from a clean state.
    clearDemoGuideDone();
    // By default the cloud says this person can still try it: that decides whether the six screens run, and
    // cases forbidding a demo set it to false themselves.
    await setDemoEligible(true);
    mocks.prepareDirectory.mockResolvedValue("/Users/me/.memmy/local-projects/demo");
    mocks.mutateProject.mockResolvedValue({ status: "committed", project: { id: "local-1" } });
    mocks.createProject.mockResolvedValue({
      project: {
        id: "cloud-1",
        name: "demo",
        role: "owner",
        memberCount: 2,
        sessionCount: 0,
        createdAt: null,
        localProjectId: null,
        demo: { active: true, memberUserId: "9001", memberName: "小饭团", step: "1" }
      }
    });
    mocks.bindLocalProject.mockResolvedValue(undefined);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CreateProjectModal
            open
            // The launch card and the sidebar's first create both open sharing by default; the demo appears only
            // on that path.
            defaultShare
            collab={{ createProject: mocks.createProject, bindLocalProject: mocks.bindLocalProject } as never}
            onClose={vi.fn()}
            onCreated={vi.fn()}
            onShared={vi.fn()}
            onBound={vi.fn()}
            onBindFailed={vi.fn()}
            onShareFailed={vi.fn()}
          />
        </I18nProvider>
      );
    });
    await flush();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetCollabProjectsStore();
    setDemoGuideStateForTest(null);
    clearDemoGuideDone();
  });

  it("opens the walkthrough entrance with the name and sharing already set", async () => {
    await renderDemoDialog();

    // The name is filled in for the person, who types nothing.
    expect(nameInput().value).toBe("项目协作体验");
    const shareSwitch = document.querySelector<HTMLElement>("[role='switch']");
    expect(shareSwitch?.getAttribute("aria-checked")).toBe("true");
    // Create project is the only lit area: the anchor sits on this button.
    expect(submitButton().getAttribute("data-demo-guide")).toBe("create-project-submit");
    // The dialog's own dim backdrop yields to the mask, otherwise two layers of grey would stack.
    expect(document.querySelector(".modal-backdrop")?.className).toContain("backdropYield");
    // The name field does not grab the cursor: this step is about clicking Create project.
    expect(document.activeElement).not.toBe(nameInput());
  });

  it("marks every control the walkthrough steps through", async () => {
    await renderDemoDialog();

    // One lit area per screen across the six: the whole dialog, the name, the folder, the share switch,
    // Join project at bottom left and Create project at the bottom.
    expect(anchors().sort()).toEqual([
      "create-collab",
      "create-dialog",
      "create-folder",
      "create-join",
      "create-name",
      "create-project-submit"
    ]);
    // Lit areas nest: the outer one frames the whole dialog, and the four inside each frame one item.
    const dialog = document.querySelector("[data-demo-guide='create-dialog']");
    expect(dialog?.getAttribute("role")).toBe("dialog");
    for (const inner of ["create-name", "create-folder", "create-collab"]) {
      expect(dialog?.querySelector(`[data-demo-guide='${inner}']`)).toBeTruthy();
    }
  });

  it("skips the join anchor when there is no join button", async () => {
    // API Key mode has no cloud account to join: the whole share entry is absent from the dialog.
    await renderDemoDialog({ shareAvailable: false });
    expect(anchors()).toEqual([]);

    // Collaboration is available but this create offers no "Join project" entry: every other anchor is
    // there and only create-join is missing, so the state machine skips that step rather than pointing a
    // bubble at an element that does not exist.
    await renderDemoDialog({ onJoinProject: false });
    expect(anchors()).not.toContain("create-join");
    expect(anchors()).toContain("create-project-submit");
  });

  it("asks the cloud for the demo on the first shared project", async () => {
    await createNamed("项目协作体验");
    expect(mocks.createProject).toHaveBeenCalledWith("项目协作体验", "/Users/me/.memmy/local-projects/demo", { demo: true, localProjectId: "local-1" });
  });

  it("leaves an ordinary new project empty and without the anchor", async () => {
    // A plain create from the sidebar: the name stays empty for the person to type, the button carries no
    // guide anchor, and nothing else hangs one either.
    expect(nameInput().value).toBe("");
    expect(submitButton().getAttribute("data-demo-guide")).toBeNull();
    expect(anchors()).toEqual([]);
  });

  it("never asks for the demo once an online project exists", async () => {
    await act(async () => {
      addCollabProject({
        id: "p-existing",
        name: "旧的协作项目",
        role: "owner",
        memberCount: 2,
        sessionCount: 1,
        createdAt: null,
        localProjectId: "local-9"
      });
    });
    await createNamed("第二个项目");
    expect(mocks.createProject).toHaveBeenCalledWith("第二个项目", "/Users/me/.memmy/local-projects/demo", { demo: false, localProjectId: "local-1" });
  });

  it("still asks for the demo from the launch card when the person already has one", async () => {
    // The launch card entry already asks for the demo: the marker comes anyway when the person already has
    // a collaboration project, and the cloud decides from the roster and past use.
    await act(async () => {
      addCollabProject({
        id: "p-existing",
        name: "旧的协作项目",
        role: "owner",
        memberCount: 2,
        sessionCount: 1,
        createdAt: null,
        localProjectId: "local-9"
      });
    });
    await renderDemoDialog({ advanceToCreate: true });
    await createNamed("项目协作体验");
    expect(mocks.createProject).toHaveBeenCalledWith("项目协作体验", "/Users/me/.memmy/local-projects/demo", { demo: true, localProjectId: "local-1" });
  });
  /**
   * The cloud says this person cannot demo it now (already tried, switch off, not on the roster): the six
   * screens must not start.
   *
   * The decision is made once, when the dialog opens (`requestCreateProject`), so the dialog, the prefilled
   * name and the mask all land at the same moment.
   * Recalculating from `demoEligible` inside the dialog would add a timing gap: the roster arrives
   * asynchronously with the list.
   */
  it("opens an ordinary dialog when the cloud cannot demo this person", async () => {
    await act(async () => {
      await setDemoEligible(false);
    });
    await act(async () => {
      requestCreateProject({ share: true, demo: true });
    });

    // The roster forbids a demo: this create opens as a plain one, the dialog receives demo false, and
    // neither the prefilled name nor the six lit areas appear.
    expect(getCollabProjectsSnapshot().createDemo).toBe(false);
    // Sharing still opens by default, as the launch card intends.
    expect(getCollabProjectsSnapshot().createShareDefault).toBe(true);
  });

  /**
   * The roster arrives after the dialog: the mask is not added a second time.
   *
   * Adding it then means the dialog shows first and the person is already typing the name when the mask
   * comes down: the prefilled name is cleared, the mask covers the field, and
   * "Create project" stays grey because the name is empty, so both paths are blocked.
   */
  it("never adds the walkthrough to a dialog that is already open", async () => {
    await act(async () => {
      resetCollabProjectsStore();
      requestCreateProject({ share: true, demo: true });
    });
    // The roster has not been read yet: open a plain create and do not guess.
    expect(getCollabProjectsSnapshot().createDemo).toBe(false);

    await act(async () => {
      await setDemoEligible(true);
    });
    // The roster then says yes: this create still changes nothing, because what the person already touched
    // must not be swapped out.
    expect(getCollabProjectsSnapshot().createDemo).toBe(false);
  });

  /**
   * While the six screens run on the dialog, the name field does not take clicks yet.
   *
   * The mask can only be drawn once it has measured the anchors, and in those frames the dialog looks
   * like a plain create; if the person clicks into the name field now and deletes the filled name,
   * the mask that then comes down can neither restore it nor let Create project be clicked.
   */
  it("holds the name field and the submit button before the last screen", async () => {
    await act(async () => {
      startDemoGuideBeforeProject();
    });
    await renderDemoDialog();
    expect(document.querySelector<HTMLElement>("[data-demo-guide='create-name']")?.style.pointerEvents).toBe("none");
    // `pointerEvents` only blocks the mouse, while keyboard Tab can still focus the field and backspace
    // the text, so the name field is also read-only and skipped by Tab.
    expect(nameInput().readOnly).toBe(true);
    expect(nameInput().tabIndex).toBe(-1);
    // Create project takes no clicks before the last screen either: a click while the mask is not drawn
    // would create the project without walking a single screen.
    expect(submitButton().hasAttribute("disabled")).toBe(true);

    // The guide closes (exit, skip, or the cloud calling it done): the name field takes clicks again.
    await act(async () => {
      setDemoGuideStateForTest(null);
    });
    expect(document.querySelector<HTMLElement>("[data-demo-guide='create-name']")?.style.pointerEvents ?? "").toBe("");
    expect(nameInput().readOnly).toBe(false);
  });

  /**
   * The first frames before the guide starts have to be blocked too: the dialog and the guide do not
   * mount in the same tick, and app-frame's effect starts the guide.
   * Checking only whether the guide is active misses that first frame, when the dialog already carries
   * the prefilled name and Create project is already lit.
   */
  it("holds the fields on the very first frame, before the walkthrough starts", async () => {
    await renderDemoDialog();
    // This step does not call startDemoGuideBeforeProject: the dialog renders first and the guide starts
    // one tick later.
    expect(nameInput().value).toBe("项目协作体验");
    expect(nameInput().readOnly).toBe(true);
    expect(submitButton().hasAttribute("disabled")).toBe(true);
  });

  it("lets the real create button be pressed on the last screen", async () => {
    await act(async () => {
      startDemoGuideBeforeProject();
    });
    await renderDemoDialog();

    // Next all the way to the last screen: Create project is clickable only here; the name stays read-only
    // and the person neither needs to nor can rename it.
    await advanceToCreateScreen();
    expect(nameInput().readOnly).toBe(true);
    expect(nameInput().value).toBe("项目协作体验");
    expect(submitButton().hasAttribute("disabled")).toBe(false);
  });

  it("never asks for the demo once this machine has left the walkthrough", async () => {
    // The person clicked "Exit guide": the local marker is written, so the next shared create no longer
    // asks for a demo.
    markDemoGuideDone();
    await createNamed("我的第一个项目");
    expect(mocks.createProject).toHaveBeenCalledWith("我的第一个项目", "/Users/me/.memmy/local-projects/demo", { demo: false, localProjectId: "local-1" });

    // The launch card entry carries no marker either: after a local exit the guide is not offered again.
    await renderDemoDialog();
    await createNamed("项目协作体验");
    expect(mocks.createProject).toHaveBeenLastCalledWith("项目协作体验", "/Users/me/.memmy/local-projects/demo", { demo: false, localProjectId: "local-1" });
  });

  it("still asks for the demo when the person has only joined others' projects", async () => {
    await act(async () => {
      addCollabProject({
        id: "p-joined",
        name: "同事的项目",
        role: "member",
        memberCount: 3,
        sessionCount: 4,
        createdAt: null,
        localProjectId: "local-8"
      });
    });
    await createNamed("我的第一个项目");
    expect(mocks.createProject).toHaveBeenCalledWith("我的第一个项目", "/Users/me/.memmy/local-projects/demo", { demo: true, localProjectId: "local-1" });
  });
});
