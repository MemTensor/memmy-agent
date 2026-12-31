import type { ReactNode } from "react";
import type { FieldCard, FieldView } from "@memmy/local-api-contracts";
import {
  ArrowRight,
  Check,
  ChevronRight,
  ClipboardCheck,
  Monitor,
  LayoutGrid,
  Lightbulb,
  MessageSquareText,
  MessagesSquare,
  Sparkles,
  Unplug,
  X
} from "lucide-react";
import { useTranslation } from "../../i18n/use-translation.js";
import { Agent, Historical, IconButton, Layer } from "./field-controls.js";
import { fieldTitle } from "./field-reader.js";

export type Guide = "first" | "upgrade" | "example";

export function GuideMenu({
  available,
  choose,
  close
}: {
  available: boolean;
  choose: (kind: Guide) => void;
  close: () => void;
}) {
  const { t } = useTranslation();
  const link = (kind: Guide, icon: ReactNode, title: string) => (
    <button type="button" onClick={() => choose(kind)}>
      {icon}
      {title}
      <ChevronRight size={14} />
    </button>
  );
  return (
    <div>
      <header className="wm-row">
        <h3>{t("memory.field.about")}</h3>
        <IconButton label={t("memory.field.close")} onClick={close}>
          <X size={15} />
        </IconButton>
      </header>
      <p>{t("memory.field.description")}</p>
      <nav>
        {link("example", <MessagesSquare size={16} />, t("memory.field.sameRequest"))}
        {available && link("first", <Sparkles size={16} />, t("memory.field.remembered"))}
        {available && link("upgrade", <LayoutGrid size={16} />, t("memory.field.changes"))}
      </nav>
    </div>
  );
}

function GuideDialog({
  title,
  close,
  action,
  label,
  children,
  example
}: {
  title: string;
  close: () => void;
  action: () => void;
  label: string;
  children: ReactNode;
  example?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Layer close={close}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={"wm-dialog wm-guide" + (example ? " wm-example-dialog" : "")}
      >
        <IconButton tone="wm-guide-close" label={t("memory.field.close")} onClick={close}>
          <X size={18} />
        </IconButton>
        {children}
        <footer>
          <button type="button" data-first className="wm-primary" onClick={action}>
            {label}
            {!example && <ArrowRight size={16} />}
          </button>
        </footer>
      </section>
    </Layer>
  );
}

