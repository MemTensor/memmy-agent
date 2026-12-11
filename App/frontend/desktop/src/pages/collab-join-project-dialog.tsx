import { Folder, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createHttpCollabClient, type CollabClient, type CollabInvitePreview, type CollabProject } from "../api/collab-client.js";
import { useOptionalApiClients } from "../app/providers.js";
import { Button } from "../components/button.js";
import { CollabResultToast, type CollabResult } from "../components/collab-result-toast.js";
import { Modal } from "../components/modal.js";
import { useTranslation } from "../i18n/use-translation.js";
import { isComposingKeyboardEvent } from "../utils/keyboard.js";
import { memberColor } from "./collab-member-color.js";
import styles from "./collab-page.module.css";

/** Avatars on the project card; the prototype shows three. */
const CARD_AVATARS = 3;

/** One dialog for the whole app, opened from the sidebar's project menu. */
export function CollabJoinProjectDialog(props: {
  open: boolean;
  onClose: () => void;
  /** The person is in the project; the caller makes its local project and opens the board. */
  onJoined: (project: CollabProject) => void;
  /** The application has been submitted. The caller puts it in the sidebar and shows the project name with "pending". */
  onApplied?: (application: { projectId: string; projectName: string }) => void;
  /**
   * The nickname was changed while joining: the caller updates the account state as well, so the name on screen
   * changes immediately.
   */
  onNicknameChanged?: (nickname: string) => void;
  /** Invite code carried by a deep link: prefilled and previewed as soon as the dialog opens. */
  initialReference?: string;
}) {
  // Rendered by AppFrame, which also runs in tests and error states without providers.
  const { clients } = useOptionalApiClients();
  const collab = useMemo(() => (clients ? createHttpCollabClient(clients.runtimeConfig) : null), [clients]);
  if (!collab) return null;
  return (
    <JoinProjectModal
      {...props}
      collab={collab}
      // The name this computer shows comes from the local account profile, so a nickname typed while joining has to
      // be written back into the account and not only into the membership row in the cloud.
      persistNickname={(nickname) => clients!.account.updateProfile({ nickname })}
    />
  );
}

/**
 * Paste an invite link, then decide: the project, who invited, what joining shares, and where tasks will run. The
 * project's join mode decides whether the button joins at once or sends a request (PRD 3.4).
 */
