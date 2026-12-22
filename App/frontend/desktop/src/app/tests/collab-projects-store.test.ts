/** Project sharing store tests: the sidebar and the board read one cloud list and one open project. */
import { beforeEach, describe, expect, it } from "vitest";
import { boardCache } from "../collab-board-cache.js";
import type { CollabClient, CollabProject } from "../../api/collab-client.js";
import {
  addCollabProject,
  addPendingApplication,
  clearCollabProjects,
  closeCreateProject,
  consumeTaskPickerRequest,
  getCollabProjectsSnapshot,
  loadCollabProjects,
  markCollabProjectAssistReceiving,
  projectsWithoutLocalProject,
  removeCollabProject,
  replaceCollabProject,
  requestCreateProject,
  requestTaskPicker,
  resetCollabProjectsStore,
  selectCollabProject,
  sharedProjectFor,
  shouldDemoOnNewProject,
  subscribeCollabProjects
} from "../collab-projects-store.js";

function project(id: string, name = id, localProjectId: string | null = null): CollabProject {
  return { id, name, role: "owner", memberCount: 1, sessionCount: 0, createdAt: null, localProjectId };
}

function clientWith(
  list: () => Promise<CollabProject[]>,
  applications?: { projectId: string; projectName: string }[],
  decisions?: { projectId: string; projectName: string; status: "approved" | "rejected"; decidedAt: string | null }[]
): CollabClient {
  return {
    listProjects: async () => {
      const projects = await list();
      if (applications === undefined && decisions === undefined) return { projects };
      return {
        projects,
        ...(applications === undefined ? {} : { applications }),
        ...(decisions === undefined ? {} : { decisions })
      };
    },
    createProject: async (name) => ({ project: project("new", name) }),
    listSessions: async () => ({ project: project("x"), sessions: [], total: 0 }),
    listLocalSessions: async () => ({ sessions: [], refreshing: false }),
    getLinks: async () => ({ groups: [], sessions: [] }),
    saveLinks: async () => ({ uploaded: 0, removed: 0, failed: 0 }),
    removeSession: async () => undefined
  } as CollabClient;
}

beforeEach(() => {
  resetCollabProjectsStore();
});

