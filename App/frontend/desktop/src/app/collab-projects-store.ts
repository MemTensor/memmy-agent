/**
 * Cloud sharing state for projects. A project is a local Memmy project; a cloud project is attached to it and
 * names the project's shared record. The sidebar lists local projects and the board reads the same store, so one
 * store keeps a single open project — named by the local project id — and a single fetch of the cloud list.
 */
import type { CollabApplication, CollabApplicationDecision, CollabClient, CollabProject } from "../api/collab-client.js";
import { pruneBoardCaches } from "./collab-board-cache.js";
import { readDemoGuideDone, startDemoGuideBeforeProject } from "./collab-demo-guide-store.js";
import { isDesktopPromptPreview } from "./desktop-prompt-preview.js";

export interface CollabProjectsSnapshot {
  /** Null until the first load finishes, so the sidebar can tell "none" from "not loaded yet". */
  projects: CollabProject[] | null;
  /** Join applications already submitted and not yet approved. Keeps the previous value when the cloud omits it. */
  applications: CollabApplication[];
  /** Reviewed applications (approved or rejected) with the review time; the desktop app shows the outcome once. */
  decisions: CollabApplicationDecision[];
  /** The local project whose board is open; the cloud project, if any, is derived from it. */
  selectedId: string | null;
  loading: boolean;
  error: string | null;
  /**
   * Whether the new-project dialog is open: this state lives in the store rather than in a page's own state.
   * The home page stays mounted after browsing addresses, so the board can host two app shells at once, and
   * separate copies would let one close the dialog while the other keeps it open, making it reappear when
   * switching back to the home page.
   */
  createOpen: boolean;
    /**
   * Whether "share with members" is on by default when the new-project dialog opens; currently only the last
   * page of the feature announcement asks for it.
   */
  createShareDefault: boolean;
  /**
   * This creation is the onboarding guide's demo entry, opened from the launch card: the dialog pre-fills the
   * name, turns sharing on in advance and the overlay parks on "create project" waiting for a click. The demo
   * really starts only when the cloud returns `demo.active`.
   */
  createDemo: boolean;
  /**
   * A local project whose Memmy sessions should be chosen right after sharing started. The board opens that picker
   * once and clears the flag, so a project that was just shared asks which of its own sessions go to the cloud.
   */
  taskPickerFor: string | null;
  /**
   * One-off notice at the top of the board (already localized), for example when sharing was checked while
   * creating a project but the cloud is unavailable. The board clears it after a few seconds.
   */
  notice: string | null;
  /**
   * Upper bound on online projects per account, sent by the cloud along with the list. Null when the old backend
   * omits it, in which case the new-project dialog does not warn about the quota ahead of time.
   */
  maxOwnedProjects: number | null;
  /**
   * The cloud marks in the project list that this person may go through the onboarding guide again. An old
   * backend has no such field, which counts as false, so the first creation from the sidebar does not
   * unexpectedly enter the demo.
   */
  demoEligible: boolean;
}

let snapshot: CollabProjectsSnapshot = {
  projects: null,
  applications: [],
  decisions: [],
  selectedId: null,
  loading: false,
  error: null,
  createOpen: false,
  createShareDefault: false,
  createDemo: false,
  taskPickerFor: null,
  notice: null,
  maxOwnedProjects: null,
  demoEligible: false
};
const listeners = new Set<() => void>();

