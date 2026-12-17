import type { ScheduledTask, ScheduledTaskMutation } from "@memmy/local-api-contracts";
import { X } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { Button } from "../../components/button.js";
import { Modal } from "../../components/modal.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { frequencies, readScheduleForm, scheduleFields, units, type Frequency, type Unit } from "./schedule.js";

interface EditorProps {
  task: ScheduledTask | null;
  saving: boolean;
  error: string | null;
  onSave: (input: ScheduledTaskMutation) => void;
  onClose: () => void;
}

export function ScheduledTaskEditor({ task, saving, error, onSave, onClose }: EditorProps) {
  const { t, language } = useTranslation();
  const [initial] = useState(() => scheduleFields(task?.schedule));
  const [frequency, setFrequency] = useState<Frequency>(initial.frequency);
  const [invalid, setInvalid] = useState(false);
  const formId = useId();
  const input = useRef<HTMLInputElement>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name")).trim();
    const message = String(data.get("message")).trim();
    const schedule = readScheduleForm(data);
    if (schedule.kind === "at" && !Number.isFinite(schedule.atMs)) {
      setInvalid(true);
      return;
    }
    // Keep the original interval deadline and exact timestamp when only the text changed.
    const next = scheduleFields(schedule);
    const changed = !task?.schedule || (Object.keys(initial) as (keyof typeof initial)[])
      .some(key => initial[key] !== next[key]);
    if (changed && schedule.kind === "at" && !(schedule.atMs > Date.now())) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (task) {
      onSave({ action: "update", id: task.id, updatedAtMs: task.updatedAtMs, name, message,
        ...(changed ? { schedule } : {}) });
    } else {
      onSave({ action: "create", name, message, schedule, language });
    }
  }

  return (
    <Modal open title={task ? t("schedule.editTitle") : t("schedule.create")} className="scheduled-editor"
      initialFocusRef={input} onClose={onClose} closeDisabled={saving} closeLabel={t("common.close")}
      closeContent={<X size={16} />} footer={<>
        <Button disabled={saving} onClick={onClose}>{t("schedule.cancel")}</Button>
        <Button variant="primary" type="submit" form={formId} disabled={saving}>{t("common.save")}</Button>
      </>}>
      <form id={formId} onSubmit={submit} onChange={() => setInvalid(false)}>
        <fieldset disabled={saving}>
          <label>{t("schedule.name")}
            <input ref={input} name="name" required maxLength={200} pattern=".*\S.*"
              defaultValue={task?.name} placeholder={t("schedule.example")} />
          </label>
          <label>{t("schedule.message")}
            <textarea name="message" rows={4} required maxLength={100000} defaultValue={task?.message}
              placeholder={t("schedule.prompt")} />
          </label>
          <label>{t("schedule.frequency")}
            <select name="frequency" value={frequency} onChange={event => setFrequency(event.target.value as Frequency)}>
              {frequencies.map(key => <option key={key} value={key}>{t(`schedule.${key}`)}</option>)}
            </select>
          </label>
          {frequency === "once" ? <>
            <label>{t("schedule.date")}
              <input name="at" required type="datetime-local" step={1} defaultValue={initial.at} />
            </label>
            <small>{t("schedule.autoRemove")}</small>
          </> : frequency === "interval" ? (
            <div className="scheduled-editor__pair">
              <label>{t("schedule.every")}
                <input name="amount" required type="number" min={1} step={1} defaultValue={initial.amount} />
              </label>
              <label>{t("schedule.units")}
                <select name="unit" defaultValue={initial.unit}>
                  {(Object.keys(units) as Unit[]).map(key => <option key={key} value={key}>{t(`schedule.${key}`)}</option>)}
                </select>
              </label>
            </div>
          ) : <>
            <div className="scheduled-editor__pair">
              {frequency === "custom"
                ? <label>{t("schedule.cron")}<input name="expr" required maxLength={256} defaultValue={initial.expr} /></label>
                : <label>{t("schedule.time")}<input name="time" type="time" required defaultValue={initial.time} /></label>}
              <label>{t("schedule.timezone")}<input name="tz" required defaultValue={initial.tz} /></label>
            </div>
            {frequency === "custom" && <small>{t("schedule.cronHint")}</small>}
          </>}
          {!task && <small>{t("schedule.delivery")}</small>}
          {task && !task.enabled && <small>{t("schedule.pausedHint")}</small>}
        </fieldset>
      </form>
      {(invalid || error) && <div className="scheduled-error" role="alert">{invalid ? t("schedule.expired") : error}</div>}
    </Modal>
  );
}
