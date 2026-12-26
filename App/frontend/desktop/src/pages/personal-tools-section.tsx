import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Braces, Cable, Network, X } from "lucide-react";
import { validPersonalToolEndpoint, type PersonalTool, type PersonalToolInput } from "@memmy/local-api-contracts";
import type { PersonalToolsClient } from "../api/personal-tools-client.js";
import { Button } from "../components/button.js";
import { ConfirmDialog } from "../components/confirm-dialog.js";
import { Modal } from "../components/modal.js";
import { Select } from "../components/Select.js";
import { useTranslation } from "../i18n/use-translation.js";
import "./personal-tools-section.css";

type Editor = { mode: "add" } | { mode: "edit"; tool: PersonalTool };

export function usePersonalTools(client: PersonalToolsClient | undefined, active: boolean, onSaved: () => void) {
  const { t } = useTranslation();
  const [tools, setTools] = useState<PersonalTool[]>([]);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!active || !client) return;
    let cancelled = false;
    setLoadError("");
    void client.list().then(items => {
      if (!cancelled) setTools(items);
    }).catch(() => {
      if (!cancelled) setLoadError(t("tools.personal.loadFailed"));
    });
    return () => { cancelled = true; };
  }, [active, client, revision, t]);
  const [editor, setEditor] = useState<Editor | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const addButton = useRef<HTMLButtonElement | null>(null);

  const open = useCallback((button: HTMLButtonElement, tool?: PersonalTool) => {
    trigger.current = button;
    setEditor(tool ? { mode: "edit", tool } : { mode: "add" });
  }, []);

  function close() {
    setEditor(null);
    requestAnimationFrame(() => {
      const target = trigger.current?.isConnected ? trigger.current : addButton.current;
      target?.focus({ preventScroll: true });
    });
  }

  async function save(input: PersonalToolInput) {
    if (!client) throw new Error("Unavailable");
    const tool = await client.save(input, editor?.mode === "edit" ? editor.tool.id : undefined);
    setRevision(current => current + 1);
    setTools(current => editor?.mode === "add" ? [tool, ...current] :
      current.map(item => item.id === tool.id ? tool : item));
    onSaved();
    close();
  }

  const modal = editor && createPortal(
    <PersonalToolEditor tool={editor.mode === "edit" ? editor.tool : undefined} onClose={close}
      onSave={save} onRemove={async tool => {
        if (!client) throw new Error("Unavailable");
        await client.remove(tool.id);
        setRevision(current => current + 1);
        setTools(current => current.filter(item => item.id !== tool.id));
        close();
      }} />,
    document.body
  );

  return { tools, open, addButton, modal, loadError };
}

interface MyToolsProps {
  tools: PersonalTool[];
  search: string;
  hasOfficialMatches: boolean;
  onOpen: (button: HTMLButtonElement, tool: PersonalTool) => void;
  children: ReactNode;
}

export function MyTools({ tools, search, hasOfficialMatches, onOpen, children }: MyToolsProps) {
  const { t } = useTranslation();
  const query = search.trim().toLowerCase();
  const matches = tools.filter(tool =>
    [tool.name, tool.description, t(`tools.personal.${tool.type}`)].some(text => text.toLowerCase().includes(query))
  );

  if (query && !matches.length && !hasOfficialMatches) return <>{children}</>;

  return <div className="my-tools">
    {(!query || matches.length > 0) && <section aria-label={t("tools.personal.custom")}>
      <h2>{t("tools.personal.custom")}</h2>
      {matches.length === 0 ? (
        <div className="personal-tools-empty">
          <Cable size={18} strokeWidth={1.7} aria-hidden="true" />
          <span>{t("tools.personal.empty")}</span>
        </div>
      ) : (
        <div className="plugin-marketplace-grid connection-catalog-grid">
          {matches.map(tool => {
            const Icon = tool.type === "api" ? Braces : Network;
            return <button key={tool.id} type="button" className="plugin-marketplace-row personal-tool-card"
              aria-label={t("tools.personal.editName", { name: tool.name })}
              onClick={event => onOpen(event.currentTarget, tool)}>
              <span className={`plugin-marketplace-icon personal-tool-icon--${tool.type}`}><Icon size={18} aria-hidden="true" /></span>
              <span className="plugin-marketplace-text">
                <span className="plugin-marketplace-name" title={tool.name}>{tool.name}</span>
                <span className="personal-tool-meta">{t(`tools.personal.${tool.type}`)}</span>
              </span>
            </button>;
          })}
        </div>
      )}
    </section>}
    {(!query || hasOfficialMatches) && <section aria-label={t("tools.personal.official")}>
      <h2>{t("tools.personal.official")}</h2>
      {children}
    </section>}
  </div>;
}

interface EditorProps {
  tool?: PersonalTool;
  onClose(): void;
  onSave(tool: PersonalToolInput): Promise<void>;
  onRemove(tool: PersonalTool): Promise<void>;
}

