import { creditApplicationCopy } from "../i18n/messages.js";
import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { CreditApplicationRoles, CreditApplicationUseCases, CreditApplicationFrequencies, CreditsApplicationRequestSchema, type CreditsApplicationRequest } from "@memmy/local-api-contracts";
import { Modal } from "../components/modal.js";
import { Button } from "../components/button.js";
import { useOptionalApiClients } from "../app/providers.js";
import { useTranslation } from "../i18n/use-translation.js";
import styles from "./credit-application-modal.module.css";

type Answers = CreditsApplicationRequest["answers"];
type Field = Exclude<keyof Answers, "additionalContact">;
const orders: Record<CreditsApplicationRequest["formType"], Field[]> = {
  CN_ZH: ["usageFrequency", "useCases", "upgradeReason", "organization", "role"],
  CN_EN: ["role", "useCases", "organization", "usageFrequency", "upgradeReason"],
  INTL_ZH: ["upgradeReason", "useCases", "usageFrequency", "organization", "role"],
  INTL_EN: ["upgradeReason", "useCases", "role", "organization", "usageFrequency"]
};

export function CreditApplicationModal({ formType, live, onClose, onSuccess }: {
  formType: CreditsApplicationRequest["formType"]; live: boolean; onClose: () => void; onSuccess: () => void;
}) {
  const { language } = useTranslation();
  const words = creditApplicationCopy[language];
  const { clients } = useOptionalApiClients();
  const [answers, setAnswers] = useState<Answers>({ organization: "", role: "", useCases: [], upgradeReason: "", usageFrequency: "", additionalContact: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<{ fingerprint: string; id: string } | null>(null);
  const submitting = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const overflow = document.body.style.overflow;
    const previous = document.activeElement;
    document.body.style.overflow = "hidden";
    return () => { alive.current = false; document.body.style.overflow = overflow; if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const close = () => { if (!submitting.current) onClose(); };
  async function submit() {
    if (submitting.current) return;
    if (!live || !clients?.credits) { setError(words.preview); return; }
    const fingerprint = JSON.stringify({ formType, answers });
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, id: crypto.randomUUID() };
    const parsed = CreditsApplicationRequestSchema.safeParse({ requestId: pending.current.id, formType, formVersion: "v1", answers });
    if (!parsed.success) { setError(words.required); return; }
    submitting.current = true; setBusy(true); setError(null);
    try {
      const result = await clients.credits.submitApplication(parsed.data);
      if (!alive.current) return;
      if (result.status !== "APPROVED" || result.plan !== "PRO") throw new Error(words.error);
      onSuccess();
    } catch (error) {
      if (alive.current) setError(error instanceof Error ? error.message : words.error);
    } finally { submitting.current = false; if (alive.current) setBusy(false); }
  }
  const requiredFields: Field[] = ["organization", "useCases", "upgradeReason"];
  return createPortal(<Modal open title={formType.startsWith("INTL") ? words.intlTitle : words.title} subtitle={words.intro}
    closeLabel={words.close} closeDisabled={busy} onClose={close} className={styles.modal} bodyClassName={styles.body}>
    <form onSubmit={event => { event.preventDefault(); void submit(); }} aria-busy={busy}>
      {orders[formType].map((field, index) => {
        const required = requiredFields.includes(field);
        const options = field === "role" ? CreditApplicationRoles : field === "usageFrequency" ? CreditApplicationFrequencies : field === "useCases" ? CreditApplicationUseCases : null;
        const labels = field === "role" ? words.roles : field === "usageFrequency" ? words.frequencies : words.cases;
        const heading = <><span className={styles.number}>{String(index + 1).padStart(2, "0")}</span>{words[field]}{required && <span className={styles.required} aria-hidden="true"> *</span>}</>;
        const note = words[`${field}Note`];
        if (options) return <fieldset key={field} className={styles.question} disabled={busy} aria-required={required} aria-describedby={`upgrade-${field}-note`}>
          <legend>{heading}</legend><p id={`upgrade-${field}-note`}>{note}</p>
          <div className={styles.options}>{options.map((value, optionIndex) => <label key={value} className={styles.option}>
            <input type={field === "useCases" ? "checkbox" : "radio"} name={field} value={value}
              checked={field === "useCases" ? answers.useCases.includes(value as Answers["useCases"][number]) : answers[field] === value}
              onChange={event => setAnswers(current => field === "useCases" ? { ...current, useCases: event.target.checked ? [...current.useCases, value as Answers["useCases"][number]] : current.useCases.filter(item => item !== value) } : { ...current, [field]: value })} />{labels[optionIndex]}
          </label>)}</div>
        </fieldset>;
        return <div key={field} className={styles.question}>
          <label htmlFor={`upgrade-${field}`}>{heading}</label><p id={`upgrade-${field}-note`}>{note}</p>
          {field === "upgradeReason" ? <textarea id={`upgrade-${field}`} aria-describedby={`upgrade-${field}-note`} value={answers[field]} required rows={6} maxLength={4000} disabled={busy} placeholder={words.placeholder} onChange={event => setAnswers(current => ({ ...current, upgradeReason: event.target.value }))} />
            : <input id={`upgrade-${field}`} aria-describedby={`upgrade-${field}-note`} value={answers[field]} required={required} maxLength={200} disabled={busy} placeholder={words.placeholder} onChange={event => setAnswers(current => ({ ...current, [field]: event.target.value }))} />}
        </div>;
      })}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}><Button type="submit" variant="primary" disabled={busy}>{busy ? words.submitting : words.submit}</Button></div>
    </form>
  </Modal>, document.body);
}
