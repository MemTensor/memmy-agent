import { useTranslation } from "../i18n/use-translation.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { hasRequiredSideDivePermissions, type MemmySideDiveBridge, type SideDivePermissions, type SideDiveSetupError } from "@memmy/desktop-interface";
import { rememberSideDiveRestart, sideDiveRestart } from "../app/side-dive-entry.js";
import { Button } from "../components/button.js";
import { SetupError, SideDiveDialog } from "./side-dive-models.js";

const permissionRows = ["screenRecording", "accessibility", "microphone"] as const;
export type Permission = (typeof permissionRows)[number];
type DialogError = SideDiveSetupError | "open";
type Busy = Permission | "restart" | "activate";
const controlMessages = {
  granted: "sideDive.permission.controlHelp",
  required: "sideDive.permission.controlHelp",
  unknown: "sideDive.permission.controlUnknown",
  limited: "sideDive.permission.controlLimited",
  reset: "sideDive.permission.resetHelp",
  inputBlocked: "sideDive.permission.inputBlocked",
} as const;
const statusMessages = {
  granted: "sideDive.permission.granted",
  limited: "sideDive.permission.limited",
  unknown: "sideDive.permission.unknown",
  unavailable: "sideDive.permission.noFrame",
} as const;
const microphonePage = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";

/** A live panel can lose its stream without a change to the macOS grant. */
export function useSideDivePermissions(bridge: MemmySideDiveBridge) {
  const [value, setValue] = useState<SideDivePermissions>();
  useEffect(() => bridge.onCaptureStatus?.(captureStatus => {
    setValue(previous => previous?.screenRecording === "granted" && previous.captureStatus !== captureStatus
      ? { ...previous, captureStatus } : previous);
  }), [bridge]);
  return [value, setValue] as const;
}

export async function guideDeviceControl(value: SideDivePermissions) {
  const manage = !value.helperAvailable;
  const result = await window.memmy?.guideMemmyPermission?.(manage ? "manageDeviceControl" : "sideDiveControl");
  // The setup guide can also return false when the user dismisses it.
  if (result === undefined || (manage && !result)) throw new Error("Could not open device control settings");
}