describe("collab projects store", () => {
  it("discards only the missing project and rejects late lists from a signed-out account", async () => {
    const first = boardCache("member", "a");
    const second = boardCache("member", "b");
    await loadCollabProjects(clientWith(async () => [project("b")]));
    expect(first.controller.signal.aborted).toBe(true);
    expect(second.controller.signal.aborted).toBe(false);
    let finish!: (value: CollabProject[]) => void;
    const pending = loadCollabProjects(clientWith(() => new Promise((resolve) => { finish = resolve; })));
    clearCollabProjects();
    expect(second.controller.signal.aborted).toBe(true);
    finish([project("b")]);
    await pending;
    expect(getCollabProjectsSnapshot().projects).toBeNull();
    expect(boardCache("member", "b")).not.toBe(second);
  });

  it("loads the shared projects without picking one", async () => {
    await loadCollabProjects(clientWith(async () => [project("a"), project("b")]));

    expect(getCollabProjectsSnapshot().projects?.map((item) => item.id)).toEqual(["a", "b"]);
    // The board's subject is a local project, so loading the cloud list must not move it.
    expect(getCollabProjectsSnapshot().selectedId).toBeNull();
    expect(getCollabProjectsSnapshot().loading).toBe(false);
  });

  it("keeps the open project across reloads", async () => {
    await loadCollabProjects(clientWith(async () => [project("a", "a", "local-a")]));
    selectCollabProject("local-a");

    await loadCollabProjects(clientWith(async () => [project("a", "a", "local-a")]));

    expect(getCollabProjectsSnapshot().selectedId).toBe("local-a");
  });

  it("keeps the open project when sharing stops", async () => {
    await loadCollabProjects(clientWith(async () => [project("a", "a", "local-a")]));
    selectCollabProject("local-a");

    removeCollabProject("a");

    expect(getCollabProjectsSnapshot().projects).toEqual([]);
    // The project is still on this computer; only its cloud record went away.
    expect(getCollabProjectsSnapshot().selectedId).toBe("local-a");
  });

  it("keeps the unloaded list and the reason when the first load fails", async () => {
    await loadCollabProjects(clientWith(async () => {
      throw new Error("请先登录 Memmy 后使用项目");
    }));

    // The first read has not reached the cloud yet, so it is null, letting the sidebar tell "not loaded" apart from
    // "really no project".
    expect(getCollabProjectsSnapshot().projects).toBeNull();
    expect(getCollabProjectsSnapshot().error).toContain("请先登录");
    expect(getCollabProjectsSnapshot().selectedId).toBeNull();
  });

  it("puts a newly shared project first without moving the board", async () => {
    await loadCollabProjects(clientWith(async () => [project("a")]));

    addCollabProject(project("b"));

    expect(getCollabProjectsSnapshot().projects?.map((item) => item.id)).toEqual(["b", "a"]);
    expect(getCollabProjectsSnapshot().selectedId).toBeNull();
  });

  it("updates a project in place after the board reloads it", async () => {
    await loadCollabProjects(clientWith(async () => [project("a")]));

    replaceCollabProject(project("a", "更名为 A"));

    expect(getCollabProjectsSnapshot().projects?.[0]?.name).toBe("更名为 A");
  });

  it("keeps the assist receivers when a response omits the field", async () => {
    const listed: CollabProject = {
      ...project("a"),
      assistReceivers: [{ userId: "8", name: "陈可", mine: false }]
    };
    await loadCollabProjects(clientWith(async () => [listed]));

    // An older backend sends no "who receives assist requests" with the session list, a rename or saved guidelines:
    // writing the project back from such a response must not empty that list.
    replaceCollabProject({ ...project("a"), sessionCount: 3 });

    expect(getCollabProjectsSnapshot().projects?.[0]?.assistReceivers).toEqual(listed.assistReceivers);
    expect(getCollabProjectsSnapshot().projects?.[0]?.sessionCount).toBe(3);
  });

  it("believes an empty receiver list instead of keeping the previous one", async () => {
    const listed: CollabProject = {
      ...project("a"),
      assistReceivers: [{ userId: "8", name: "陈可", mine: false }]
    };
    await loadCollabProjects(clientWith(async () => [listed]));

    // Every project view now carries the receivers, so an empty array means the last person switched receiving off.
    // Keeping the old set here is what left a "request assist" button on screen after nobody could be asked any more.
    replaceCollabProject({ ...project("a"), assistReceivers: [], sessionCount: 4 });

    expect(getCollabProjectsSnapshot().projects?.[0]?.assistReceivers).toEqual([]);
    expect(getCollabProjectsSnapshot().projects?.[0]?.sessionCount).toBe(4);
  });

  it("finds the cloud record of a local project", () => {
    const projects = [project("a", "a", "local-a"), project("b", "b", null)];

    expect(sharedProjectFor(projects, "local-a")?.id).toBe("a");
    expect(sharedProjectFor(projects, "local-b")).toBeNull();
    expect(sharedProjectFor(null, "local-a")).toBeNull();
  });

  it("treats a binding to a removed local project as no binding at all", () => {
    // Removing a local project never goes back and changes the cloud record, so the cloud may still point at a local
    // project that no longer exists. If self-healing only accepted "never bound", such a project would be recognised
    // by neither side and would never appear in the sidebar again.
    const projects = [
      project("alive", "alive", "local-alive"),
      project("orphan", "orphan", "local-removed"),
      project("never", "never", null)
    ];

    expect(projectsWithoutLocalProject(projects, ["local-alive"]).map((item) => item.id))
      .toEqual(["orphan", "never"]);
    // With no local project at all, every cloud project has to be recreated; when the list could not be read
    // nothing can be done.
    expect(projectsWithoutLocalProject(projects, []).map((item) => item.id))
      .toEqual(["alive", "orphan", "never"]);
    expect(projectsWithoutLocalProject(null, ["local-alive"])).toEqual([]);
  });

  it("only trusts the local project list once it has been read", () => {
    // When the list has not been read, projects is empty, and comparing against it would take every cloud project
    // for one without a home and create it a second time.
    const projects = [project("alive", "alive", "local-alive"), project("never", "never", null)];

    expect(projectsWithoutLocalProject(projects, null).map((item) => item.id)).toEqual(["never"]);
  });

  it("keeps the open state until it is closed, for every mounted frame", () => {
    requestCreateProject();
    expect(getCollabProjectsSnapshot().createOpen).toBe(true);

    // Opening and closing both live in the store: a close from anywhere takes effect for every mounted frame, so
    // closing it and then switching to another page does not bring up another dialog.
    closeCreateProject();
    expect(getCollabProjectsSnapshot().createOpen).toBe(false);
    expect(getCollabProjectsSnapshot().createDemo).toBe(false);

    // Closing again changes nothing, so onClose and onCreated can both call it.
    closeCreateProject();
    expect(getCollabProjectsSnapshot().createOpen).toBe(false);
  });

  it("carries the walkthrough entry through the create request", async () => {
    // The cloud list says this person may try the demo; only then does this run have its six screens.
    await loadCollabProjects(clientWithEligibility([], true));
    // Pressing "New project" on the launch card: the dialog prefills the name, opens sharing early, and has the
    // guide stop at "create project".
    requestCreateProject({ share: true, demo: true });
    expect(getCollabProjectsSnapshot()).toMatchObject({ createOpen: true, createShareDefault: true, createDemo: true });

    // Seen once and cleared: a later new project from the sidebar does not carry the experience again.
    closeCreateProject();
    expect(getCollabProjectsSnapshot()).toMatchObject({ createOpen: false, createShareDefault: false, createDemo: false });

    // An ordinary new project from the sidebar or the board's empty state carries no such flag.
    requestCreateProject();
    expect(getCollabProjectsSnapshot().createDemo).toBe(false);
    requestCreateProject({ share: true });
    expect(getCollabProjectsSnapshot().createDemo).toBe(false);
    closeCreateProject();
  });

  it("keeps a just-submitted application until the cloud lists it, then replaces the list", async () => {
    addPendingApplication({ projectId: "cloud-1", projectName: "Memmy 开发" });
    expect(getCollabProjectsSnapshot().applications).toEqual([{ projectId: "cloud-1", projectName: "Memmy 开发" }]);

    await loadCollabProjects(clientWith(async () => []));
    expect(getCollabProjectsSnapshot().applications).toEqual([{ projectId: "cloud-1", projectName: "Memmy 开发" }]);

    await loadCollabProjects(clientWith(async () => [project("cloud-1", "Memmy 开发")]));
    expect(getCollabProjectsSnapshot().applications).toEqual([]);

    addPendingApplication({ projectId: "cloud-1", projectName: "Memmy 开发" });
    await loadCollabProjects(clientWith(async () => [], []));
    expect(getCollabProjectsSnapshot().applications).toEqual([]);
  });

  it("asks the board for the session picker once, then clears it", () => {
    requestTaskPicker("local-a");
    expect(getCollabProjectsSnapshot().taskPickerFor).toBe("local-a");

    consumeTaskPickerRequest();
    expect(getCollabProjectsSnapshot().taskPickerFor).toBeNull();
  });

  it("keeps reviewed applications for the result toast, and holds them when the cloud is older", async () => {
    const decision = { projectId: "cloud-1", projectName: "Memmy 开发", status: "approved" as const, decidedAt: "2026-10-29T02:00:00.000Z" };
    await loadCollabProjects(clientWith(async () => [project("cloud-1")], [], [decision]));
    expect(getCollabProjectsSnapshot().decisions).toEqual([decision]);

    // The backend does not have this column yet: keep the previous result and record it once the front end has
    // shown its notice.
    await loadCollabProjects(clientWith(async () => [project("cloud-1")]));
    expect(getCollabProjectsSnapshot().decisions).toEqual([decision]);

    // An empty list from the cloud clears it instead of leaving it hanging forever.
    await loadCollabProjects(clientWith(async () => [project("cloud-1")], [], []));
    expect(getCollabProjectsSnapshot().decisions).toEqual([]);
  });

  it("records the receiving switch the settings page just flipped", async () => {
    await loadCollabProjects(clientWith(async () => [{ ...project("a"), acceptAssist: false }]));
    let notifications = 0;
    const unsubscribe = subscribeCollabProjects(() => {
      notifications += 1;
    });

    markCollabProjectAssistReceiving("a", true);
    expect(getCollabProjectsSnapshot().projects?.[0]?.acceptAssist).toBe(true);
    expect(notifications).toBe(1);

    // An unchanged value notifies nobody: the board and the sidebar need no redraw.
    markCollabProjectAssistReceiving("a", true);
    expect(notifications).toBe(1);
    unsubscribe();
  });

  it("stays silent when a reload or a board refresh brings the same content", async () => {
    await loadCollabProjects(clientWith(async () => [project("a", "a", "local-a")]));
    let notifications = 0;
    const unsubscribe = subscribeCollabProjects(() => {
      notifications += 1;
    });

    // Returning to the window and the board's polling both read again: identical content is not announced, so the
    // sidebar and the board need no redraw.
    await loadCollabProjects(clientWith(async () => [project("a", "a", "local-a")]));
    replaceCollabProject(project("a", "a", "local-a"));
    expect(notifications).toBe(0);

    // A real change is still written back.
    replaceCollabProject(project("a", "更名为 A", "local-a"));
    expect(notifications).toBe(1);
    expect(getCollabProjectsSnapshot().projects?.[0]?.name).toBe("更名为 A");
    unsubscribe();
  });
});

