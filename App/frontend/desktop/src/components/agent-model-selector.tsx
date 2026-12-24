import { Settings2 } from "lucide-react";
import type { ModelProviderConfig } from "../api/config-client.js";
import { useTranslation } from "../i18n/use-translation.js";
import { agentActions, appActions } from "../state/app-actions.js";
import { useAppState } from "../state/app-state.js";
import {
  createModelWorkspace,
  getTaskModelCandidates,
  resolveModelSelection,
  resolveThinkingConfigForModel,
  type ModelWorkspaceMode
} from "../state/model-workspace.js";
import {
  settingsTabHash
} from "../pages/settings-nav.js";
import { AgentThinkingControl } from "./agent-thinking-control.js";
import { ModelProviderLogo } from "./model-provider-logo.js";
import { Select, type SelectOption } from "./Select.js";

export interface AgentModelSelectorProps {
  mode: ModelWorkspaceMode;
  scopeKey: string;
  disabled: boolean;
  seedConfig?: ModelProviderConfig | null;
  /**
   * Called when the user explicitly picks a model, so the caller can persist it as the
   * mode default (remembered for new chats after restart). The per-chat selection is
   * still tracked separately in Agent state.
   */
  onOpenModelSettings?: () => void;
  onDefaultModelSelected?: (candidateId: string) => void;
  /** When set, the selector stays on the official model and cannot be opened. */
  locked?: boolean;
  lockReason?: string;
  forcedPresetId?: string | null;
  /** Opens the model list when this number changes, e.g. from the slash menu. */
  openSignal?: number;
}

/** Per-chat catalog preset picker. Selection lives in Agent state, never browser storage. */
export function AgentModelSelector(props: AgentModelSelectorProps) {
  const { t } = useTranslation();
  const { state, dispatch } = useAppState();
  const workspace = createModelWorkspace(props.seedConfig ?? state.modelConfig);
  const candidates = getTaskModelCandidates(workspace, props.mode);
  const committedSelection = state.agent.committedModelSelectionByScope[props.scopeKey];
  const pendingPreset = state.agent.pendingPresetByScope[props.scopeKey];
  const selectedPreset = props.forcedPresetId
    ?? pendingPreset
    ?? committedSelection?.presetId
    ?? null;
  const resolved = resolveModelSelection(workspace, props.mode, selectedPreset, {
    allowUnassignedSelected: pendingPreset == null && !props.forcedPresetId && Boolean(committedSelection)
  });
  const hasNoModels = candidates.length === 0 && !resolved.candidate;
  const locked = Boolean(props.locked);
  const lockReason = props.lockReason ?? t("home.modelSelector.pluginLocked");

  const optionForCandidate = (candidate: (typeof candidates)[number]): SelectOption => ({
        value: candidate.id,
        label: candidate.source === "platform" ? t("home.modelSelector.platformAgent") : candidate.model,
        selectedLabel: candidate.source === "platform" ? t("home.modelSelector.platformAgent") : candidate.model,
        groupLabel: candidate.source === "platform"
          ? t("home.modelSelector.platformGroup")
          : t("home.modelSelector.byokGroup"),
        icon: <ModelProviderIcon source={candidate.source} provider={candidate.provider} />
  });
  const options: SelectOption[] = candidates.map(optionForCandidate);
  const resolvedCandidate = resolved.candidate;
  if (resolvedCandidate && !candidates.some((candidate) => candidate.id === resolvedCandidate.id)) {
    options.push(optionForCandidate(resolvedCandidate));
  }
  if (resolved.unavailable && resolved.candidateId) {
    const unavailableModel = committedSelection?.model ?? resolved.previousModel ?? t("home.modelSelector.unavailableOption");
    const unavailableOption: SelectOption = {
      value: resolved.candidateId,
      label: unavailableModel,
      selectedLabel: unavailableModel,
      groupLabel: t("home.modelSelector.byokGroup"),
      icon: committedSelection?.provider || resolved.previousProvider
        ? <ModelProviderIcon
            source={committedSelection?.source === "account" ? "platform" : "byok"}
            provider={committedSelection?.provider ?? resolved.previousProvider!}
          />
        : undefined,
      disabled: true
    };
    const firstCustomIndex = candidates.findIndex((candidate) => candidate.source === "byok");
    options.splice(firstCustomIndex >= 0 ? firstCustomIndex : options.length, 0, unavailableOption);
  }
  if (!options.length) {
    options.push({
      value: "__no_models__",
      label: t("home.modelSelector.emptyOption"),
      disabled: true
    });
  }

  function selectModel(candidateId: string) {
    if (props.forcedPresetId === undefined) dispatch(agentActions.pendingModelPresetUpdated(props.scopeKey, candidateId));
    props.onDefaultModelSelected?.(candidateId);
  }

  function openCustomModelSettings() {
    if (typeof window !== "undefined") {
      const nextUrl = `${window.location.pathname}${window.location.search}${settingsTabHash("model")}`;
      window.history.replaceState(window.history.state, "", nextUrl);
    }
    dispatch(appActions.navigate("/settings"));
  }

  const thinkingConfig = resolveThinkingConfigForModel(workspace, resolved.candidate);

  return (
    <div
      className={`agent-model-selector${locked ? " agent-model-selector--locked" : ""}`}
      data-model-selector-scope={props.scopeKey}
      title={locked ? lockReason : undefined}
    >
      <Select
        label={t("home.modelSelector.label")}
        labelClassName="sr-only"
        value={resolved.candidateId ?? ""}
        placeholder={hasNoModels && !resolved.unavailable
          ? t("home.modelSelector.emptyState")
          : t("home.modelSelector.empty")}
        options={options}
        onValueChange={selectModel}
        openSignal={props.openSignal}
        disabled={props.disabled || locked}
        title={locked ? lockReason : undefined}
        className="select-control--compact select-control--subtle agent-model-selector__control"
        buttonClassName="agent-model-selector__button"
        menuClassName="agent-model-selector__menu"
        optionAside={(option) => (
          option.value === resolved.candidateId && thinkingConfig
            ? <AgentThinkingControl
                scopeKey={props.scopeKey}
                thinkingConfig={thinkingConfig}
                disabled={props.disabled}
              />
            : null
        )}
        menuFooter={locked ? undefined : ({ close }) => (
          <div className="agent-model-selector__footer">
            <button
              type="button"
              className="agent-model-selector__configure"
              onClick={() => {
                close();
                props.onOpenModelSettings?.();
                openCustomModelSettings();
              }}
            >
              <Settings2 size={13} aria-hidden="true" />
              {t("home.modelSelector.configureCustom")}
            </button>
          </div>
        )}
      />
    </div>
  );
}

function ModelProviderIcon(props: { source: "platform" | "byok"; provider: string }) {
  if (props.source === "platform") {
    return <ModelProviderLogo provider="memmy" className="agent-model-selector__provider-logo" size={15} />;
  }
  return <ModelProviderLogo provider={props.provider} className="agent-model-selector__provider-logo" size={15} />;
}