export function PermissionList({
  value,
  guide,
  busy,
}: {
  value: SideDivePermissions;
  guide: (key: Permission) => void;
  busy?: Busy;
}) {
  const { t } = useTranslation();
  const control = !value.helperAvailable ? "unknown" :
    value.fullControlRequired && value.controlStatus === "limited" ? "reset" :
      value.controlStatus ?? value.accessibility;
  const controlHelp = value.fullControlRequired && (control === "required" || control === "granted")
    ? "sideDive.permission.fullControl" : controlMessages[control];
  // A closed panel has no capture status. Only an actual failure overrides an OS grant.
  const statuses = {
    screenRecording: value.screenRecording === "granted" && value.captureStatus === "unavailable"
      ? "unavailable" : value.screenRecording,
    accessibility: control,
    microphone: value.microphone,
  } as const;
  const rows = {
    screenRecording: [t("sideDive.permission.screen"), t("sideDive.permission.screenHelp")],
    accessibility: [t("sideDive.permission.control"), t(controlHelp)],
    microphone: [t("sideDive.permission.mic"), t("sideDive.permission.micHelp")],
  };
  return (
    <div className="sd-permissions">
      {permissionRows.map((key) => {
        const status = statuses[key];
        const needsPermission = status === "required" || status === "unknown" || status === "reset" || status === "inputBlocked";
        const action = status === "reset" ? "sideDive.permission.reset" :
          key === "accessibility" && (status === "unknown" || status === "inputBlocked")
            ? "sideDive.permission.check" : "sideDive.permission.allow";
        return (
          <div className="sd-row" key={key}>
            <span className="sd-description">
              <span className="sd-permission-title">{rows[key][0]}</span>
              <small>{rows[key][1]}</small>
            </span>
            {!needsPermission ? (
              <span role="status" className={status === "granted" ? "sd-granted" : "sd-control-status"}>
                {t(statusMessages[status])}
              </span>
            ) : (
              <button
                type="button"
                className="sd-text-action"
                onClick={() => guide(key)}
                disabled={!!busy || (key === "screenRecording" && !value.helperAvailable)}
              >
                {t(busy === key ? "sideDive.permission.wait" : action)}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function PermissionDialog({
  bridge,
  cancel,
  done,
  switchModel,
  requested,
  firstOpen = false,
  memoryOpen = false,
  review = false,
}: {
  bridge: MemmySideDiveBridge;
  cancel: () => void;
  done: () => void;
  switchModel: () => void;
  firstOpen?: boolean;
  memoryOpen?: boolean;
  review?: boolean;
  requested?: Permission;
}) {
  const { t } = useTranslation();
  const initialRequest = useRef(requested);
  const [value, setValue] = useSideDivePermissions(bridge);
  const [busy, setBusy] = useState<Busy>();
  const [issue, setIssue] = useState<DialogError>();
  const [needsRestart, setNeedsRestart] = useState(false);
  const [checking, setChecking] = useState(false);
  const [session, setSession] = useState<string>();
  const version = useRef(0);
  const working = useRef(false);
  const guiding = useRef<Permission | undefined>(undefined);
  const restarting = useRef(false);
  const finished = useRef(false);
  const finish = useRef(done);
  finish.current = done;

  const check = useCallback(async (action: "refresh" | "recheck" | "activate" = "refresh") => {
    if (working.current || guiding.current || restarting.current || finished.current) return;
    working.current = true;
    const generation = ++version.current;
    setChecking(true);
    if (action === "activate") setBusy("activate");
    if (action !== "refresh") setNeedsRestart(false);
    setIssue(undefined);
    let failure: DialogError = "permissions";
    try {
      const [next, id] = await Promise.all([
        bridge.permissions(),
        window.memmy?.getComputerHistoryPermissionSessionId?.(),
      ]);
      if (generation !== version.current) return;
      setValue(next);
      setSession(id);
      const prior = sideDiveRestart();
      const requestedInThisProcess = !!id && prior?.session === id;
      if (prior && id && !requestedInThisProcess) rememberSideDiveRestart();
      if (!hasRequiredSideDivePermissions(next)) {
        setNeedsRestart(false);
        return;
      }
      // Returning from System Settings only refreshes the grants.
      if (action !== "activate") return;
      failure = "connection";
      const result = await bridge.activate();
      if (generation !== version.current) return;
      if (result.ok) {
        failure = "open";
        await bridge.open(memoryOpen ? "memory" : firstOpen ? "first-use" : undefined);
        if (generation !== version.current) return;
        finished.current = true;
        rememberSideDiveRestart();
        finish.current();
        return;
      }
      setNeedsRestart(requestedInThisProcess && result.error === "permissions");
      setIssue(result.error);
    } catch {
      if (failure === "open") {
        const latest = await bridge.permissions().catch(() => undefined);
        if (generation !== version.current) return;
        if (latest) {
          setValue(latest);
          if (latest.captureStatus === "unavailable") setNeedsRestart(true);
          if (!hasRequiredSideDivePermissions(latest)) return;
        }
      }
      if (generation === version.current) setIssue(failure);
    } finally {
      if (generation === version.current) {
        working.current = false;
        if (action === "activate") setBusy(undefined);
        setChecking(false);
      }
    }
  }, [bridge, firstOpen, memoryOpen]);

  useEffect(() => {
    void check();
    const refresh = async () => {
      if (document.visibilityState !== "visible") return;
      if (guiding.current !== "accessibility") return check();
      // Focus can return before the guide finishes verifying the new scope.
      const generation = version.current;
      const next = await bridge.permissions().catch(() => undefined);
      if (next && generation === version.current && guiding.current === "accessibility") setValue(next);
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      version.current++;
      working.current = false;
      guiding.current = undefined;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [bridge, check]);

  const guide = useCallback(
    async (key: Permission) => {
      if (working.current || guiding.current || restarting.current || finished.current) return;
      guiding.current = key;
      const generation = version.current;
      setBusy(key);
      setIssue(undefined);
      try {
        if (key === "microphone") {
          const status = await window.memmy?.requestMicrophoneAccess();
          if (generation !== version.current) return;
          if (status !== "granted") await window.memmy?.openExternal(microphonePage);
        } else if (key === "accessibility" && value) {
          if (session && value.accessibility !== "granted" && value.helperAvailable) rememberSideDiveRestart(session);
          await guideDeviceControl(value);
        } else if (key === "screenRecording") {
          // Remember the originating process before Settings can quit and reopen us.
          if (session) rememberSideDiveRestart(session);
          await window.memmy?.guideMemmyPermission?.(value?.fullControlRequired ? "sideDiveScreen" : key);
        }
      } catch {
        if (generation === version.current) setIssue("permissions");
        return;
      } finally {
        if (generation === version.current) {
          guiding.current = undefined;
          setBusy(undefined);
        }
      }
      if (generation === version.current) await check();
    },
    [session, check, value],
  );

  useEffect(() => {
    const key = initialRequest.current;
    if (!key || !value || checking || busy) return;
    initialRequest.current = undefined;
    if (value[key] !== "granted" && (key === "microphone" || value.helperAvailable)) void guide(key);
  }, [busy, checking, guide, value]);
  async function restart() {
    if (working.current || guiding.current || restarting.current || finished.current) return;
    // macOS may focus the old window once more after IPC has shut down.
    restarting.current = true;
    setBusy("restart");
    try {
      const id = session || (await window.memmy?.getComputerHistoryPermissionSessionId?.());
      if (!id || !window.memmy?.restartForComputerHistoryPermissions) throw Error();
      rememberSideDiveRestart(id);
      await window.memmy.restartForComputerHistoryPermissions();
    } catch {
      restarting.current = false;
      setBusy(undefined);
      setIssue("permissions");
    }
  }
  const ready = hasRequiredSideDivePermissions(value);
  const captureUnavailable = value?.captureStatus === "unavailable";
  const canActivate = ready && (!needsRestart || captureUnavailable) && issue !== "permissions";
  const canRestart = (needsRestart || captureUnavailable || value?.controlStatus === "inputBlocked") && value?.helperAvailable && !checking && !busy;
  return (
    <SideDiveDialog
      title={value ? t("sideDive.permission.title") : t("sideDive.permission.checking")}
      close={busy ? undefined : cancel}
      footer={
        <>
          <Button onClick={review ? cancel : switchModel} disabled={!!busy}>
            {review ? t("sideDive.back") : t("sideDive.switchModel")}
          </Button>
          <span className="sd-spacer" />
          {canActivate ? (
            <Button variant="primary" onClick={() => void check("activate")} disabled={checking || !!busy}>
              {busy === "activate" && <LoaderCircle size={14} className="sd-spin" />}
              {t("sideDive.settings.open")}
            </Button>
          ) : (
            <Button onClick={() => void check("recheck")} disabled={checking || !!busy}>
              {t("sideDive.recheck")}
            </Button>
          )}
          {canRestart && (
            <Button variant="primary" onClick={() => void restart()}>
              {t("sideDive.restart")}
            </Button>
          )}
        </>
      }
    >
      {value ? (
        <div className="rounded-card-lg border-content-panel px-4">
          <PermissionList value={value} guide={(key) => void guide(key)} busy={busy} />
        </div>
      ) : (
        !issue && (
          <div className="sd-center" role="status">
            <LoaderCircle className="sd-spin" size={20} />
          </div>
        )
      )}
      {value && !value.helperAvailable && (
        <p className="sd-error" role="alert">
          {t("sideDive.permission.unavailable")}
        </p>
      )}
      {captureUnavailable ? (
        <p className="sd-error" role="alert">{t("sideDive.permission.noFrameHelp")}</p>
      ) : needsRestart ? (
        <p className="sd-muted">{t("sideDive.permission.restartHelp")}</p>
      ) : !ready ? (
        <p className="sd-muted">{t("sideDive.permission.help")}</p>
      ) : null}
      {issue === "open" && captureUnavailable ? null : issue === "open" ? (
        <p className="sd-error" role="alert">{t("sideDive.settings.openError")}</p>
      ) : <SetupError code={issue} />}
    </SideDiveDialog>
  );
}