function update(patch: Partial<CollabProjectsSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

export function subscribeCollabProjects(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCollabProjectsSnapshot(): CollabProjectsSnapshot {
  return snapshot;
}

/** The cloud project a local project is shared through, or null while it is only on this computer. */
export function sharedProjectFor(
  projects: CollabProject[] | null | undefined,
  localProjectId: string | null | undefined
): CollabProject | null {
  if (!projects || !localProjectId) return null;
  return projects.find((project) => project.localProjectId === localProjectId) ?? null;
}

/**
 * Cloud projects that have no matching local project on this machine: either they were never bound (joined
 * elsewhere, or the local record is lost), or the bound local project has been removed.
 *
 * The second case is the easy one to miss: removing a local project deletes only the local registry and local
 * tasks and never touches the cloud record, so the cloud keeps a local project that no longer exists. The sidebar
 * can only build rows from local projects, and self-healing used to recognize only "unbound", so a dangling
 * binding fell through both paths and that collaboration project never came back. Treating it as "never bound"
 * is what reconnects it to a local project.
 *
 * @param activeLocalProjectIds Ids of the local projects that still exist on this machine. Null means the local
 *        list has not been read yet, or the registry is unavailable; only "the cloud says unbound" is considered
 *        then, since comparing against an empty list that has not loaded would mark every project as missing.
 */
export function projectsWithoutLocalProject(
  projects: CollabProject[] | null | undefined,
  activeLocalProjectIds: Iterable<string> | null
): CollabProject[] {
  if (!projects) return [];
  if (activeLocalProjectIds === null) return projects.filter((project) => !project.localProjectId);
  const active = new Set(activeLocalProjectIds);
  return projects.filter((project) => !project.localProjectId || !active.has(project.localProjectId));
}

/**
 * Both write points of the shared store receive new objects with identical content (polling, a re-read after
 * switching back to the window); comparing the fields one by one decides whether subscribers need notifying.
 *
 * <p>Values are strings and numbers, but a project also carries the receivers as an array. That array is rebuilt on
 * every read, so a shallow comparison would report a change every five seconds and repaint the sidebar for nothing;
 * elements are compared field by field instead.</p>
 */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) => sameValue(item, right[index]));
  }
  if (left !== null && right !== null && typeof left === "object" && typeof right === "object") {
    return sameRecord(left as Record<string, unknown>, right as Record<string, unknown>);
  }
  return false;
}

function sameRecord(left: object, right: object): boolean {
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => sameValue(a[key], b[key]));
}

function sameRecords(left: readonly object[], right: readonly object[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => sameRecord(entry, right[index]!));
}

/** The load in flight, so a caller that arrives during one waits for it instead of reading a stale list. */
let inFlight: Promise<void> | null = null;
let generation = 0;

/**
 * Reloads the shared list. A second caller while a load runs waits for it and then loads again: dropping that
 * reload is what left the sidebar showing a project whose cloud record had already been deleted.
 */
export async function loadCollabProjects(client: CollabClient): Promise<void> {
  const started = generation;
  if (inFlight) await inFlight.catch(() => undefined);
  if (started !== generation) return;
  const run = (async () => {
    // "Loading" is only needed before the list is read for the first time; a re-read leaves the flag alone and
    // therefore does not notify subscribers for nothing.
    if (snapshot.projects === null) update({ loading: true, error: null });
    try {
      const listed = normalizeProjectList(await client.listProjects());
      if (started !== generation) return;
      // The open project is local, so a reload must not move the board: only a vanished project clears it.
      // Keep the locally recorded applications when the cloud sends no application list; projects already joined
      // no longer show as pending.
      const joined = new Set(listed.projects.map((project) => project.id));
      const applications = (listed.applications ?? snapshot.applications)
        .filter((application) => !joined.has(application.projectId));
      // Keep the previous value while the backend has no review-outcome column yet, so a single refresh does not
      // wipe an outcome still waiting to be shown.
      // Outcomes are not filtered by "already joined": the approved entry is exactly what triggers the one-time
      // notice, and after it is shown the record stays local and never pops again.
      const decisions = listed.decisions ?? snapshot.decisions;
      // The quota comes back with the list; keep the previous value when this response lacks it, so the dialog
      // does not warn and then stop warning.
      const maxOwnedProjects = listed.maxOwnedProjects ?? snapshot.maxOwnedProjects;
      // Eligibility also comes back with the list: the old cloud has no such field, which counts as "no demo",
      // so a previous true is not kept.
      const demoEligible = listed.demoEligible === true;
      // With no field changed (a re-read from switching back to the window or from polling) nothing is written,
      // so the sidebar and the board need not repaint.
      const unchanged = snapshot.projects !== null
        && snapshot.error === null
        && sameRecords(snapshot.projects, listed.projects)
        && sameRecords(snapshot.applications, applications)
        && sameRecords(snapshot.decisions, decisions)
        && snapshot.maxOwnedProjects === maxOwnedProjects
        && snapshot.demoEligible === demoEligible;
      if (unchanged) return;
      pruneBoardCaches((id) => !joined.has(id));
      update({
        projects: listed.projects,
        applications,
        decisions,
        loading: false,
        error: null,
        maxOwnedProjects,
        demoEligible
      });
    } catch (cause) {
      if (started !== generation) return;
      // Keep the existing list when the cloud is unavailable: the project lives on this machine and the cloud
      // only decides whether shared content can be read.
      update({ loading: false, error: messageOf(cause) });
    }
  })();
  inFlight = run;
  try {
    await run;
  } finally {
    if (inFlight === run) inFlight = null;
  }
}

