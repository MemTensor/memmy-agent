import { useId, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "../components/button.js";
import { Modal } from "../components/modal.js";
import { SearchField } from "../components/search-field.js";
import { useTranslation } from "../i18n/use-translation.js";
import "./personal-tools-section.css";

export function PersonalToolsSection() {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const close = () => {
    setAdding(false);
    addButton.current?.focus();
  };

  return <section className="personal-tools" aria-label={t("tools.hubPersonalTab")}>
    <div className="personal-tools-toolbar">
      <SearchField label={t("tools.personal.search")} value={search} onChange={setSearch} />
      <div className="personal-tools-categories" role="group" aria-label={t("tools.personal.category")}>
        {(["all", "enterprise", "external", "mcp"] as const).map((item) =>
          <button key={item} type="button" aria-pressed={category === item}
            onClick={() => setCategory(item)}>{t(`tools.personal.${item}`)} (0)</button>
        )}
      </div>
    </div>
    <h2 className="personal-tools-heading">{t("tools.personal.custom")}</h2>
    <button ref={addButton} type="button" className="personal-tools-add" onClick={() => setAdding(true)}>
      <Plus size={20} aria-hidden="true" />{t("tools.personal.add")}
    </button>
    <div className="personal-tools-empty">{t("tools.personal.empty")}</div>
    {adding && <AddPersonalToolModal onClose={close} />}
  </section>;
}

function AddPersonalToolModal({ onClose }: { onClose(): void }) {
  const { t } = useTranslation();
  const [type, setType] = useState("api");
  const [method, setMethod] = useState("GET");
  const [auth, setAuth] = useState("none");

  return <Modal open title={t("tools.personal.add")} onClose={onClose} showCloseButton={false}
    className="personal-tool-modal" headerIcon={<Plus size={20} aria-hidden="true" />}
    subtitle={t("tools.personal.subtitle")}
    footer={<>
      <Button type="button" size="sm" onClick={onClose}>{t("tools.personal.cancel")}</Button>
      <Button type="button" size="sm" variant="primary" disabled title={t("tools.personal.unavailable")}>
        {t("tools.personal.enable")}
      </Button>
    </>}>
    <div className="personal-tool-form">
      <div className="personal-tool-form-row">
        <SegmentedField label={t("tools.personal.type")} value={type} onChange={setType}
          options={[{ value: "api", label: t("tools.personal.api") }, { value: "mcp", label: "MCP Server" }]} />
        <label className="personal-tool-field">{t("tools.personal.name")}
          <input placeholder={t("tools.personal.namePlaceholder")} />
        </label>
      </div>
      <label className="personal-tool-field">{t("tools.personal.description")}
        <input />
      </label>
      <label className="personal-tool-field">{t("tools.personal.url")}
        <input type="url" placeholder={type === "mcp" ? "https://mcp.example.com/mcp" : "https://api.example.com/v1"} />
      </label>
      {type === "api" && <SegmentedField label={t("tools.personal.method")} value={method} onChange={setMethod}
        options={["GET", "POST", "PUT", "DELETE"].map((value) => ({ value, label: value }))} />}
      <SegmentedField label={t("tools.personal.auth")} value={auth} onChange={setAuth}
        options={[
          { value: "none", label: t("tools.personal.none") },
          { value: "key", label: "API Key" },
          { value: "bearer", label: "Bearer" },
          { value: "password", label: t("tools.personal.accountPassword") }
        ]} />
      {(auth === "key" || auth === "bearer") && <label className="personal-tool-field">
        {auth === "key" ? "API Key" : "Bearer Token"}<input key={auth} type="password" autoComplete="off" />
      </label>}
      {auth === "password" && <div className="personal-tool-form-row">
        <label className="personal-tool-field">{t("tools.personal.username")}<input autoComplete="off" /></label>
        <label className="personal-tool-field">{t("tools.personal.password")}<input type="password" autoComplete="off" /></label>
      </div>}
    </div>
  </Modal>;
}

function SegmentedField({ label, options, value, onChange }: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  onChange(value: string): void;
}) {
  const name = useId();
  return <fieldset className="personal-tool-field personal-tool-segmented-field">
    <legend>{label}</legend>
    <div className="personal-tool-segments">
      {options.map((option) => <label key={option.value}>
        <input type="radio" name={name} value={option.value} checked={value === option.value}
          onChange={() => onChange(option.value)} />
        <span>{option.label}</span>
      </label>)}
    </div>
  </fieldset>;
}
