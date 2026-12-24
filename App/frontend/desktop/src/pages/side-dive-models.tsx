import { useState, type ReactNode } from "react";
import { AudioLines, ChevronRight, KeyRound, LoaderCircle, MessagesSquare, ShieldCheck, X } from "lucide-react";
import type {
  SideDiveCredential,
  SideDiveEndpoint,
  SideDiveSelection,
  SideDiveSetup,
  SideDiveSetupError,
} from "@memmy/desktop-interface";
import { SideDiveMark } from "./side-dive-mark.js";
import codexImage from "../assets/side-dive/codex.svg";
import omniImage from "../assets/side-dive/omni.svg";
import compatibleImage from "../assets/side-dive/compatible.svg";
import { Modal } from "../components/modal.js";
import { Button } from "../components/button.js";
import { useTranslation } from "../i18n/use-translation.js";

export function SetupError({ code }: { code?: SideDiveSetupError }) {
  const { t } = useTranslation();
  if (!code || code === "cancelled") return null;
  const messages = {
    codexMissing: t("sideDive.error.codexMissing"),
    codexLogin: t("sideDive.error.codexLogin"),
    codexAccount: t("sideDive.error.codexAccount"),
    codexPlan: t("sideDive.error.codexPlan"),
    login: t("sideDive.error.login"),
    limit: t("sideDive.error.limit"),
    busy: t("sideDive.error.busy"),
    connection: t("sideDive.error.connection"),
    credentials: t("sideDive.error.credentials"),
    storage: t("sideDive.error.storage"),
    model: t("sideDive.error.model"),
    speech: t("sideDive.error.speech"),
    permissions: t("sideDive.error.permissions"),
  };
  return (
    <div className="sd-error" role="alert">
      {messages[code]}
    </div>
  );
}

export function SideDiveDialog({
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
      closeLabel={t("sideDive.close")}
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
  omni,
  exit,
  issue,
  switching,
}: {
  choose: (value: SideDiveSelection) => void;
  custom: () => void;
  omni: () => void;
  exit: () => void;
  issue?: SideDiveSetupError;
  switching: boolean;
}) {
  const { t } = useTranslation();
  const chooseCodex = () => choose({ source: "codex" });
  const chooseCloud = () => choose({ source: "cloud" });
  const options = [
    {
      id: "codex",
      image: codexImage,
      title: t("sideDive.model.codex"),
      description: t("sideDive.model.codexExperience"),
      setup: t("sideDive.model.codexSetup"),
      action: chooseCodex,
    },
    {
      id: "omni",
      image: omniImage,
      title: t("sideDive.model.omni"),
      description: t("sideDive.model.omniExperience"),
      setup: t("sideDive.model.omniSetup"),
      action: omni,
    },
    {
      id: "compatible",
      image: compatibleImage,
      title: t("sideDive.model.compatible"),
      description: t("sideDive.model.compatibleExperience"),
      setup: t("sideDive.model.compatibleSetup"),
      action: chooseCloud,
    },
  ];
  return (
    <SideDiveDialog
      wide
      title={switching ? t("sideDive.switchTitle") : t("sideDive.title")}
      icon={<SideDiveMark />}
      close={exit}
      footer={
        <>
          <Button onClick={exit}>
            {switching ? t("sideDive.cancel") : t("sideDive.exit")}
          </Button>
          <span className="sd-spacer" />
          <Button onClick={custom}>{t("sideDive.custom")}</Button>
          <Button onClick={chooseCloud}>{t("sideDive.cloud")}</Button>
          <Button variant="primary" onClick={chooseCodex}>
            {t("sideDive.codex")}
          </Button>
        </>
      }
    >
      <SetupError code={issue} />
      <p className="sd-model-intro">{t("sideDive.intro")}</p>
      <ol className="sd-model-list">
        {options.map((option, index) => (
          <li key={option.id} className={`sd-model-card sd-model-${option.id}`}>
            <div className="sd-model-art" aria-hidden="true">
              <img src={option.image} alt="" />
              <span>{String(index + 1).padStart(2, "0")}</span>
            </div>
            <h3>
              <button type="button" onClick={option.action}>{option.title}</button>
              {option.id === "codex" && <span>{t("sideDive.recommended")}</span>}
            </h3>
            <p>{option.description}</p>
            <p className="sd-model-setup">{option.setup}</p>
          </li>
        ))}
      </ol>
      <div className="sd-model-consent">
        <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
        <p>{t("sideDive.consent")}</p>
      </div>
    </SideDiveDialog>
  );
}