/** Shows a one-off notice at the top of the board (pass already localized copy); the board clears it after a few
 * seconds. */
export function showCollabNotice(message: string): void {
  update({ notice: message });
}

/** Clears the one-off notice at the top of the board. */
export function dismissCollabNotice(): void {
  if (snapshot.notice !== null) update({ notice: null });
}

/** Opens one project's board, named by its local project id. */
export function selectCollabProject(localProjectId: string | null): void {
  if (snapshot.selectedId === localProjectId) return;
  update({ selectedId: localProjectId });
}

/** Records an application in the sidebar as soon as it is submitted; the next list refresh replaces it with the
 * cloud result. */
export function addPendingApplication(application: CollabApplication): void {
  const rest = snapshot.applications.filter((current) => current.projectId !== application.projectId);
  update({ applications: [application, ...rest] });
}

/** After sharing a project: its cloud record leads the list. Opening the board is the caller's decision. */
export function addCollabProject(project: CollabProject): void {
  const rest = (snapshot.projects ?? []).filter((current) => current.id !== project.id);
  update({ projects: [project, ...rest] });
}

/** Keeps the sidebar name and member count current after the board reloads a project. */
export function replaceCollabProject(project: CollabProject): void {
  if (!snapshot.projects) return;
  const current = snapshot.projects.find((entry) => entry.id === project.id);
  // Every project view now carries who receives assist requests, including the session window the board polls. The
  // response is therefore authoritative: writing it back keeps the settable members and the "request assist" buttons
  // in step within one poll instead of waiting for the whole list to be reloaded. Only an older backend that omits
  // the field falls back to the last known set; an empty array means nobody receives right now and must be kept, or a
  // button would stay on screen after the last person switched it off.
  const merged = {
    ...project,
    ...(project.assistReceivers === undefined && current?.assistReceivers !== undefined
      ? { assistReceivers: current.assistReceivers }
      : {}),
    // "Whether I receive assist requests" is likewise only accurate in the project list and the toggle endpoint:
    // responses for renaming or saving instructions do not carry it, and writing them back would draw the toggle
    // as off the next time it opens. The locally recorded copy wins, and a list reload updates it naturally.
    ...(current?.acceptAssist === undefined ? {} : { acceptAssist: current.acceptAssist })
  };
  // Polling brings back a fresh object every 5 seconds: with no field changed nothing is emitted, otherwise the
  // sidebar repaints along with it.
  if (current && sameRecord(current, merged)) return;
  update({ projects: snapshot.projects.map((entry) => (entry.id === project.id ? merged : entry)) });
}

/** Drops a project's cloud record after sharing was turned off; the local project stays. */
export function removeCollabProject(projectId: string): void {
  pruneBoardCaches((id) => id === projectId);
  if (!snapshot.projects) return;
  update({ projects: snapshot.projects.filter((project) => project.id !== projectId) });
}

