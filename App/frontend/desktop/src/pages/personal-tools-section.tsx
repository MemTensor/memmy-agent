import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Braces, Cable, Network, X } from "lucide-react";
import { Button } from "../components/button.js";
import { ConfirmDialog } from "../components/confirm-dialog.js";
import { Modal } from "../components/modal.js";
import { Select } from "../components/Select.js";
import { useTranslation } from "../i18n/use-translation.js";
import "./personal-tools-section.css";

type ToolType = "api" | "mcp";

// Page-local preview only. Credentials never enter the draft or any storage.
export interface ToolDraft {
  id: string;
  type: ToolType;
  name: string;
  url: string;
  method: string;
  auth: string;
  description: string;
}

type Editor = { mode: "add" } | { mode: "edit"; tool: ToolDraft };

export function usePersonalTools(onSaved: () => void, initialDrafts: ToolDraft[] = []) {
  const [tools, setTools] = useState(initialDrafts);
  const [editor, setEditor] = useState<Editor | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const addButton = useRef<HTMLButtonElement | null>(null);

  const open = useCallback((button: HTMLButtonElement, tool?: ToolDraft) => {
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

  function save(tool: ToolDraft) {
    setTools(current => editor?.mode === "add" ? [tool, ...current] :
      current.map(item => item.id === tool.id ? tool : item));
    onSaved();
    close();
  }

  const modal = editor && createPortal(
    <PersonalToolEditor tool={editor.mode === "edit" ? editor.tool : undefined} onClose={close}
      onSave={save} onRemove={tool => {
        setTools(current => current.filter(item => item.id !== tool.id));
        close();
      }} />,
    document.body
  );

  return { tools, open, addButton, modal };
}

interface MyToolsProps {
  tools: ToolDraft[];
  search: string;
  hasOfficialMatches: boolean;
  onOpen: (button: HTMLButtonElement, tool: ToolDraft) => void;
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

function validEndpoint(value: string) {
  try {
    if (!/^https?:\/\//i.test(value)) return false;
    const endpoint = new URL(value);
    return !endpoint.username && !endpoint.password;
  } catch {
    return false;
  }
}

interface EditorProps {
  tool?: ToolDraft;
  onClose(): void;
  onSave(tool: ToolDraft): void;
  onRemove(tool: ToolDraft): void;
}

function PersonalToolEditor({ tool, onClose, onSave, onRemove }: EditorProps) {
  const { t } = useTranslation();
  const id = useId();
  const [type, setType] = useState<ToolType>(tool?.type ?? "api");
  const [name, setName] = useState(tool?.name ?? "");
  const [urls, setUrls] = useState({ api: "", mcp: "", ...(tool && { [tool.type]: tool.url }) });
  const [method, setMethod] = useState(tool?.method ?? "GET");
  const [auth, setAuth] = useState(tool?.auth ?? "none");
  const [description, setDescription] = useState(tool?.description ?? "");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [urlTouched, setUrlTouched] = useState(false);
  const api = type === "api";
  const url = urls[type].trim();
  const valid = validEndpoint(url);
  const showError = urlTouched && !!url && !valid;
  const canSave = !!name.trim() && valid;

  if (confirmRemove && tool) {
    return <ConfirmDialog open className="personal-tool-confirm" title={t("tools.personal.removeTitle")}
      message={t("tools.personal.removeMessage", { name: tool.name })}
      closeLabel={t("common.close")} cancelLabel={t("tools.personal.cancel")}
      confirmLabel={t("common.remove")} confirmVariant="danger"
      onCancel={() => setConfirmRemove(false)} onConfirm={() => onRemove(tool)} />;
  }

  return <Modal open title={t(tool ? "tools.personal.edit" : "tools.personal.add")} onClose={onClose}
    closeLabel={t("common.close")} closeContent={<X size={18} aria-hidden="true" />}
    className="personal-tool-modal" backdropClassName="personal-tool-backdrop"
    subtitle={t("tools.personal.subtitle")}
    footer={<>
      {tool && <Button type="button" className="personal-tool-remove" variant="ghost"
        onClick={() => setConfirmRemove(true)}>{t("common.remove")}</Button>}
      <Button type="button" onClick={onClose}>{t("tools.personal.cancel")}</Button>
      <Button type="submit" form={id} variant="primary" disabled={!canSave}>
        {t(tool ? "common.save" : "tools.personal.add")}
      </Button>
    </>}>
    <form className="personal-tool-form" id={id} autoComplete="off" noValidate onSubmit={event => {
      event.preventDefault();
      if (canSave) onSave({ id: tool?.id ?? crypto.randomUUID(), type, name: name.trim(), url, method, auth, description: description.trim() });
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
        {showError && <span id={`${id}-error`} role="alert">{t("tools.personal.urlError")}</span>}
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
          {t("tools.personal.username")}<input autoComplete="off" />
        </label>}
        <label className="personal-tool-field">
          {auth === "key" ? "API Key" : auth === "bearer" ? "Bearer Token" : t("tools.personal.password")}
          <input type="password" autoComplete="new-password" />
        </label>
      </div>}
      <label className="personal-tool-field">
        <span>{t("tools.personal.description")}<span className="personal-tool-optional">{t("tools.personal.optional")}</span></span>
        <input placeholder={t("tools.personal.describe")} value={description} onChange={event => setDescription(event.target.value)} />
      </label>
    </form>
  </Modal>;
}
