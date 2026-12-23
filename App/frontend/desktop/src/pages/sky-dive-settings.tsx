import { useTranslation } from "../i18n/use-translation.js";
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { Box, Check, NotebookPen, Shield, SlidersHorizontal, X, type LucideIcon } from "lucide-react";
import {
  hasRequiredSkyDivePermissions,
  type MemmySkyDiveBridge,
  type SkyDivePreferences,
  type SkyDiveSettings,
  type SkyDiveSetup,
} from "@memmy/desktop-interface";
import { Button } from "../components/button.js";
import { Select } from "../components/Select.js";
import { PermissionList, guideDeviceControl, useSkyDivePermissions, type Permission } from "./sky-dive-permissions.js";
import { SideDiveMark } from "./side-dive-mark.js";

function Option({
  label,
  value,
  values,
  change,
  disabled,
}: {
  label: string;
  value: string;
  values: [string, string][];
  change: (key: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="sd-row">
      <span className="sd-description">{label}</span>
      <Select
        ariaLabel={label}
        disabled={disabled}
        value={value}
        onValueChange={change}
        options={values.map(([value, label]) => ({ value, label }))}
        className="select-control--compact select-control--subtle"
      />
    </div>
  );
}

function Group({ icon: Icon, title, action, children }: {
  icon: LucideIcon;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="sd-group mb-6">
      <div className="flex items-center gap-2 mb-3">
        <Icon size={16} className="text-text-ink/60" aria-hidden />
        <h2 className="text-sm font-semibold text-text-ink">{title}</h2>
        {action}
      </div>
      <div className="bg-background-paper rounded-card-lg border-content-panel p-6">{children}</div>
    </section>
  );
}

export function SkyDiveSettingsView({
  bridge,
  setup,
  switchModel,
  permissions,
  missing,
  active,
  onReady,
}: {
  bridge: MemmySkyDiveBridge;
  setup: SkyDiveSetup;
  switchModel: () => void;
  permissions: (key?: Permission) => void;
  missing: () => void;
  active: boolean;
  onReady: () => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState<SkyDiveSettings>();
  const [grants, setGrants] = useSkyDivePermissions(bridge);
  const [managingControl, setManagingControl] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [controlError, setControlError] = useState("");
  const [pending, setPending] = useState(false);
  const [recording, listen] = useState(false);
  const [instructions, write] = useState("");
  const [message, feedback] = useState("");
  const [saved, setSaved] = useState(false);
  const pref = value?.preferences;
  const busyShortcut = t("skyDive.settings.shortcutBusy");
  const settingsError = t("skyDive.settings.error");
  useEffect(() => {
    // The settings page stays mounted beneath the dialogs. Coming back need not fire a window focus event.
    if (!active) return;
    let mounted = true;
    async function refresh() {
      try {
        const [next, status] = await Promise.all([bridge.status(), bridge.permissions()]);
        if (!mounted) return;
        if (next.accountUnavailable) {
          missing();
          return;
        }
        setValue(next);
        setGrants(status);
        setControlError("");
      } catch {
        if (mounted) feedback(settingsError);
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      mounted = false;
      window.removeEventListener("focus", refresh);
    };
  }, [active, bridge, settingsError, missing]);
  useEffect(() => {
    if (active && value) onReady();
  }, [active, value, onReady]);
  useEffect(() => {
    write(pref?.instructions ?? "");
  }, [pref?.instructions]);

  async function save(patch: Partial<SkyDivePreferences>) {
    if (pending) return;
    listen(false);
    setPending(true);
    feedback("");
    try {
      const result = await bridge.configure(patch);
      setValue(result);
      if ("instructions" in patch) {
        write(result.preferences.instructions);
        setSaved(true);
      }
    } catch {
      feedback("shortcut" in patch ? busyShortcut : settingsError);
    } finally {
      setPending(false);
    }
  }
  async function recheck() {
    if (rechecking) return;
    setRechecking(true);
    setControlError("");
    try {
      setGrants(await bridge.permissions());
    } catch {
      setControlError(settingsError);
    } finally {
      setRechecking(false);
    }
  }
  async function guide(key: Permission) {
    if (key !== "accessibility") {
      permissions(key);
      return;
    }
    if (!grants || managingControl) return;
    setManagingControl(true);
    setControlError("");
    let failure = t("skyDive.permission.manageError");
    try {
      await guideDeviceControl(grants);
      failure = settingsError;
      setGrants(await bridge.permissions());
    } catch {
      setControlError(failure);
    } finally {
      setManagingControl(false);
    }
  }
  async function open() {
    if (pending) return;
    setPending(true);
    feedback("");
    try {
      const status = await bridge.permissions();
      setGrants(status);
      if (!hasRequiredSkyDivePermissions(status)) {
        permissions();
        return;
      }
      try {
        await bridge.open();
      } catch {
        const latest = await bridge.permissions();
        setGrants(latest);
        if (!hasRequiredSkyDivePermissions(latest) || latest.captureStatus === "unavailable") {
          permissions();
          return;
        }
        feedback(t("skyDive.settings.openError"));
        return;
      }
      if (status.captureStatus !== "verified") setGrants(await bridge.permissions());
      setValue(await bridge.status());
    } catch {
      feedback(t("skyDive.settings.openError"));
    } finally {
      setPending(false);
    }
  }
  const keyLabels: Record<string, string> = {
    Alt: "⌥",
    Command: "⌘",
    Control: "⌃",
    Shift: "⇧",
    Space: t("skyDive.settings.space"),
  };
  const keys = pref?.shortcut
    .split("+")
    .map((key) => keyLabels[key] ?? key)
    .join(" ");
  const sourceLabel =
    setup.source === "cloud"
      ? t("skyDive.settings.cloud")
      : setup.source === "codex"
        ? t("skyDive.settings.codex")
        : setup.source === "omni"
          ? t("skyDive.settings.omni")
          : t("skyDive.settings.chat");
  const supportsInstructions = setup.source === "cloud" || setup.source === "openai" || setup.source === "omni";
  const speech = setup.source === "openai"
    ? setup.saved?.speech === "memmy" ? setup.reuse : setup.saved?.speech
    : undefined;

  return (
    <div className="sd-settings app-frame-page-content max-w-2xl mx-auto">
      <div className="sd-heading mb-6">
        <SideDiveMark />
        <div className="sd-description">
          <h1>
            {t("nav.skyDive")} <span className="sd-beta">{t("skyDive.preview")}</span>
          </h1>
          <p>{t("skyDive.settings.intro")}</p>
        </div>
        <Button variant="primary" size="sm" disabled={pending || !value} onClick={() => void open()}>
          {t("skyDive.settings.open")}
        </Button>
      </div>
      {message && (
        <p role="alert" className="sd-error">
          {message}
        </p>
      )}
      {value && pref && (
        <>
          <Group icon={SlidersHorizontal} title={t("skyDive.settings.actions")}>
            <div className="sd-row">
              <span className="sd-description">{t("skyDive.settings.shortcut")}</span>
              <div className="sd-shortcut select-control select-control--compact select-control--subtle">
                <button
                  type="button"
                  className={"sd-key select-control__button" + (recording ? " sd-key-active" : "")}
                  disabled={pending}
                  aria-label={t("skyDive.settings.setShortcut")}
                  onClick={() => {
                    listen(true);
                    feedback("");
                  }}
                  onBlur={() => listen(false)}
                  onKeyDown={(e) => {
                    if (!recording) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.key === "Escape") {
                      listen(false);
                      return;
                    }
                    if (["Control", "Meta", "Alt", "Shift"].includes(e.key)) return;
                    const shortcut = record(e);
                    if (shortcut) void save({ shortcut });
                    else feedback(t("skyDive.settings.shortcutHelp"));
                  }}
                >
                  <span className="select-control__value">
                    {recording
                      ? t("skyDive.settings.recordShortcut")
                      : keys || t("skyDive.settings.setShortcut")}
                  </span>
                </button>
                {pref.shortcut && (
                  <button
                    type="button"
                    className="sd-clear-shortcut"
                    aria-label={t("skyDive.settings.clearShortcut")}
                    disabled={pending}
                    onClick={() => void save({ shortcut: "" })}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            </div>
            {!message && pref.shortcut && !value.shortcutAvailable && (
              <p role="status" className="sd-error">
                {busyShortcut}
              </p>
            )}
            <Option
              label={t("skyDive.settings.speed")}
              value={pref.speed}
              disabled={pending}
              values={[
                ["deliberate", t("skyDive.settings.slow")],
                ["balanced", t("skyDive.settings.balanced")],
                ["fast", t("skyDive.settings.fast")],
              ]}
              change={(speed) => void save({ speed: speed as SkyDivePreferences["speed"] })}
            />
            <Option
              label={t("skyDive.settings.position")}
              value={pref.position}
              disabled={pending}
              values={[
                ["left", t("skyDive.settings.left")],
                ["center", t("skyDive.settings.center")],
                ["right", t("skyDive.settings.right")],
              ]}
              change={(position) => void save({ position: position as SkyDivePreferences["position"] })}
            />
          </Group>
          <Group
            icon={Box}
            title={speech ? t("skyDive.settings.models") : t("skyDive.settings.model")}
            action={
              <button type="button" className="sd-text-action" disabled={pending} onClick={switchModel}>
                {t("skyDive.switchModel")}
              </button>
            }
          >
            <div className="sd-row">
              <span className="sd-description">
                {setup.source === "cloud" ? t("skyDive.settings.cloudName") : value.model?.name}
                <small>{sourceLabel}</small>
              </span>
            </div>
            {speech && (
              <div className="sd-row">
                <span className="sd-description">{t("skyDive.settings.speech")}</span>
                <small className="sd-speech-model">{speech.model}</small>
              </div>
            )}
            {setup.supportsThinking && !value.model?.realtime && (
              <div className="sd-row">
                <span className="sd-description">
                  {t("skyDive.settings.thinking")}
                  {value.open && <small id="sd-thinking-help">{t("skyDive.settings.thinkingHelp")}</small>}
                </span>
                <button
                  type="button"
                  className="sd-thinking-switch"
                  role="switch"
                  aria-label={t("skyDive.settings.thinking")}
                  aria-checked={pref.thinkingEnabled}
                  aria-describedby={value.open ? "sd-thinking-help" : undefined}
                  disabled={pending}
                  onClick={() => void save({ thinkingEnabled: !pref.thinkingEnabled })}
                >
                  <span className={`thinking-toggle__switch${pref.thinkingEnabled ? " thinking-toggle__switch--on" : ""}`} aria-hidden>
                    <span className="thinking-toggle__switch-thumb" />
                  </span>
                </button>
              </div>
            )}
          </Group>
          {grants && (
            <Group
              icon={Shield}
              title={t("skyDive.settings.permissions")}
              action={
                <button
                  type="button"
                  className="sd-text-action"
                  disabled={pending || rechecking || managingControl}
                  aria-busy={rechecking}
                  onClick={() => void recheck()}
                >
                  {t("skyDive.recheck")}
                </button>
              }
            >
              <PermissionList value={grants} guide={guide} busy={managingControl ? "accessibility" : undefined} />
              {controlError && <p className="sd-error" role="alert">{controlError}</p>}
            </Group>
          )}
          {supportsInstructions && (
            <Group icon={NotebookPen} title={t("skyDive.settings.instructions")}>
              <textarea
                maxLength={2000}
                rows={3}
                value={instructions}
                disabled={pending}
                aria-label={t("skyDive.settings.instructions")}
                placeholder={t("skyDive.settings.placeholder")}
                onChange={(e) => {
                  setSaved(false);
                  write(e.target.value);
                }}
              />
              <div className="sd-instruction-footer">
                <small>{instructions.length} / 2000</small>
                {saved && (
                  <span role="status" className="sd-granted">
                    <Check size={14} />
                    {t("skyDive.settings.saved")}
                  </span>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={pending || instructions === pref.instructions}
                  onClick={() => void save({ instructions })}
                >
                  {t("skyDive.settings.save")}
                </Button>
              </div>
            </Group>
          )}
        </>
      )}
    </div>
  );
}
function record(e: KeyboardEvent<HTMLButtonElement>) {
  const key = e.code.replace(/^Key|^Digit/u, "");
  if (!/^(?:Space|[0-9A-Z]|F(?:[1-9]|1[0-9]|20))$/u.test(key)) return "";
  const mods = [
    e.ctrlKey && "Control",
    e.altKey && "Alt",
    e.shiftKey && "Shift",
    e.metaKey && "Command",
  ].filter(Boolean);
  if (!e.metaKey && !e.ctrlKey && !e.altKey) return "";
  return [...mods, key].join("+");
}