/**
 * Records the "receive assist requests" value the user just changed.
 *
 * Only the project list carries this field, and the toggle endpoint answers just `{ projectId, enabled }`; without
 * writing it back here, opening project settings next time would still show the old value, with the toggle drawn
 * from that state until the cloud response flips it.
 */
export function markCollabProjectAssistReceiving(projectId: string, acceptAssist: boolean): void {
  if (!snapshot.projects) return;
  const current = snapshot.projects.find((project) => project.id === projectId);
  if (!current || current.acceptAssist === acceptAssist) return;
  update({
    projects: snapshot.projects.map((project) => (
      project.id === projectId ? { ...project, acceptAssist } : project
    ))
  });
}

/**
 * Records the local Memmy project an online project runs tasks in, so the sidebar can list its sessions right
 * after creation instead of waiting for the next full load.
 */
export function markCollabProjectBound(projectId: string, localProjectId: string): void {
  if (!snapshot.projects) return;
  update({
    projects: snapshot.projects.map((project) => (
      project.id === projectId ? { ...project, localProjectId } : project
    ))
  });
}

/**
 * Opens the new-project dialog; `share` also turns sharing on when the dialog appears.
 *
 * Both opening and closing live in the store: the dialog is app level, the same request may be seen by several
 * mounted app shells, and closing it anywhere takes effect for all of them.
 *
 * Whether the six-screen guide runs is decided at this moment, and later changes of the list do not change how
 * this creation looks: the dialog, the pre-filled name and the overlay must land in the same instant. While the
 * list (`demoEligible`) is still missing, open a normal creation and never wait for it — that late step would
 * land on top of a dialog already open, where the user has long typed into the name field and cleared the
 * pre-filled name, so the overlay would neither let them rename nor click "create project".
 *
 * @param options.demo This is the onboarding guide's demo entry (the launch card, or the first creation from the
 *        sidebar): when the list allows it, the dialog pre-fills the name and turns sharing on in advance.
 */
export function requestCreateProject(options?: { share?: boolean; demo?: boolean }): void {
  const createDemo = options?.demo === true && demoIsSettledForNewProject();
  update({
    createOpen: true,
    createShareDefault: options?.share === true,
    createDemo
  });
  // The guide and the dialog start in the same tick because both are written here, so the dialog and the overlay
  // appear in one React commit. Leaving it to the caller's effect would render one frame with the dialog alone,
  // which looks like a plain new-project dialog. This is idempotent: with the guide already active it does
  // nothing, so the caller's effect can stay as a fallback.
  if (createDemo) startDemoGuideBeforeProject({ force: isDesktopPromptPreview("collabLaunch") });
}

/**
 * Whether the six screens can run right now: the cloud list has come back and it says this person may.
 *
 * While the list has never been read (`projects === null`) nothing is guessed: better to open a normal creation
 * this time than to show the dialog first and add the overlay afterwards. The developer preview
 * (`?previewPrompt=collabLaunch`) skips the local record so the flow can be reviewed on another machine, and is
 * still allowed through.
 */
function demoIsSettledForNewProject(): boolean {
  if (isDesktopPromptPreview("collabLaunch")) return true;
  return snapshot.projects !== null && snapshot.demoEligible === true;
}

/** Closes the new-project dialog, whether it was cancelled, used, or switched to the join dialog. */
export function closeCreateProject(): void {
  if (!snapshot.createOpen && !snapshot.createShareDefault && !snapshot.createDemo) return;
  update({ createOpen: false, createShareDefault: false, createDemo: false });
}

/**
 * The guide was exited on the dialog, after which this machine no longer auto-plays the demo: this creation is
 * handled as a normal one, so clicking "create project" inside the same dialog does not still carry the demo and
 * make the cloud start another one.
 */
export function clearCreateProjectDemo(): void {
  if (!snapshot.createDemo) return;
  update({ createDemo: false });
}

