import { CircleCheck, History, Info } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { MemmySideDiveBridge, SideDiveIndexProgress } from "@memmy/desktop-interface";
import { useTranslation } from "../i18n/use-translation.js";

function useIndexProgress(bridge: MemmySideDiveBridge, active: boolean) {
  const [progress, update] = useState<SideDiveIndexProgress>();
  useEffect(() => {
    if (!active || !bridge.indexStatus) return;
    let disposed = false;
    let reading = false;
    let timer: number | undefined;
    async function read() {
      if (disposed || reading || document.hidden) return;
      reading = true;
      let result: SideDiveIndexProgress | undefined;
      try {
        result = await bridge.indexStatus?.();
      } catch {
        // The local service may be restarting. Never start a session to recover a read.
      } finally {
        reading = false;
      }
      if (disposed || document.hidden) return;
      update(result ?? { state: "unavailable", percent: 0 });
      timer = window.setTimeout(read, result?.state === "building" || result?.state === "paused" ? 1000 : 3000);
    }
    function onVisibility() {
      window.clearTimeout(timer);
      if (!document.hidden) void read();
    }
    document.addEventListener("visibilitychange", onVisibility);
    queueMicrotask(read);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [bridge, active]);
  return progress;
}

export function SideDiveIndexCard({ bridge, active }: { bridge: MemmySideDiveBridge; active: boolean }) {
  const { t, language } = useTranslation();
  const progress = useIndexProgress(bridge, active);
  const scopeId = useId();
  const [dismissed, dismiss] = useState(false);
  const { state, percent, remainingSeconds } = progress ?? { state: "loading", percent: 0 };
  if (state === "disabled") return null;
  const ready = state === "ready";
  const showProgress = state === "building" || state === "paused" || state === "retrying";
  const time = state === "paused" ? t("sideDive.index.resuming")
    : state !== "building" ? undefined
    : remainingSeconds === undefined ? t("sideDive.index.estimating")
    : remainingSeconds < 60 ? t("sideDive.index.underMinute")
    : t("sideDive.index.remaining", { minutes: Math.ceil(remainingSeconds / 60) });
  return (
    <section className="sd-index mb-6" data-state={state} lang={language} aria-label={t("sideDive.index.title")}>
      {ready ? <CircleCheck size={17} strokeWidth={2.2} aria-hidden /> : <History size={16} aria-hidden />}
      <div className="sd-index-title">
        <span role="status">{t(`sideDive.index.${state}`)}</span>
        <span className="sd-index-info" onMouseEnter={() => dismiss(false)}>
          <button type="button" aria-label={t("sideDive.index.scopeLabel")} aria-describedby={scopeId}
            onFocus={() => dismiss(false)} onKeyDown={e => { if (e.key === "Escape") dismiss(true); }}>
            <Info size={14} strokeWidth={1.8} aria-hidden />
          </button>
          <span id={scopeId} role="tooltip" hidden={dismissed}>{t("sideDive.index.scope")}</span>
        </span>
      </div>
      {!ready && <strong className="sd-index-usable">{t("sideDive.index.usable")}</strong>}
      {showProgress && (
        <>
          <span className="sd-index-progress">
            {t("sideDive.index.done", { percent })}{time && ` · ${time}`}
          </span>
          <div className="sd-index-track" role="progressbar" aria-label={t("sideDive.index.progress")}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div style={{ width: percent + "%" }} />
          </div>
        </>
      )}
    </section>
  );
}