/** A client carrying only the project list and `demoEligible`: those two fields are exactly what path B's decision needs. */
function clientWithEligibility(projects: CollabProject[], demoEligible?: boolean): CollabClient {
  return {
    listProjects: async () => (demoEligible === undefined ? { projects } : { projects, demoEligible })
  } as CollabClient;
}

/** Only online projects the person owns count: a project one is merely a member of does not affect "the first new project". */
function memberProject(id: string): CollabProject {
  return { id, name: id, role: "member", memberCount: 3, sessionCount: 2, createdAt: null, localProjectId: null };
}

describe("cloud walkthrough eligibility", () => {
  it("starts from false and stays false when the cloud has no such field", async () => {
    // An older cloud does not return this field: it defaults to false and does not lead into the demo.
    expect(getCollabProjectsSnapshot().demoEligible).toBe(false);
    await loadCollabProjects(clientWithEligibility([]));
    expect(getCollabProjectsSnapshot().demoEligible).toBe(false);
  });

  it("stores the flag the cloud grants, and drops it when a later list omits it", async () => {
    await loadCollabProjects(clientWithEligibility([], true));
    expect(getCollabProjectsSnapshot().demoEligible).toBe(true);

    // Back on an older backend, or the cloud changed its answer: no such field means false, and the earlier true is
    // not carried over.
    await loadCollabProjects(clientWithEligibility([]));
    expect(getCollabProjectsSnapshot().demoEligible).toBe(false);
  });
});