/**
 * Whether the sidebar's "new project" should open the dialog in the onboarding guide's demo mode, the second of
 * the two paths.
 *
 * All five rules must hold to enter the demo; when any is false a normal creation opens:
 * 1. `collabEnabled`: collaboration is available — the same source as `shareAvailable` in the dialog, since API
 *    Key mode has no cloud account to share with;
 * 2. the guide has never been exited on this machine — once exited it no longer takes people through
 *    automatically (the machine-level marker in `collab-demo-guide-store`), which also covers exiting before the
 *    project is created, when the cloud has no chance to record it;
 * 3. the user owns zero online collaboration projects — the same `projects` as the board sidebar, counting only
 *    `role === "owner"`, so joining someone else's project does not matter;
 * 4. the cloud returns `demoEligible === true` in the project list response — an old cloud without the field
 *    counts as false and must not enter the demo;
 * 5. no other demo is running, otherwise the second one would push out the one in progress.
 *
 * @param options.demoGuideDone Whether the guide has already been exited on this machine; reads the local marker
 *        when omitted.
 */
export function shouldDemoOnNewProject(options: {
  collabEnabled: boolean;
  demoGuideActive: boolean;
  demoGuideDone?: boolean;
}): boolean {
  if (!options.collabEnabled || options.demoGuideActive) return false;
  if (options.demoGuideDone ?? readDemoGuideDone()) return false;
  if (snapshot.demoEligible !== true) return false;
  const owned = (snapshot.projects ?? []).filter((project) => project.role === "owner").length;
  return owned === 0;
}

/** Asks the board to open the project-session picker for a project whose sharing just started. */
export function requestTaskPicker(localProjectId: string): void {
  update({ taskPickerFor: localProjectId });
}

/** Clears the picker request the board just acted on. */
export function consumeTaskPickerRequest(): void {
  if (snapshot.taskPickerFor) update({ taskPickerFor: null });
}

/**
 * Clears the shared list when switching to API Key mode or hitting a signed-out state: cloud projects no longer
 * belong to the current environment, so the sidebar's "shared" marks and the board's tasks should disappear with
 * them, while local projects and tasks stay untouched.
 */
export function clearCollabProjects(): void {
  generation++;
  pruneBoardCaches(() => true);
  inFlight = null;
  update({
    projects: null,
    applications: [],
    decisions: [],
    selectedId: null,
    loading: false,
    error: null,
    createOpen: false,
    createShareDefault: false,
    createDemo: false,
    taskPickerFor: null,
    notice: null,
    maxOwnedProjects: null,
    demoEligible: false
  });
}

export function resetCollabProjectsStore(): void {
  generation++;
  pruneBoardCaches(() => true);
  inFlight = null;
  snapshot = {
    projects: null,
    applications: [],
    decisions: [],
    selectedId: null,
    loading: false,
    error: null,
    createOpen: false,
    createShareDefault: false,
    createDemo: false,
    taskPickerFor: null,
    notice: null,
    maxOwnedProjects: null,
    demoEligible: false
  };
  listeners.clear();
}

/**
 * Some test clients still return the project array directly. The real client returns `{ projects, applications? }`,
 * where a missing `applications` means the cloud has no such list yet.
 */
function normalizeProjectList(
  listed: {
    projects: CollabProject[];
    applications?: CollabApplication[];
    decisions?: CollabApplicationDecision[];
    maxOwnedProjects?: number;
    demoEligible?: boolean;
  } | CollabProject[]
): {
  projects: CollabProject[];
  applications?: CollabApplication[];
  decisions?: CollabApplicationDecision[];
  maxOwnedProjects?: number;
  demoEligible?: boolean;
} {
  if (Array.isArray(listed)) return { projects: listed };
  return listed;
}

function messageOf(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message.trim() : String(cause).trim();
  // Schema validation prints its whole issue list; leave it to the page's readable fallback.
  if (!raw || raw.startsWith("[") || raw.startsWith("{")) return "";
  return raw;
}