export function JoinProjectModal(props: {
  open: boolean;
  collab: CollabClient;
  onClose: () => void;
  onJoined: (project: CollabProject) => void;
  onApplied?: (application: { projectId: string; projectName: string }) => void;
  /**
   * The nickname was changed while joining: the caller updates the account state as well, so the name changes
   * immediately.
   */
  onNicknameChanged?: (nickname: string) => void;
  /**
   * Opened with an invite code: this is how the invite link in the browser launches the desktop app through
   * memmy://invite/<code>. It prefills and previews directly, since someone who clicked the link wants to join and
   * should not paste it again.
   */
  initialReference?: string;
  /**
   * Saves the nickname into the signed-in account: the cloud join call renames the member, while everything shown on
   * this computer reads the local account profile. Without this step the two disagree until the next sign-in.
   */
  persistNickname?: (nickname: string) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [reference, setReference] = useState("");
  const [preview, setPreview] = useState<CollabInvitePreview | null>(null);
  const [directory, setDirectory] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Nickname changed while joining: empty means keep the account name, so no default value is prefilled. */
  const [nickname, setNickname] = useState("");
  /**
   * Reasons the join can be refused (duplicate name, member limit) are written under the field: both are things this
   * submission can fix.
   */
  const [joinError, setJoinError] = useState<string | null>(null);
  /**
   * Join result (joined / request submitted): a result card centered at the top, which stays on screen after the
   * dialog closes.
   */
  const [result, setResult] = useState<CollabResult | null>(null);
  const dismissResult = useCallback(() => setResult(null), []);
  const inputRef = useRef<HTMLInputElement | null>(null);

  /** Preview an invite: manual paste and the deep link both go through the same path. */
  const loadInvite = useCallback(async (value: string) => {
    const text = value.trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      setPreview(await props.collab.previewInvite(text));
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }, [props.collab]);

  const initialReference = props.initialReference?.trim() ?? "";
  useEffect(() => {
    if (!props.open) return;
    setReference(initialReference);
    setPreview(null);
    setDirectory(null);
    setError(null);
    setNickname("");
    setJoinError(null);
    if (initialReference) void loadInvite(initialReference);
  }, [props.open, initialReference, loadInvite]);

  async function readInvite() {
    if (!reference.trim() || busy) return;
    await loadInvite(reference);
  }

  /**
   * Writes the nickname into the account. A failure does not undo the join, which the cloud has already accepted:
   * it is reported on the result card instead, and the name can be changed in Settings.
   */
  async function saveNickname(value: string): Promise<boolean> {
    // A caller without an account client (previews and tests) has nothing to write to.
    if (!props.persistNickname) return true;
    try {
      await props.persistNickname(value);
      return true;
    } catch {
      return false;
    }
  }

  async function chooseDirectory() {
    const picked = await window.memmy?.selectProjectDirectory?.().catch(() => null);
    if (picked && !picked.canceled) setDirectory(picked.path);
  }

  async function join() {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    setJoinError(null);
    try {
      const wanted = nickname.trim();
      const result = await props.collab.joinProject(reference.trim(), directory ?? undefined, wanted || undefined);
      // The cloud already holds the new name; this computer has to hold it too, or the sidebar, the board and the
      // avatars keep the old one.
      const saved = wanted ? await saveNickname(wanted) : true;
      if (wanted && saved) props.onNicknameChanged?.(wanted);
      const nameNote = saved ? t("collab.join.joinedBody") : t("collab.join.nicknameNotSaved");
      if (result.status === "pending") {
        props.onApplied?.({ projectId: result.projectId, projectName: preview.projectName });
        props.onClose();
        setResult(saved
          ? { tone: "success", title: t("collab.join.applied") }
          : { tone: "warning", title: t("collab.join.applied"), body: nameNote });
        return;
      }
      if (result.project) {
        props.onClose();
        setResult(saved
          ? { tone: "success", title: t("collab.join.joined", { name: result.project.name }), body: t("collab.join.joinedBody") }
          : { tone: "warning", title: t("collab.join.joined", { name: result.project.name }), body: nameNote });
        props.onJoined(result.project);
      }
    } catch (cause) {
      // Errors this step can fix (a full member list, for example) go under the field; other errors stay at the
      // bottom of the dialog.
      const message = messageOf(cause);
      if (nickname.trim()) setJoinError(message);
      else setError(message);
    } finally {
      setBusy(false);
    }
  }

  const pending = preview?.status === "pending";
  // Existing members also see "join": someone arriving from an invite link is there to join, and clicking goes
  // straight to the project.
  const primaryLabel = !preview
    ? t("collab.join.next")
    : pending
      ? t("collab.join.pending")
      : preview.status === "member" || preview.joinMode === "direct"
        ? t("collab.join.join")
        : t("collab.join.apply");

  return (
    <>
      <Modal
        open={props.open}
        title={preview ? t("collab.join.title", { name: preview.inviterName }) : t("collab.join.pasteTitle")}
        onClose={props.onClose}
        closeLabel={t("common.close")}
        closeContent={<X size={16} aria-hidden="true" />}
        initialFocusRef={inputRef}
        className={`${styles.createModal} ${styles.simpleCreateModal} ${styles.joinModal}`}
        backdropClassName={styles.backdrop}
        bodyClassName={styles.joinBody}
        footerClassName={styles.simpleCreateFooter}
        footer={(
          <>
            <span />
            <span className={styles.footerButtons}>
              <Button variant="ghost" className={styles.simpleCreateFooterButton} onClick={props.onClose}>
                {preview ? t("collab.join.later") : t("collab.cancel")}
              </Button>
              <Button
                variant="primary"
                className={styles.simpleCreateFooterButton}
                disabled={busy || pending || (!preview && !reference.trim())}
                onClick={() => void (preview ? join() : readInvite())}
              >
                {primaryLabel}
              </Button>
            </span>
          </>
        )}
      >
        {preview ? (
          <>
            <div className={styles.joinCard}>
              <span className={styles.joinCardName}>{preview.projectName}</span>
              <span className={styles.avatarStack} aria-label={preview.memberNames.join("、")}>
                {preview.memberNames.slice(0, CARD_AVATARS).map((name, index) => (
                  <span key={`${name}-${index}`} className={styles.avatar} style={{ background: memberColor(name) }} aria-hidden="true">
                    {Array.from(name.trim())[0] ?? "?"}
                  </span>
                ))}
              </span>
            </div>
            <p className={styles.joinNote}>{t("collab.join.noteSessions")}</p>
            {preview.status === "member" ? null : (
              <div className={styles.field}>
                {/* 与本机目录同一种写法：可选写在标签里，不做成单独的徽标 */}
                <span>{t("collab.join.nicknameLabel")}</span>
                <input
                  className={`${styles.joinNicknameInput} ${joinError ? styles.joinNicknameInvalid : ""}`}
                  value={nickname}
                  maxLength={32}
                  placeholder={t("collab.join.nicknamePlaceholder")}
                  aria-label={t("collab.join.nicknameLabel")}
                  aria-invalid={joinError ? true : undefined}
                  disabled={pending}
                  onChange={(event) => {
                    setNickname(event.target.value);
                    // Any edit clears the previous error: whether the name duplicates another depends on the new input.
                    if (joinError) setJoinError(null);
                  }}
                />
                {joinError ? <p className={styles.joinNicknameError} role="alert">{joinError}</p> : null}
                <small className={styles.fieldHint}>{t("collab.join.nicknameHint")}</small>
              </div>
            )}
            {preview.status === "member" ? null : (
              <div className={styles.field}>
                <span>{t("collab.create.dirOptional")}</span>
                <div className={styles.dirField}>
                  <Folder size={15} aria-hidden="true" className={styles.dirIcon} />
                  <span className={`${styles.dirPath} ${directory ? "" : styles.dirPlaceholder}`}>
                    {directory ?? t("collab.create.dirUnset")}
                  </span>
                  <Button size="sm" variant="ghost" className={styles.dirPickButton} disabled={pending} onClick={() => void chooseDirectory()}>
                    {directory ? t("collab.create.dirChange") : t("collab.create.dirPick")}
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : (
          // Step one offers a single input: the title already says this is about joining a project, so an "invite
          // link" label would repeat it.
          // The accessible name comes from aria-label, not from a visible label.
          <label className={styles.field}>
            <input
              ref={inputRef}
              value={reference}
              aria-label={t("collab.join.linkLabel")}
              placeholder={t("collab.join.pastePlaceholder")}
              onChange={(event) => setReference(event.target.value)}
              onKeyDown={(event) => {
                // Do not treat Enter on an IME candidate as reading the invite; pasting a link does not go through
                // the IME.
                if (event.key !== "Enter" || isComposingKeyboardEvent(event)) return;
                void readInvite();
              }}
            />
          </label>
        )}
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
      </Modal>
      {result ? <CollabResultToast result={result} onDismiss={dismissResult} /> : null}
    </>
  );
}

function messageOf(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message.trim() : String(cause).trim();
  return raw.startsWith("[") || raw.startsWith("{") ? "" : raw;
}
