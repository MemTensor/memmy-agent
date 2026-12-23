import { useState, type ReactNode } from "react";
import { AudioLines, ChevronRight, KeyRound, LoaderCircle, MessagesSquare, ShieldCheck, X } from "lucide-react";
import type {
  SkyDiveCredential,
  SkyDiveEndpoint,
  SkyDiveSelection,
  SkyDiveSetup,
  SkyDiveSetupError,
} from "@memmy/desktop-interface";
import { SideDiveMark } from "./side-dive-mark.js";
import codexImage from "../assets/side-dive/codex.svg";
import omniImage from "../assets/side-dive/omni.svg";
import compatibleImage from "../assets/side-dive/compatible.svg";
import { Modal } from "../components/modal.js";
import { Button } from "../components/button.js";
import { useTranslation } from "../i18n/use-translation.js";

export function SetupError({ code }: { code?: SkyDiveSetupError }) {
  const { t } = useTranslation();
  if (!code || code === "cancelled") return null;
  const messages = {
    codexMissing: t("skyDive.error.codexMissing"),
    codexLogin: t("skyDive.error.codexLogin"),
    codexAccount: t("skyDive.error.codexAccount"),
    codexPlan: t("skyDive.error.codexPlan"),
    login: t("skyDive.error.login"),
    limit: t("skyDive.error.limit"),
    busy: t("skyDive.error.busy"),
    connection: t("skyDive.error.connection"),
    credentials: t("skyDive.error.credentials"),
    storage: t("skyDive.error.storage"),
    model: t("skyDive.error.model"),
    speech: t("skyDive.error.speech"),
    permissions: t("skyDive.error.permissions"),
  };
  return (
    <div className="sd-error" role="alert">
      {messages[code]}
    </div>
  );
}

export function SkyDiveDialog({
  title,
  icon,
  wide,
  children,
  footer,
  close,
}: {
  title: string;
  icon?: ReactNode;
  wide?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  close?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Modal
      open
      title={title}
      headerIcon={icon}
      onClose={close}
      closeLabel={t("skyDive.close")}
      closeContent={<X size={17} />}
      backdropClassName="sd-backdrop"
      className={"sd-dialog" + (wide ? " sd-dialog-wide" : "")}
      footer={footer}
    >
      {children}
    </Modal>
  );
}

export function ChooseModel({
  choose,
  custom,
  exit,
  issue,
  switching,
}: {
  choose: (value: SkyDiveSelection) => void;
  custom: () => void;
  exit: () => void;
  issue?: SkyDiveSetupError;
  switching: boolean;
}) {
  const { t } = useTranslation();
  const options = [
    {
      id: "codex",
      image: codexImage,
      title: t("skyDive.model.codex"),
      description: t("skyDive.model.codexExperience"),
      setup: t("skyDive.model.codexSetup"),
    },
    {
      id: "omni",
      image: omniImage,
      title: t("skyDive.model.omni"),
      description: t("skyDive.model.omniExperience"),
      setup: t("skyDive.model.omniSetup"),
    },
    {
      id: "compatible",
      image: compatibleImage,
      title: t("skyDive.model.compatible"),
      description: t("skyDive.model.compatibleExperience"),
      setup: t("skyDive.model.compatibleSetup"),
    },
  ];
  return (
    <SkyDiveDialog
      wide
      title={switching ? t("skyDive.switchTitle") : t("skyDive.title")}
      icon={<SideDiveMark />}
      close={exit}
      footer={
        <>
          <Button onClick={exit}>
            {switching ? t("skyDive.cancel") : t("skyDive.exit")}
          </Button>
          <span className="sd-spacer" />
          <Button onClick={custom}>{t("skyDive.custom")}</Button>
          <Button onClick={() => choose({ source: "cloud" })}>{t("skyDive.cloud")}</Button>
          <Button variant="primary" onClick={() => choose({ source: "codex" })}>
            {t("skyDive.codex")}
          </Button>
        </>
      }
    >
      <SetupError code={issue} />
      <p className="sd-model-intro">{t("skyDive.intro")}</p>
      <ol className="sd-model-list">
        {options.map((option, index) => (
          <li key={option.id} className={`sd-model-card sd-model-${option.id}`}>
            <div className="sd-model-art" aria-hidden="true">
              <img src={option.image} alt="" />
              <span>{String(index + 1).padStart(2, "0")}</span>
            </div>
            <h3>
              {option.title}
              {option.id === "codex" && <span>{t("skyDive.recommended")}</span>}
            </h3>
            <p>{option.description}</p>
            <p className="sd-model-setup">{option.setup}</p>
          </li>
        ))}
      </ol>
      <div className="sd-model-consent">
        <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
        <p>{t("skyDive.consent")}</p>
      </div>
    </SkyDiveDialog>
  );
}

export function Connecting({ codex, close }: { codex: boolean; close: () => void }) {
  const { t } = useTranslation();
  return (
    <SkyDiveDialog
      title={codex ? t("skyDive.connectingCodex") : t("skyDive.configuring")}
      icon={<LoaderCircle size={21} className="sd-spin" />}
      footer={<Button onClick={close}>{t("skyDive.cancel")}</Button>}
    >
      <p role="status">{codex ? t("skyDive.verifyingCodex") : t("skyDive.checkingNext")}</p>
    </SkyDiveDialog>
  );
}