function PersonalToolEditor({ tool, onClose, onSave, onRemove }: EditorProps) {
  const { t } = useTranslation();
  const id = useId();
  const [type, setType] = useState<PersonalTool["type"]>(tool?.type ?? "api");
  const [name, setName] = useState(tool?.name ?? "");
  const [urls, setUrls] = useState({ api: "", mcp: "", ...(tool && { [tool.type]: tool.url }) });
  const [method, setMethod] = useState<string>(tool?.method ?? "GET");
  const [auth, setAuth] = useState<string>(tool?.auth ?? "none");
  const [description, setDescription] = useState(tool?.description ?? "");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [urlTouched, setUrlTouched] = useState(false);
  const api = type === "api";
  const url = urls[type].trim();
  const valid = validPersonalToolEndpoint(url);
  const showError = urlTouched && !!url && !valid;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const username = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const canSave = !!name.trim() && valid && !pending;

  async function submit(action: () => Promise<void>) {
    if (pending) return;
    setError("");
    setPending(true);
    try {
      await action();
    } catch {
      setError(t("tools.personal.writeFailed"));
      setPending(false);
    }
  }

  if (confirmRemove && tool) {
    return <ConfirmDialog open className="personal-tool-confirm" title={t("tools.personal.removeTitle")}
      message={t("tools.personal.removeMessage", { name: tool.name })}
      closeLabel={t("common.close")} cancelLabel={t("tools.personal.cancel")}
      confirmLabel={t("common.remove")} confirmVariant="danger"
      error={error} confirmDisabled={pending}
      onCancel={() => { if (!pending) { setConfirmRemove(false); setError(""); } }}
      onConfirm={() => void submit(() => onRemove(tool))} />;
  }

  return <Modal open title={t(tool ? "tools.personal.edit" : "tools.personal.add")}
    onClose={() => { if (!pending) onClose(); }} closeDisabled={pending}
    closeLabel={t("common.close")} closeContent={<X size={18} aria-hidden="true" />}
    className="personal-tool-modal" backdropClassName="personal-tool-backdrop"
    subtitle={t("tools.personal.subtitle")}
    footer={<>
      {tool && <Button type="button" className="personal-tool-remove" variant="ghost"
        disabled={pending} onClick={() => { setConfirmRemove(true); setError(""); }}>{t("common.remove")}</Button>}
      <Button type="button" disabled={pending} onClick={onClose}>{t("tools.personal.cancel")}</Button>
      <Button type="submit" form={id} variant="primary" disabled={!canSave}>
        {t(tool ? "common.save" : "tools.personal.add")}
      </Button>
    </>}>
    <form className="personal-tool-form" id={id} autoComplete="off" noValidate onSubmit={event => {
      event.preventDefault();
      if (!canSave) return;
      const password = secret.current?.value;
      const user = username.current?.value.trim();
      const reuse = tool && tool.auth === auth && tool.url === url && tool.type === type && !user && !password;
      if (auth !== "none" && !reuse && (!password || (auth === "password" && !user))) {
        setError(t("tools.personal.credentialsRequired"));
        return;
      }
      void submit(() => onSave({
        type, name: name.trim(), url, description: description.trim(),
        method: method as PersonalTool["method"], auth: auth as PersonalTool["auth"],
        credentials: password ? { secret: password, username: user } : undefined
      }));
    }}>
      <fieldset className="personal-tool-types">
        <legend className="sr-only">{t("tools.personal.type")}</legend>
        {(["api", "mcp"] as const).map(value => {
          const Icon = value === "api" ? Braces : Network;
          return <label key={value}>
            <input type="radio" name={`${id}-type`} value={value} checked={type === value}
              onChange={() => { setType(value); setUrlTouched(false); }} />
            <span><Icon size={16} aria-hidden="true" />{t(`tools.personal.${value}`)}</span>
          </label>;
        })}
      </fieldset>
      <label className="personal-tool-field">{t("tools.personal.name")}
        <input required value={name} placeholder={t(api ? "tools.personal.apiName" : "tools.personal.mcpName")}
          onChange={event => setName(event.target.value)} />
      </label>
      <div className="personal-tool-field">
        <label htmlFor={`${id}-url`}>{t(api ? "tools.personal.url" : "tools.personal.mcpUrl")}</label>
        <div className="personal-tool-endpoint">
          {api && <Select ariaLabel={t("tools.personal.method")} value={method} onValueChange={setMethod}
            className="select-control--subtle personal-tool-method"
            options={["GET", "POST", "PUT", "DELETE"].map(value => ({ value, label: value }))} />}
          <input required type="url" id={`${id}-url`} spellCheck={false} value={urls[type]}
            placeholder={api ? "https://api.example.com/v1/search" : "https://mcp.example.com/mcp"}
            onBlur={() => setUrlTouched(true)} aria-invalid={showError}
            aria-describedby={showError ? `${id}-error` : undefined}
            onChange={event => setUrls({ ...urls, [type]: event.target.value })} />
        </div>
        {(showError || error) && <span id={`${id}-error`} role="alert">{showError ? t("tools.personal.urlError") : error}</span>}
      </div>
      <Select label={t("tools.personal.auth")} value={auth} onValueChange={setAuth} placement="top"
        className="select-control--subtle personal-tool-auth" options={[
          { value: "none", label: t("tools.personal.none") },
          { value: "key", label: "API Key" },
          { value: "bearer", label: "Bearer Token" },
          { value: "password", label: t("tools.personal.accountPassword") }
        ]} />
      {auth !== "none" && <div key={type + auth} className="personal-tool-credentials">
        {auth === "password" && <label className="personal-tool-field">
          {t("tools.personal.username")}<input ref={username} autoComplete="off" />
        </label>}
        <label className="personal-tool-field">
          {auth === "key" ? "API Key" : auth === "bearer" ? "Bearer Token" : t("tools.personal.password")}
          <input ref={secret} type="password" autoComplete="new-password" />
        </label>
      </div>}
      <label className="personal-tool-field">
        <span>{t("tools.personal.description")}<span className="personal-tool-optional">{t("tools.personal.optional")}</span></span>
        <input placeholder={t("tools.personal.describe")} value={description} onChange={event => setDescription(event.target.value)} />
      </label>
    </form>
  </Modal>;
}
