/**
 * Scheduled tasks page frame ported from MemMate (ClawForce-Desktop) `App/frontend/desktop/src/pages/schedules-page.tsx`.
 * Adaptation: Ticket 1 wires the sidebar route, two-tab toolbar shell, and empty placeholders;
 * list data, form/templates, lifecycle/batch actions, and runs detail are added in Tickets 3-6.
 */
import { useState } from "react";
import { AlarmClock, LayoutGrid, Plus, RefreshCw, Search } from "lucide-react";
import { Button } from "../components/button.js";
import { useScheduleTranslation } from "../i18n/schedule-messages.js";
import { AppFrame } from "./app-frame.js";
import "./schedules.css";

type ScheduleTab = "jobs" | "runs";

export function SchedulesPage() {
  const { t } = useScheduleTranslation();
  const [tab, setTab] = useState<ScheduleTab>("jobs");
  const [query, setQuery] = useState("");

  return (
    // reserveTopBar={false} 对齐 MemMate：不由 AppFrame 预留空顶栏，顶部 36px 留白交由 .schedule-page 统一控制。
    <AppFrame title={t("title")} reserveTopBar={false}>
      <div className="operation-feedback-shell">
        <div className="schedule-page">
          <header className="schedule-toolbar">
            <div className="schedule-tabs" role="tablist" aria-label={t("viewLabel")}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "jobs"}
                className={`schedule-tab${tab === "jobs" ? " schedule-tab--active" : ""}`}
                onClick={() => setTab("jobs")}
              >
                {t("jobsTab")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "runs"}
                className={`schedule-tab${tab === "runs" ? " schedule-tab--active" : ""}`}
                onClick={() => setTab("runs")}
              >
                {t("runsTab")}
              </button>
            </div>
            <div className="schedule-toolbar__trailing">
              <label className="schedule-search">
                <Search size={14} aria-hidden="true" />
                <input
                  value={query}
                  aria-label={t("searchPlaceholder")}
                  placeholder={t("searchPlaceholder")}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <Button variant="ghost" size="sm" aria-label={t("refresh")} disabled>
                <RefreshCw size={14} />
              </Button>
              {tab === "jobs" ? (
                <>
                  <Button size="sm" className="schedule-add-action" disabled>
                    <LayoutGrid size={13} />
                    {t("addFromTemplate")}
                  </Button>
                  <Button variant="primary" size="sm" className="schedule-add-action" disabled>
                    <Plus size={13} />
                    {t("addSchedule")}
                  </Button>
                </>
              ) : null}
            </div>
          </header>

          {tab === "jobs" ? (
            <div className="schedule-empty">
              <div className="schedule-empty__hero">
                <span>
                  <AlarmClock size={42} />
                </span>
                <h2>{t("emptyTitle")}</h2>
                <Button variant="primary" className="schedule-add-action" disabled>
                  <Plus size={14} />
                  {t("addSchedule")}
                </Button>
              </div>
            </div>
          ) : (
            <p className="schedule-empty-copy schedule-empty-copy--pad">{t("noMatchingRuns")}</p>
          )}
        </div>
      </div>
    </AppFrame>
  );
}
