import { useEffect, useId, useRef, useState } from "react";
import { MonitorSmartphone } from "lucide-react";
import { Tooltip } from "../../components/tooltip.js";
import { useTranslation } from "../../i18n/use-translation.js";
import "./sidebar-mobile-connect.css";

export function SidebarMobileConnect() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const bridge = typeof window === "undefined" ? undefined : window.memmy;
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const toggleId = useId();

  useEffect(() => {
    if (!bridge?.getLockScreenRemote || enabled !== null || failed) return;
    let active = true;
    void bridge.getLockScreenRemote().then((value) => {
      if (active) setEnabled(value);
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
    };
  }, [bridge, enabled, failed]);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.focus();
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  if (!bridge?.getLockScreenRemote || !bridge.setLockScreenRemote) return null;

  async function update(next: boolean) {
    if (!bridge || enabled === null || saving) return;
    const previous = enabled;
    setEnabled(next);
    setSaving(true);
    setFailed(false);
    try {
      setEnabled(await bridge.setLockScreenRemote(next));
    } catch {
      setEnabled(previous);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return <div ref={rootRef} className="app-frame-mobile-connect">
    <Tooltip content={t("settings.remote.connectMobile")}>
      <button
        ref={triggerRef}
        type="button"
        className={`app-frame-profile-settings app-frame-profile-settings-button inline-flex items-center justify-center ${open ? "app-frame-profile-settings--active text-action-sky" : "text-text-ink/45"}`}
        aria-label={t("settings.remote.connectMobile")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (!open) setFailed(false);
          setOpen(!open);
        }}
      >
        <MonitorSmartphone size={14} />
      </button>
    </Tooltip>
    {open ? <div ref={menuRef} id={menuId} className="app-frame-mobile-connect__menu" role="dialog" aria-label={t("settings.remote.connectMobile")} tabIndex={-1}>
      <label className="app-frame-mobile-connect__row" htmlFor={toggleId}>
        <span className="app-frame-mobile-connect__label">
          <span className="app-frame-mobile-connect__title">{t("settings.remote.compactToggle")}</span>
          <span className="app-frame-mobile-connect__hint">{t("settings.remote.compactHint")}</span>
        </span>
        <input
          id={toggleId}
          type="checkbox"
          className="settings-switch-input"
          role="switch"
          aria-label={t("settings.remote.compactToggle")}
          disabled={enabled === null || saving}
          checked={enabled === true}
          onChange={(event) => void update(event.target.checked)}
        />
        {enabled !== null && (
          <span className="settings-switch-track" aria-hidden="true">
            <span className="settings-switch-thumb" />
          </span>
        )}
      </label>
      {failed ? <div role="alert" className="app-frame-mobile-connect__hint">{t("settings.remote.preferenceError")}</div> : null}
    </div> : null}
  </div>;
}
