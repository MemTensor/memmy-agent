import type { ModelConfigView, TextModelItemView } from "@memmy/local-api-contracts";
import { useTranslation } from "../i18n/use-translation.js";
import type { ModelWorkspaceMode } from "../state/model-workspace.js";
import { createModelWorkspace, getTaskModelCandidates, resolveThinkingConfigForModel } from "../state/model-workspace.js";
import { Tooltip } from "./tooltip.js";
import { Select, type SelectOption } from "./schedule-select.js";
import { AgentThinkingControl } from "./agent-thinking-control.js";

const SESSION_MODEL_AUTO = "auto";

export function engineAgentCandidates(
  catalog: ModelConfigView | null | undefined,
  mode: ModelWorkspaceMode,
  engineId: string | null | undefined
): TextModelItemView[] {
  if (!catalog || !engineId) return [];
  const assignment = catalog.modelAssignments[mode];
  const bound = assignment.agent;
  if (!bound?.candidates.length) return [];
  const presets = catalog.providers.flatMap((provider) => provider.models);
  const byId = new Map(presets.map((preset) => [preset.presetId, preset]));
  return bound.candidates.flatMap((presetId) => {
    const preset = byId.get(presetId);
    return preset && preset.available && preset.capabilities.includes("agent") ? [preset] : [];
  });
}

export interface AgentModelSelectorProps {
  mode: ModelWorkspaceMode;
  scopeKey: string;
  engineId: string | null;
  catalog: ModelConfigView | null;
  selectedPresetId: string | null;
  disabled: boolean;
  locked?: boolean;
  /** Why this chat cannot change model. Defaults to the generic session lock text. */
  lockedHint?: string;
  forceAuto?: boolean;
  /** Auto plus each admin-issued chat model. Sessions can change this for the next run. */
  includeAuto?: boolean;
  onSelect: (presetId: string) => void;
}

/** Engine-scoped model control. Auto is a session choice, not one of the catalog models. */
export function AgentModelSelector(props: AgentModelSelectorProps) {
  const { t } = useTranslation();
  const candidates = engineAgentCandidates(props.catalog, props.mode, props.engineId);
  const autoSelected = Boolean(props.includeAuto && props.selectedPresetId === SESSION_MODEL_AUTO);
  const selected = autoSelected
    ? null
    : candidates.find((preset) => preset.presetId === props.selectedPresetId)
      ?? (props.selectedPresetId
        ? props.catalog?.providers.flatMap((provider) => provider.models).find((preset) => preset.presetId === props.selectedPresetId) ?? null
        : null);
  const pickerDisabled = props.disabled || props.locked || !props.engineId || candidates.length === 0;
  // The saved model is no longer offered for this engine (the administrator replaced it) but others are: ask for a new choice and keep the picker usable.
  const selectionUnavailable = Boolean(props.selectedPresetId)
    && props.selectedPresetId !== SESSION_MODEL_AUTO
    && candidates.length > 0
    && !candidates.some((preset) => preset.presetId === props.selectedPresetId);
  const label = props.forceAuto || autoSelected
    ? t("home.modelSelector.auto")
    : selected ? modelLabel(selected) : t("home.modelSelector.empty");
  const hint = props.forceAuto
    ? t("home.modelSelector.autoHint")
    : props.locked
      ? props.lockedHint ?? t("home.modelSelector.locked")
      : autoSelected
        ? t("home.modelSelector.autoHint")
        : selectionUnavailable
          ? t("home.modelSelector.unavailable")
          : props.includeAuto && selected
            ? t("home.modelSelector.pinnedHint")
            : !props.engineId || candidates.length === 0
              ? t("home.modelSelector.engineUnbound")
              : t("home.modelSelector.autoHint");

  const workspace = createModelWorkspace(props.catalog);
  const thinkingConfig = resolveThinkingConfigForModel(workspace,
    getTaskModelCandidates(workspace, props.mode).find(item => item.id === selected?.presetId));
  const options: SelectOption[] = [
    ...(props.includeAuto ? [{ value: SESSION_MODEL_AUTO, label: t("home.modelSelector.auto") }] : []),
    ...candidates.map((preset) => ({
      value: preset.presetId,
      label: modelLabel(preset)
    }))
  ];
  // A session can retain its issued model after the administrator changes the catalog.
  if (selected && !candidates.some((preset) => preset.presetId === selected.presetId)) {
    options.push({
      value: selected.presetId,
      label: modelLabel(selected),
      disabled: true
    });
  }
  if (props.forceAuto && !options.some((option) => option.value === SESSION_MODEL_AUTO)) {
    options.unshift({ value: SESSION_MODEL_AUTO, label: t("home.modelSelector.auto") });
  }

  return (
    <div
      className="agent-model-selector"
      data-model-selector-scope={props.scopeKey}
      data-model-mode={props.mode}
      title={hint}
    >
      <Tooltip content={hint}>
        <span className="agent-model-selector__hint">
        <Select
          label={t("home.modelSelector.label")}
          labelClassName="sr-only"
          ariaLabel={`${t("home.modelSelector.label")}: ${label}`}
          value={props.forceAuto ? SESSION_MODEL_AUTO : props.selectedPresetId ?? ""}
          placeholder={label}
          options={options}
          onValueChange={props.onSelect}
          disabled={Boolean(pickerDisabled)}
          className="select-control--compact select-control--subtle agent-model-selector__control"
          buttonClassName={`agent-model-selector__button${props.locked ? " agent-model-selector__button--locked" : ""}${pickerDisabled ? " is-disabled" : ""}`}
          menuClassName="agent-model-selector__menu"
          optionAside={(option) => option.value === selected?.presetId && thinkingConfig
            ? <AgentThinkingControl scopeKey={props.scopeKey} thinkingConfig={thinkingConfig} disabled={props.disabled} />
            : null}
        />
        </span>
      </Tooltip>
    </div>
  );
}

function modelLabel(preset: TextModelItemView): string {
  return preset.model || preset.presetId;
}