export function ChooseProtocol({
  choose,
  back,
}: {
  choose: (source: "openai" | "omni") => void;
  back: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SkyDiveDialog
      title={t("skyDive.protocol.title")}
      icon={<KeyRound size={20} />}
      close={back}
      footer={
        <Button onClick={back}>
          {t("skyDive.back")}
        </Button>
      }
    >
      <p>{t("skyDive.protocol.scope")}</p>
      <button type="button" className="sd-protocol" onClick={() => choose("openai")}>
        <MessagesSquare />
        <span>
          {t("skyDive.protocol.chat")}
          <small>{t("skyDive.protocol.chatHelp")}</small>
        </span>
        <ChevronRight />
      </button>
      <button type="button" className="sd-protocol" onClick={() => choose("omni")}>
        <AudioLines />
        <span>
          {t("skyDive.protocol.omni")}
          <small>{t("skyDive.protocol.omniHelp")}</small>
        </span>
        <ChevronRight />
      </button>
    </SkyDiveDialog>
  );
}

const realtime = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime";
const defaults = {
  openai: { model: "deepseek-v4.1-flash-1214", url: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  omni: { model: "qwen3.8-omni-flash-realtime", url: realtime },
  speech: { model: "qwen3-asr-flash-realtime", url: realtime },
};
function Fields({
  kind,
  value,
  change,
  previous,
}: {
  kind: keyof typeof defaults;
  value: SkyDiveCredential;
  change: (next: SkyDiveCredential) => void;
  previous?: SkyDiveEndpoint;
}) {
  const { t } = useTranslation();
  const saved = !!previous && value.url.trim() === previous.url;
  return (
    <div className="sd-fields">
      <label>
        {t("skyDive.fields.model")}
        <input
          required
          maxLength={200}
          spellCheck={false}
          value={value.model}
          placeholder={defaults[kind].model}
          onChange={(e) => change({ ...value, model: e.target.value })}
        />
      </label>
      <label>
        {kind === "openai" ? t("skyDive.fields.url") : t("skyDive.fields.websocket")}
        <input
          required
          type="url"
          maxLength={2048}
          spellCheck={false}
          value={value.url}
          placeholder={defaults[kind].url}
          onChange={(e) => change({ ...value, url: e.target.value })}
        />
      </label>
      <label>
        API Key
        <input
          required={!saved}
          type="password"
          maxLength={8192}
          autoComplete="new-password"
          spellCheck={false}
          placeholder={saved ? t("skyDive.fields.saved") : t("skyDive.fields.enterKey")}
          value={value.key ?? ""}
          onChange={(e) => change({ ...value, key: e.target.value })}
        />
      </label>
    </div>
  );
}

export function ConfigureModel({
  setup,
  source,
  issue,
  submit,
  back,
  saving,
}: {
  setup: SkyDiveSetup;
  source: "openai" | "omni";
  issue?: SkyDiveSetupError;
  submit: (input: SkyDiveSelection) => void;
  back: () => void;
  saving: boolean;
}) {
  const { t } = useTranslation();
  const prior = setup.saved?.source === source ? setup.saved : undefined;
  const priorSpeech = prior?.speech !== "memmy" ? prior?.speech : undefined;
  const [model, change] = useState<SkyDiveCredential>(prior?.model ?? defaults[source]);
  const [speech, setSpeech] = useState<SkyDiveCredential>(priorSpeech ?? defaults.speech);
  const [reuse, setReuse] = useState(!!setup.reuse && !priorSpeech);
  const chat = source === "openai";
  return (
    <SkyDiveDialog
      title={chat ? t("skyDive.fields.chatTitle") : t("skyDive.fields.omniTitle")}
      close={saving ? undefined : back}
      footer={
        <>
          <Button onClick={back} disabled={saving}>
            {t("skyDive.back")}
          </Button>
          <Button variant="primary" type="submit" form="sd-model" disabled={saving}>
            {t("skyDive.fields.save")}
          </Button>
        </>
      }
    >
      <form
        id="sd-model"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving) submit(chat ? { source, model, speech: reuse ? "memmy" : speech } : { source, model });
        }}
      >
        <p className="sd-muted">{chat ? t("skyDive.fields.chatHelp") : t("skyDive.fields.omniHelp")}</p>
        <Fields kind={source} value={model} change={change} previous={prior?.model} />
        {chat && (
          <fieldset>
            <legend>{t("skyDive.fields.speech")}</legend>
            {setup.reuse && (
              <label className="sd-check">
                <input type="checkbox" checked={reuse} onChange={(e) => setReuse(e.target.checked)} />
                {t("skyDive.fields.reuse")}
              </label>
            )}
            {reuse && setup.reuse ? (
              <p className="sd-muted">
                {setup.reuse.model} · {new URL(setup.reuse.url).hostname}
              </p>
            ) : (
              <>
                <p className="sd-muted">{t("skyDive.fields.speechHelp")}</p>
                <Fields kind="speech" value={speech} change={setSpeech} previous={priorSpeech} />
              </>
            )}
          </fieldset>
        )}
        <p className="sd-muted">{t("skyDive.fields.keyHelp")}</p>
        <SetupError code={issue} />
      </form>
    </SkyDiveDialog>
  );
}
