import { Folder, FolderPlus, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createHttpCollabClient, type CollabClient, type CollabProject } from "../api/collab-client.js";
import { ApiRequestError } from "../api/http.js";
import {
  getCollabProjectsSnapshot,
  subscribeCollabProjects
} from "../app/collab-projects-store.js";
import {
  getDemoGuideState,
  readDemoGuideDone,
  subscribeDemoGuide
} from "../app/collab-demo-guide-store.js";
import { prepareProjectDirectory } from "../api/projects-client.js";
import { useOptionalAgentRuntimeBridge } from "../app/agent-runtime-bridge.js";
import { useOptionalApiClients } from "../app/providers.js";
import { Button } from "../components/button.js";
import { Modal } from "../components/modal.js";
import { useTranslation } from "../i18n/use-translation.js";
import { isComposingKeyboardEvent } from "../utils/keyboard.js";
import { InfoHint } from "./collab-info-hint.js";
import styles from "./collab-page.module.css";

const MAX_PROJECT_NAME_CHARS = 20;

/**
 * The project name the guide prefills. The text comes from i18n, but an empty value must be impossible:
 * the name field is locked during the guide, and while it is empty "create project" stays gray forever and the field
 * cannot even be clicked.
 */
const DEMO_PROJECT_NAME_FALLBACK = "项目协作体验";

/** One dialog for the whole app, so creating a project never needs to change the page behind it. */
export function CollabCreateProjectDialog(props: {
  open: boolean;
  /**
   * Collaboration projects exist only in account mode. API Key mode passes false, so the dialog shows no
   * "share with members", and therefore no "join project" either — both need a cloud account.
   */
  shareAvailable?: boolean;
  /**
   * Whether "share with members" is already on when opened: the last page of the new-feature intro asks for sharing
   * by default.
   */
  defaultShare?: boolean;
  /**
   * The guide's demo entry point: the name is prefilled and sharing is on, so the user only clicks "create project".
   * The dialog adds no controls and no extra copy; the guide draws its scrim on top, so the dialog gives up its
   * backdrop.
   */
  demo?: boolean;
  onClose: () => void;
  /**
   * The project exists on this computer. `shareRequested` says whether the person tried to share it: a project that
   * was never meant to be shared lands in a new session, one that sharing was attempted for lands on its board.
   */
  onCreated: (localProjectId: string, outcome: { shareRequested: boolean }) => void;
  /** The project's cloud record was created and is about to be bound. */
  onShared: (project: CollabProject) => void;
  onBound: (projectId: string, localProjectId: string) => void;
  onBindFailed: (reason: string) => void;
  /** The local project exists but sharing did not start; it opens without sharing. */
  onShareFailed: (reason: string) => void;
  /**
   * Sharing could not start because she has reached the number of collaboration projects she may create (the limit
   * value is passed in).
   * Kept apart from "service unavailable": the project is still created locally, and the message is about quota, not
   * about retrying later.
   */
  onShareLimitReached?: (limit: number) => void;
  /** Switches the same dialog to joining a shared project; both entries live in one place now. */
  onJoinProject?: () => void;
}) {
  // Rendered by AppFrame, which also runs in tests and error states without providers.
  const { clients } = useOptionalApiClients();
  const collab = useMemo(
    () => (clients ? createHttpCollabClient(clients.runtimeConfig) : null),
    [clients]
  );
  if (!collab) return null;
  return <CreateProjectModal {...props} collab={collab} />;
}