describe("whether the sidebar's new project opens the walkthrough", () => {
  it("takes it when the collaboration is on, nothing is owned and the cloud allows it", async () => {
    await loadCollabProjects(clientWithEligibility([], true));
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: false })).toBe(true);
  });

  it("skips it in API Key mode", async () => {
    await loadCollabProjects(clientWithEligibility([], true));
    expect(shouldDemoOnNewProject({ collabEnabled: false, demoGuideActive: false })).toBe(false);
  });

  it("skips it while another walkthrough is running", async () => {
    await loadCollabProjects(clientWithEligibility([], true));
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: true })).toBe(false);
  });

  it("skips it once the person owns an online project", async () => {
    await loadCollabProjects(clientWithEligibility([project("mine")], true));
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: false })).toBe(false);

    // Having only joined someone else's project does not count: the first project of one's own can still be tried.
    await loadCollabProjects(clientWithEligibility([memberProject("theirs")], true));
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: false })).toBe(true);
  });

  it("skips it once this machine has already left the walkthrough", async () => {
    await loadCollabProjects(clientWithEligibility([], true));
    // Exited before the project existed: the cloud has no project to record and can only say "may try it", so the
    // local flag has to take effect earlier.
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: false, demoGuideDone: true })).toBe(false);
    // Before the flag is written it still enters the demo.
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: false, demoGuideDone: false })).toBe(true);
  });

  it("skips it when the cloud does not allow another walkthrough", async () => {
    await loadCollabProjects(clientWithEligibility([], false));
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: false })).toBe(false);

    // An older cloud that carries no such field at all gives false as well.
    await loadCollabProjects(clientWithEligibility([]));
    expect(shouldDemoOnNewProject({ collabEnabled: true, demoGuideActive: false })).toBe(false);
  });
});