export function Example({ close }: { close?: () => void }) {
  const { t } = useTranslation();
  const examples = [
    {
      Icon: Monitor,
      title: t("memory.field.desktopExample"),
      lines: [t("memory.field.upgradeData"), t("memory.field.testInstall"), t("memory.field.restartSettings")]
    },
    {
      Icon: Unplug,
      title: t("memory.field.pluginExample"),
      lines: [t("memory.field.checkManifest"), t("memory.field.testPlugin"), t("memory.field.releaseNotes")]
    }
  ];
  const body = (
    <section className="wm-example">
      <small>{t("memory.field.example")}</small>
      <h2>{t("memory.field.exampleIntro")}</h2>
      <strong>
        <MessageSquareText size={19} />
        {t("memory.field.exampleRequest")}
      </strong>
      <svg viewBox="0 0 326 35" preserveAspectRatio="none" aria-hidden="true">
        <path
          d="M163 0v6q0 11-12 11H18Q2 17 2 32v3M163 0v6q0 11 12 11h133q16 0 16 15v3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
        />
      </svg>
      <div>
        {examples.map(({ Icon, title, lines }) => (
          <section key={title}>
            <h3>
              <span>
                <Icon size={18} />
              </span>
              {title}
            </h3>
            <ul>
              {lines.map((line) => (
                <li key={line}>
                  <Check size={15} />
                  {line}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <p>{close ? t("memory.field.exampleEnd") : t("memory.field.empty")}</p>
    </section>
  );
  return close ? (
    <GuideDialog
      example
      title={t("memory.field.sameRequest")}
      close={close}
      action={close}
      label={t("memory.field.gotIt")}
    >
      {body}
    </GuideDialog>
  ) : (
    body
  );
}

function GuideBanner({ children }: { children: ReactNode }) {
  return (
    <div className="wm-guide-banner">
      <svg width="34" height="34" viewBox="0 0 60 56" aria-hidden="true">
        <path d="M5 12Q5 8 9 8H22l6 6h21q5 0 5 5v25H5Z" fill="var(--wm-green)" />
        <rect
          x="10"
          y="13"
          width="39"
          height="31"
          rx="3"
          transform="rotate(-8 30 29)"
          fill="currentColor"
          opacity=".4"
        />
        <rect
          x="11"
          y="16"
          width="40"
          height="28"
          rx="3"
          transform="rotate(5 31 30)"
          fill="var(--wm-paper)"
        />
        <path d="M4 25q-.7-4 4-4h45q4 0 3.5 4l-3 20q-.5 4-5 4h-37q-4 0-4.5-4Z" fill="currentColor" />
        <path
          d="M33 25.2c-1 6.4-2.9 8.2-9.5 9.5 6.6 1.2 8.5 3 9.5 9.3 1.3-6.1 3-8.1 9.3-9.3-6.3-1.3-8-3.1-9.3-9.5Z"
          fill="var(--wm-paper)"
        />
        <path d="M48 3v9M43.5 7.5h9" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
      <div>{children}</div>
    </div>
  );
}

export function FirstGuide({
  project,
  card,
  close,
  reveal
}: {
  project: FieldView;
  card: FieldCard;
  close: () => void;
  reveal: () => void;
}) {
  const { t, language } = useTranslation();
  const english = language === "en-US";
  const agreement = card.kind === "project_constraint";
  const title = t("memory.field.firstTitle");
  return (
    <GuideDialog title={title} close={close} action={reveal} label={t("memory.field.seeMore")}>
      <GuideBanner>
        <b>{project.name}</b>
        <div>
          {project.agents.map((agent) => (
            <Agent key={agent} id={agent} />
          ))}
        </div>
      </GuideBanner>
      <h2>{title}</h2>
      <p>{agreement ? t("memory.field.firstBody") : t("memory.field.firstEnvironment")}</p>
      <div className="wm-guide-fact">
        <span>
          {agreement ? <ClipboardCheck size={15} /> : <Lightbulb size={15} />}
          {agreement ? t("memory.field.agreements") : t("memory.field.discoveries")}
        </span>
        {card.values && <h3>{fieldTitle(card, english)}</h3>}
        <p>{card.values?.[english ? 3 : 1] ?? card.raw}</p>
      </div>
    </GuideDialog>
  );
}

export function UpgradeGuide({
  projects,
  close,
  browse,
  open
}: {
  projects: FieldView[];
  close: () => void;
  browse: () => void;
  open: (scope: string) => void;
}) {
  const { t } = useTranslation();
  const title = t("memory.field.upgradeTitle");
  const count = projects.reduce((n, p) => n + p.count, 0);
  return (
    <GuideDialog title={title} close={close} action={browse} label={t("memory.field.explore")}>
      <GuideBanner>
        <b>
          {t("memory.field.upgradeStats", {
            projects: projects.length,
            count,
            insights: count === 1 ? "insight" : "insights",
            projectLabel: projects.length === 1 ? "project" : "projects"
          })}
        </b>
      </GuideBanner>
      <h2>{title}</h2>
      <p>{t("memory.field.upgradeBody")}</p>
      <div className="wm-guide-projects">
        {projects.slice(0, 3).map((p) => (
          <button type="button" key={p.id} onClick={() => open(p.id)}>
            {p.agents[0] && <Agent id={p.agents[0]} iconOnly />}
            <span>
              {p.name} <Historical project={p} />
            </span>
            <small>
              {t("memory.field.insightCount", {
                count: p.count,
                insights: p.count === 1 ? "insight" : "insights"
              })}
            </small>
            <ChevronRight size={14} />
          </button>
        ))}
      </div>
    </GuideDialog>
  );
}