export function CreateProjectModal(props: {
  open: boolean;
  shareAvailable?: boolean;
  defaultShare?: boolean;
  demo?: boolean;
  collab: CollabClient;
  onClose: () => void;
  onCreated: (localProjectId: string, outcome: { shareRequested: boolean }) => void;
  onShared: (project: CollabProject) => void;
  onBound: (projectId: string, localProjectId: string) => void;
  onBindFailed: (reason: string) => void;
  onShareFailed: (reason: string) => void;
  onShareLimitReached?: (limit: number) => void;
  onJoinProject?: () => void;
}) {
  const { t } = useTranslation();
  const bridge = useOptionalAgentRuntimeBridge();
  const { clients } = useOptionalApiClients();
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState<string | null>(null);
  /** Off unless the opener asked for it: a project otherwise stays on this computer. */
  const [share, setShare] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** API Key mode has no cloud account to share with: the whole sharing entry, joining a project included, is hidden. */
  const shareAvailable = props.shareAvailable !== false;
  const trimmed = name.trim();
  const nameLength = Array.from(trimmed).length;
  const valid = nameLength > 0 && nameLength <= MAX_PROJECT_NAME_CHARS;
  /**
   * How many collaboration projects she owns and how many she may have: at the limit, say up front that this one is
   * local only.
   * The limit comes with the list from the cloud, so the number is not hard-coded in the frontend.
   */
  const projectsStore = useSyncExternalStore(subscribeCollabProjects, getCollabProjectsSnapshot, getCollabProjectsSnapshot);
  const ownedCount = (projectsStore.projects ?? []).filter((project) => project.role === "owner").length;
  const ownedLimit = projectsStore.maxOwnedProjects;
  /** Running out of quota only matters when sharing is intended: without sharing this row does not concern her. */
  const overQuota = share && ownedLimit !== null && ownedCount >= ownedLimit;
  /**
   * The guide demo appears only at this one moment: her first shared project, meaning she owns no online project yet.
   * Having joined someone else's project does not count: joining others is not demoed, and the first one she creates
   * still is.
   * Carrying this flag does not guarantee a demo: the cloud re-checks the switch, the list and whether it already
   * happened, and only `demo.active` starts it.
   * People arriving from the intro card's "new project" skip this line: that path already asks for the demo, and the
   * cloud decides by list and prior experience.
   * Once the guide was left on this machine no demo is requested: leaving before creating a project leaves the cloud
   * with nothing to record, so this local flag is the only signal.
   */
  const demoRequested = !readDemoGuideDone();

  /**
   * The default check state at the moment of opening: carried in a ref so the effect reads it once, and a change
   * while the dialog is open does not reset the user's choice.
   *
   * Whether the six-screen guide is attached is decided when opening, in the store (`requestCreateProject` checks the
   * cloud list); this only follows it.
   * The dialog no longer recomputes it from `demoEligible`: the list arrives asynchronously, and a recompute adds
   * another timing gap — the dialog appears first, and the name and scrim land a moment later, after the person has
   * already cleared the prefilled name.
   */
  const demo = props.demo === true && shareAvailable && demoRequested;
  const defaultShareOnOpen = demo || props.defaultShare === true;
  const shareOnOpenRef = useRef(defaultShareOnOpen && shareAvailable);
  shareOnOpenRef.current = defaultShareOnOpen && shareAvailable;

  useEffect(() => {
    if (props.open) {
      // The demo entry prefills the name and locks it for the guide; an ordinary create stays empty and waits for
      // input.
      const demoName = t("collab.demo.projectName").trim() || DEMO_PROJECT_NAME_FALLBACK;
      setName(demo ? demoName : "");
      setDirectory(null);
      setShare(shareOnOpenRef.current);
      setError(null);
    }
  }, [props.open]);

  /**
   * While the guide runs on this dialog, the name, folder and sharing switch take no clicks at all.
   *
   * "At all" includes the last screen: the guide prefills the name, and the person neither needs nor should change
   * it. An
   * empty name therefore cannot happen — if it were empty, `valid` would be false, "create project" would stay gray
   * and the name would not accept clicks, closing both paths. It is released only when the guide ends (exit, skip, or
   * the cloud deciding), and the dialog returns to an ordinary create.
   */
  const guideState = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  /**
   * Whether the guide actually ran on this dialog: reset when the dialog opens and set once active was observed.
   *
   * This separates "the guide has not started" (first frame, which must be blocked) from "the guide has ended"
   * (exit, skip, cloud decision, which must be released). The guide store calls both the initial and the ended state
   * `ended`, so status alone cannot tell them apart.
   */
  const [guideStarted, setGuideStarted] = useState(false);
  useEffect(() => {
    if (!props.open) return;
    setGuideStarted(false);
  }, [props.open]);
  useEffect(() => {
    if (guideState.status === "active") setGuideStarted(true);
  }, [guideState.status]);
  const guideOnDialog = demo && (guideState.status === "active" || !guideStarted);
  const holdStyle = guideOnDialog ? { pointerEvents: "none" as const } : undefined;
  /**
   * "Create project" is released only on the last screen: that screen has no "next" step, and the person clicks the
   * real button to create.
   *
   * Every other screen, including the instant when the guide just started and the scrim is not drawn yet, keeps it
   * gray: the name is prefilled and the button looks enabled, and a click there would create a project with none of
   * the six screens walked, while the cloud already started a demo from `demo:true`.
   */
  const holdSubmit = guideOnDialog
    && !(guideState.status === "active" && guideState.phase === "create-project");
  const firstSharedProject = share && shareAvailable && ownedCount === 0;

  async function chooseDirectory() {
    // Any existing folder is fine here: the project's tasks run in it, it does not have to be empty.
    const picked = await window.memmy?.selectProjectDirectory?.().catch(() => null);
    if (picked && !picked.canceled) setDirectory(picked.path);
  }

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    const chosenDirectory = directory;
    // The project always needs a working directory; without a picked folder a managed one is created for it.
    let workingDirectory = chosenDirectory;
    let localProjectId: string | null = null;
    try {
      if (!workingDirectory) {
        if (!clients) throw new Error(t("collab.create.localFailed"));
        workingDirectory = await prepareProjectDirectory(clients.runtimeConfig, trimmed);
      }
      const outcome = await bridge?.taskStateCoordinator.mutateProject({
        kind: "create",
        input: {
          // Always its own record: sharing a folder with an existing project must not merge the two.
          mode: chosenDirectory ? "existing" : "blank",
          path: workingDirectory,
          name: trimmed,
          allowShared: true
        }
      });
      localProjectId = outcome?.status === "committed" ? outcome.project?.id ?? null : null;
      if (!localProjectId) throw new Error(t("collab.create.localFailed"));
    } catch (cause) {
      setError(messageOf(cause) || t("collab.create.localFailed"));
      setBusy(false);
      return;
    }

    if (!share) {
      setBusy(false);
      // Local only: enter the new session of this project directly, leaving the board to the shared path.
      props.onCreated(localProjectId, { shareRequested: false });
      return;
    }

    const createdLocalProjectId = localProjectId;
    try {
      // The cloud record points at the folder the project already runs in, so both keep the same directory.
      const created = await props.collab.createProject(trimmed, workingDirectory, {
        // The intro card entry already asks for a demo: no longer require "no online project owned", and let the
        // cloud decide by list.
        // Once the guide was left on this machine no demo is requested: the cloud will not start one, and the project
        // is created as an ordinary collaboration project.
        demo: demoRequested && (firstSharedProject || demo),
        // The new local project is passed along with the request: the cloud records it, and a retry returns the same
        // project instead of a second one with the same name.
        localProjectId: createdLocalProjectId
      });
      props.onShared(created.project);
      try {
        await props.collab.bindLocalProject(created.project.id, createdLocalProjectId);
      } catch (cause) {
        // The binding was already written when the project was created, so a failure here blocks nothing; reporting
        // it to the parent only records the reason.
        props.onBindFailed(messageOf(cause));
      }
      // The binding is done on the server, so the UI trusts this project without waiting for the next startup's
      // binding retry to discover it.
      props.onBound(created.project.id, createdLocalProjectId);
    } catch (cause) {
      // The project exists locally; only sharing did not start, and the board can retry it.
      // The count limit is not a service failure: the project still stays local, but the message must say the quota
      // ran out rather than "try again later".
      if (isQuotaExceeded(cause) && ownedLimit !== null) {
        props.onShareLimitReached?.(ownedLimit);
      } else {
        props.onShareFailed(messageOf(cause));
      }
    } finally {
      setBusy(false);
    }
    // Sharing succeeded, sharing failed and the limit reached all return to the board: the top notice lives on the
    // board.
    props.onCreated(createdLocalProjectId, { shareRequested: true });
  }

  return (
    <Modal
      open={props.open}
      title={t("collab.create.title")}
      onClose={props.onClose}
      closeLabel={t("common.close")}
      closeContent={<X size={16} aria-hidden="true" />}
      // During the demo the cursor is not put into the name field: the target is "create project", and the scrim
      // lights only that.
      initialFocusRef={demo ? undefined : inputRef}
      className={`${styles.createModal} ${styles.simpleCreateModal}`}
      backdropClassName={demo ? `${styles.backdrop} ${styles.backdropYield}` : styles.backdrop}
      bodyClassName={styles.simpleCreateBody}
      footerClassName={styles.simpleCreateFooter}
      // The first guide step lights the whole dialog: the anchor sits on the Modal root element, independent of the
      // dialog's own size and padding.
      demoGuideAnchor={demo ? "create-dialog" : undefined}
      footer={(
        <>
          {shareAvailable && props.onJoinProject ? (
            <Button
              variant="secondary"
              className={styles.simpleCreateFooterButton}
              data-demo-guide={demo ? "create-join" : undefined}
              onClick={props.onJoinProject}
            >
              {t("collab.create.joinEntry")}
            </Button>
          ) : <span />}
          <span className={styles.footerButtons}>
            <Button variant="ghost" className={styles.simpleCreateFooterButton} onClick={props.onClose}>
              {t("collab.cancel")}
            </Button>
            <Button
              variant="primary"
              className={styles.simpleCreateFooterButton}
              disabled={!valid || busy || holdSubmit}
              data-demo-guide={demo ? "create-project-submit" : undefined}
              onClick={() => void submit()}
            >
              {t("collab.create.submit")}
            </Button>
          </span>
        </>
      )}
    >
      {/* 名称占满一行：图标与竖线在框内左侧，其余都交给输入本身，不放常驻说明 */}
      <div className={styles.simpleNameField} style={holdStyle} data-demo-guide={demo ? "create-name" : undefined}>
        <span className={styles.simpleNameIcon} aria-hidden="true"><Folder size={16} /></span>
        <span className={styles.simpleNameDivider} aria-hidden="true" />
        <input
          ref={inputRef}
          className={styles.simpleNameInput}
          value={name}
          maxLength={40}
          aria-label={t("collab.create.name")}
          placeholder={t("collab.create.name")}
          /**
           * During the guide the name field also rejects the keyboard: `pointerEvents` only blocks mouse and touch,
           * while Tab
           * still focuses the input and backspace or a space would rewrite the prefilled name. Only `readOnly` plus
           * `tabIndex={-1}` really keeps it out, and unlike `disabled` it does not gray the text, which must stay
           * readable.
           */
          readOnly={guideOnDialog}
          tabIndex={guideOnDialog ? -1 : undefined}
          onChange={(event) => {
            // Second line of defence: readOnly already blocks it, but paths such as committing a composed word bypass
            // key events, so it is blocked here as well.
            if (guideOnDialog) return;
            setName(event.target.value);
          }}
          onKeyDown={(event) => {
            // Enter on an IME candidate commits a word and is not a submit intent; otherwise leftover pinyin would
            // become the project name.
            if (event.key !== "Enter" || isComposingKeyboardEvent(event)) return;
            void submit();
          }}
        />
      </div>
      {/* 超出上限才出现一行提示；平时不显示字数规则 */}
      {nameLength > MAX_PROJECT_NAME_CHARS ? (
        <p className={styles.simpleNameHint} role="alert">
          {t("collab.create.nameTooLong", { max: MAX_PROJECT_NAME_CHARS })}
        </p>
      ) : null}

      <div className={styles.simpleSectionLabel}>
        <span>{t("collab.create.folder")}</span>
        <InfoHint label={t("collab.create.folderHelpLabel")} text={t("collab.create.dirHint")} />
      </div>
      {/* 只支持一个目录：选了就把那一行显示出来，没选时给一个大框放「添加」 */}
      <div className={styles.simpleFolderBox} style={holdStyle} data-demo-guide={demo ? "create-folder" : undefined}>
        {directory ? (
          <div className={styles.simpleFolderRow}>
            <Folder size={15} aria-hidden="true" className={styles.simpleFolderIcon} />
            <button
              type="button"
              className={styles.simpleFolderName}
              title={directory}
              aria-label={t("collab.create.folderChange")}
              onClick={() => void chooseDirectory()}
            >
              {folderNameOf(directory)}
            </button>
            <button
              type="button"
              className={styles.simpleFolderRemove}
              aria-label={t("collab.create.folderRemove")}
              onClick={() => setDirectory(null)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div className={styles.simpleFolderEmpty}>
            <span>{t("collab.create.folderEmpty")}</span>
            <Button size="sm" variant="secondary" className={styles.simpleFolderAdd} onClick={() => void chooseDirectory()}>
              <FolderPlus size={14} aria-hidden="true" />
              {t("collab.create.folderAdd")}
            </Button>
          </div>
        )}
      </div>

      {shareAvailable ? (
        <>
          {/* 共享和名称、文件夹一样是一个字段框：不用分隔线另起一段，点整框任意位置都能切换（问号除外） */}
          <div
            className={`${styles.simpleShareField}${share ? ` ${styles.simpleShareFieldOn}` : ""}`}
            style={holdStyle}
            data-demo-guide={demo ? "create-collab" : undefined}
            onClick={() => setShare((current) => !current)}
          >
            <Users size={16} aria-hidden="true" className={styles.simpleShareIcon} />
            <span className={styles.simpleShareLabel}>{t("collab.create.shareToggle")}</span>
            <span className={styles.simpleShareHint} onClick={(event) => event.stopPropagation()}>
              <InfoHint
                placement="above"
                label={t("collab.create.shareHelpLabel")}
                text={t("collab.create.shareHint")}
              />
            </span>
            {/* 开关自己不处理点击：点击会冒泡到整框只切换一次，键盘的空格 / 回车同样产生点击 */}
            <button
              type="button"
              role="switch"
              aria-checked={share}
              aria-label={t("collab.create.shareToggle")}
              className={`${styles.settingsSwitch}${share ? ` ${styles.settingsSwitchOn}` : ""}`}
            />
          </div>
          {/* 已达上限时先说清：仍然可以建，只是这次只建在本机 */}
          {overQuota ? (
            <p className={styles.simpleQuotaHint}>{t("collab.create.shareQuotaHint", { limit: ownedLimit })}</p>
          ) : null}
        </>
      ) : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </Modal>
  );
}

/** Show only the last directory name; the full path goes into the hover tooltip. */
function folderNameOf(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function messageOf(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message.trim() : String(cause).trim();
  return raw.startsWith("[") || raw.startsWith("{") ? "" : raw;
}

/**
 * The local backend maps the cloud's count-limit error to its own code, and the desktop uses that to tell "quota ran
 * out" from "service unavailable".
 */
function isQuotaExceeded(cause: unknown): boolean {
  return cause instanceof ApiRequestError && cause.code === "collab_quota_exceeded";
}