export function Connecting({ codex, close }: { codex: boolean; close: () => void }) {
  const { t } = useTranslation();
  return (
    <SideDiveDialog
      title={codex ? t("sideDive.connectingCodex") : t("sideDive.configuring")}
      icon={<LoaderCircle size={21} className="sd-spin" />}
      footer={<Button onClick={close}>{t("sideDive.cancel")}</Button>}
    >
      <p role="status">{codex ? t("sideDive.verifyingCodex") : t("sideDive.checkingNext")}</p>
    </SideDiveDialog>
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
    <SideDiveDialog
      title={t("sideDive.protocol.title")}
      icon={<KeyRound size={20} />}
      close={back}
      footer={
        <Button onClick={back}>
          {t("sideDive.back")}
        </Button>
      }
    >
      <p>{t("sideDive.protocol.scope")}</p>
      <button type="button" className="sd-protocol" onClick={() => choose("openai")}>
        <MessagesSquare />
        <span>
          {t("sideDive.protocol.chat")}
          <small>{t("sideDive.protocol.chatHelp")}</small>
        </span>
        <ChevronRight />
      </button>
      <button type="button" className="sd-protocol" onClick={() => choose("omni")}>
        <AudioLines />
        <span>
          {t("sideDive.protocol.omni")}
          <small>{t("sideDive.protocol.omniHelp")}</small>
        </span>
        <ChevronRight />
      </button>
    </SideDiveDialog>
  );
}

const realtime = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime";
const defaults = {
  openai: { model: "deepseek-v4.1-flash-1214", url: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  omni: { model: "qwen3.8-omni-flash-realtime", url: "" },
  speech: { model: "qwen3-asr-flash-realtime", url: realtime },
};
function Fields({
  kind,
  value,
  change,
  previous,
}: {
  kind: keyof typeof defaults;
  value: SideDiveCredential;
  change: (next: SideDiveCredential) => void;
  previous?: SideDiveEndpoint;
}) {
  const { t } = useTranslation();
  const saved = !!previous && value.url.trim() === previous.url;
  return (
    <div className="sd-fields">
      <label>
        {t("sideDive.fields.model")}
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
        {kind === "openai" ? t("sideDive.fields.url") : t("sideDive.fields.websocket")}
        <input
          required
          type="url"
          maxLength={2048}
          spellCheck={false}
          value={value.url}
          placeholder={kind === "omni" ? "wss://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime" : defaults[kind].url}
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
          placeholder={saved ? t("sideDive.fields.saved") : t("sideDive.fields.enterKey")}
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
  setup: SideDiveSetup;
  source: "openai" | "omni";
  issue?: SideDiveSetupError;
  submit: (input: SideDiveSelection) => void;
  back: () => void;
  saving: boolean;
}) {
  const { t } = useTranslation();
  const prior = setup.saved?.source === source ? setup.saved : undefined;
  const priorSpeech = prior?.speech !== "memmy" ? prior?.speech : undefined;
  const [model, change] = useState<SideDiveCredential>(prior?.model ?? defaults[source]);
  const [speech, setSpeech] = useState<SideDiveCredential>(priorSpeech ?? defaults.speech);
  const [reuse, setReuse] = useState(!!setup.reuse && !priorSpeech);
  const chat = source === "openai";
  return (
    <SideDiveDialog
      title={chat ? t("sideDive.fields.chatTitle") : t("sideDive.fields.omniTitle")}
      close={saving ? undefined : back}
      footer={
        <>
          <Button onClick={back} disabled={saving}>
            {t("sideDive.back")}
          </Button>
          <Button variant="primary" type="submit" form="sd-model" disabled={saving}>
            {t("sideDive.fields.save")}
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
        <p className="sd-muted">{chat ? t("sideDive.fields.chatHelp") : t("sideDive.fields.omniHelp")}</p>
        <Fields kind={source} value={model} change={change} previous={prior?.model} />
        {chat && (
          <fieldset>
            <legend>{t("sideDive.fields.speech")}</legend>
            {setup.reuse && (
              <label className="sd-check">
                <input type="checkbox" checked={reuse} onChange={(e) => setReuse(e.target.checked)} />
                {t("sideDive.fields.reuse")}
              </label>
            )}
            {reuse && setup.reuse ? (
              <p className="sd-muted">
                {setup.reuse.model} · {new URL(setup.reuse.url).hostname}
              </p>
            ) : (
              <>
                <p className="sd-muted">{t("sideDive.fields.speechHelp")}</p>
                <Fields kind="speech" value={speech} change={setSpeech} previous={priorSpeech} />
              </>
            )}
          </fieldset>
        )}
        <p className="sd-muted">{t("sideDive.fields.keyHelp")}</p>
        <SetupError code={issue} />
      </form>
    </SideDiveDialog>
  );
}
