import { useTranslation } from "../i18n/use-translation.js";
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { Box, Brain, Check, NotebookPen, Shield, SlidersHorizontal, X, type LucideIcon } from "lucide-react";
import {
  hasRequiredSideDivePermissions,
  type MemmySideDiveBridge,
  type SideDivePreferences,
  type SideDiveSettings,
  type SideDiveSetup,
} from "@memmy/desktop-interface";
import { Button } from "../components/button.js";
import { Select } from "../components/Select.js";
import { PermissionList, guideDeviceControl, useSideDivePermissions, type Permission } from "./side-dive-permissions.js";
import { SideDiveIndexCard } from "./side-dive-index-card.js";
import { SideDiveMark } from "./side-dive-mark.js";

function Option({
  label,
  help,
  value,
  values,
  change,
  disabled,
}: {
  label: string;
  help?: string;
  value: string;
  values: [string, string][];
  change: (key: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="sd-row">
      <span className="sd-description">
        {label}
        {help && <small>{help}</small>}
      </span>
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

export function SideDiveSettingsView({
  bridge,
  setup,
  switchModel,
  permissions,
  missing,
  active,
  onReady,
}: {
  bridge: MemmySideDiveBridge;
  setup: SideDiveSetup;
  switchModel: () => void;
  permissions: (key?: Permission, memory?: boolean) => void;
  missing: () => void;
  active: boolean;
  onReady: () => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState<SideDiveSettings>();
  const [grants, setGrants] = useSideDivePermissions(bridge);
  const [managingControl, setManagingControl] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [controlError, setControlError] = useState("");
  const [pending, setPending] = useState(false);
  const [recording, listen] = useState(false);
  const [instructions, write] = useState("");
  const [message, feedback] = useState("");
  const [saved, setSaved] = useState(false);
  const pref = value?.preferences;
  const busyShortcut = t("sideDive.settings.shortcutBusy");
  const settingsError = t("sideDive.settings.error");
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

  async function save(patch: Partial<SideDivePreferences>) {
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
    let failure = t("sideDive.permission.manageError");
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
  async function open(memory = false) {
    if (pending) return;
    setPending(true);
    feedback("");
    try {
      const status = await bridge.permissions();
      setGrants(status);
      if (!hasRequiredSideDivePermissions(status)) {
        permissions(undefined, memory);
        return;
      }
      try {
        if (memory) await bridge.open("memory");
        else await bridge.open();
      } catch (error) {
        if (error instanceof Error && error.message.includes("side_dive_switch_busy")) {
          feedback(t("sideDive.settings.switchBusy"));
          return;
        }
        const latest = await bridge.permissions();
        setGrants(latest);
        if (!hasRequiredSideDivePermissions(latest) || latest.captureStatus === "unavailable") {
          permissions(undefined, memory);
          return;
        }
        feedback(t("sideDive.settings.openError"));
        return;
      }
      if (status.captureStatus !== "verified") setGrants(await bridge.permissions());
      setValue(await bridge.status());
    } catch {
      feedback(t("sideDive.settings.openError"));
    } finally {
      setPending(false);
    }
  }
  const keyLabels: Record<string, string> = {
    Alt: "⌥",
    Command: "⌘",
    Control: "⌃",
    Shift: "⇧",
    Space: t("sideDive.settings.space"),
  };
  const keys = pref?.shortcut
    .split("+")
    .map((key) => keyLabels[key] ?? key)
    .join(" ");
  const sourceLabel =
    setup.source === "cloud"
      ? t("sideDive.settings.cloud")
      : setup.source === "codex"
        ? t("sideDive.settings.codex")
        : setup.source === "omni"
          ? t("sideDive.settings.omni")
          : t("sideDive.settings.chat");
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
            {t("nav.sideDive")} <span className="sd-beta">{t("sideDive.preview")}</span>
          </h1>
          <p>{t("sideDive.settings.intro")}</p>
        </div>
        <div className="sd-launch">
          <Button variant="primary" size="sm" disabled={pending || !value} onClick={() => void open()}>
            {t("sideDive.settings.open")}
          </Button>
          {setup.source === "codex" && (
            <Button variant="secondary" size="sm" className="sd-memory-launch" disabled={pending || !value}
              title={t("sideDive.settings.memoryHint")} onClick={() => void open(true)}>
              <Brain size={14} aria-hidden />
              {t("sideDive.settings.openMemory")}
            </Button>
          )}
        </div>
      </div>
      {setup.source === "codex" && bridge.indexStatus && (
        <SideDiveIndexCard bridge={bridge} active={active} />
      )}
      {message && (
        <p role="alert" className="sd-error">
          {message}
        </p>
      )}
      {value && pref && (
        <>
          <Group icon={SlidersHorizontal} title={t("sideDive.settings.actions")}>
            <div className="sd-row">
              <span className="sd-description">{t("sideDive.settings.shortcut")}</span>
              <div className="sd-shortcut select-control select-control--compact select-control--subtle">
                <button
                  type="button"
                  className={"sd-key select-control__button" + (recording ? " sd-key-active" : "")}
                  disabled={pending}
                  aria-label={t("sideDive.settings.setShortcut")}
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
                    else feedback(t("sideDive.settings.shortcutHelp"));
                  }}
                >
                  <span className="select-control__value">
                    {recording
                      ? t("sideDive.settings.recordShortcut")
                      : keys || t("sideDive.settings.setShortcut")}
                  </span>
                </button>
                {pref.shortcut && (
                  <button
                    type="button"
                    className="sd-clear-shortcut"
                    aria-label={t("sideDive.settings.clearShortcut")}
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
              label={t("sideDive.settings.speed")}
              value={pref.speed}
              disabled={pending}
              values={[
                ["deliberate", t("sideDive.settings.slow")],
                ["balanced", t("sideDive.settings.balanced")],
                ["fast", t("sideDive.settings.fast")],
              ]}
              change={(speed) => void save({ speed: speed as SideDivePreferences["speed"] })}
            />
            <Option
              label={t("sideDive.settings.position")}
              value={pref.position}
              disabled={pending}
              values={[
                ["left", t("sideDive.settings.left")],
                ["center", t("sideDive.settings.center")],
                ["right", t("sideDive.settings.right")],
              ]}
              change={(position) => void save({ position: position as SideDivePreferences["position"] })}
            />
          </Group>
          <Group
            icon={Box}
            title={setup.source === "cloud" || speech ? t("sideDive.settings.models") : t("sideDive.settings.model")}
            action={
              <button type="button" className="sd-text-action" disabled={pending} onClick={switchModel}>
                {t("sideDive.switchModel")}
              </button>
            }
          >
            <div className="sd-row">
              <span className="sd-description">
                {setup.source === "cloud" ? t("sideDive.settings.cloudName") : value.model?.name}
                <small>{sourceLabel}</small>
              </span>
            </div>
            {speech && (
              <div className="sd-row">
                <span className="sd-description">{t("sideDive.settings.speech")}</span>
                <small className="sd-speech-model">{speech.model}</small>
              </div>
            )}
            {setup.source === "cloud" && (
              <Option
                label={t("sideDive.settings.micSensitivity")}
                help={t("sideDive.settings.micSensitivityHelp")}
                value={pref.cloudMicSensitivity ?? "standard"}
                disabled={pending}
                values={[
                  ["sensitive", t("sideDive.settings.micSensitive")],
                  ["standard", t("sideDive.settings.micStandard")],
                  ["noise_resistant", t("sideDive.settings.micNoiseResistant")],
                ]}
                change={(choice) => void save({ cloudMicSensitivity: choice as SideDivePreferences["cloudMicSensitivity"] })}
              />
            )}
            {setup.supportsThinking && !value.model?.realtime && (
              <div className="sd-row">
                <span className="sd-description">
                  {t("sideDive.settings.thinking")}
                  {value.open && <small id="sd-thinking-help">{t("sideDive.settings.thinkingHelp")}</small>}
                </span>
                <button
                  type="button"
                  className="sd-thinking-switch"
                  role="switch"
                  aria-label={t("sideDive.settings.thinking")}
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
              title={t("sideDive.settings.permissions")}
              action={
                <button
                  type="button"
                  className="sd-text-action"
                  disabled={pending || rechecking || managingControl}
                  aria-busy={rechecking}
                  onClick={() => void recheck()}
                >
                  {t("sideDive.recheck")}
                </button>
              }
            >
              <PermissionList value={grants} guide={guide} busy={managingControl ? "accessibility" : undefined} />
              {controlError && <p className="sd-error" role="alert">{controlError}</p>}
            </Group>
          )}
          {supportsInstructions && (
            <Group icon={NotebookPen} title={t("sideDive.settings.instructions")}>
              <textarea
                maxLength={2000}
                rows={3}
                value={instructions}
                disabled={pending}
                aria-label={t("sideDive.settings.instructions")}
                placeholder={t("sideDive.settings.placeholder")}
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
                    {t("sideDive.settings.saved")}
                  </span>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={pending || instructions === pref.instructions}
                  onClick={() => void save({ instructions })}
                >
                  {t("sideDive.settings.save")}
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
