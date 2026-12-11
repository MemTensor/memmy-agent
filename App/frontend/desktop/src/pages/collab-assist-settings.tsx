/**
 * The "receive assist requests" row in the collaboration group of project settings.
 *
 * Her own "receive assist requests" switch in this project, on by default when joining: while it is on, other
 * members can ask the agent on her computer to run tasks, and she can turn it off here at any time. The explanation
 * sits behind the question mark. When it is on and time-limited grants are still valid, they are listed below this
 * row: time remaining, which agent executes, with options to switch agent or end early; with no grant nothing more
 * is written. Turning it off ends her time-limited grants in this project in the cloud, and pending requests
 * close with "<name> turned off receiving assist requests".
 * Count limits are not a setting: one at a time and at most 30 minutes per run are built into the product and
 * explained in the assist request dialog.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Loader2, LifeBuoy } from "lucide-react";
import { InfoHint } from "./collab-info-hint.js";
import type { AssistAgent, AssistGrant, CollabClient } from "../api/collab-client.js";
import { markCollabProjectAssistReceiving } from "../app/collab-projects-store.js";
import { useTranslation } from "../i18n/use-translation.js";
import { agentSourceLogoUrl } from "./agent-source-logos.js";
import { assistAgentName, grantRemaining } from "./collab-assist-view.js";
import frame from "./collab-page.module.css";

/** Time remaining refreshes every 30 seconds: the list shows whole minutes such as "42 minutes left". */
const REMAINING_TICK_MS = 30_000;

/** The member assist group in project settings: the receive switch, with time-limited grants listed while it is on. */
export function CollabAssistProjectSettings(props: {
  client: CollabClient | null;
  projectId: string;
  /**
   * Tell the parent when the switch is turned on or off: the guide closes settings right after it is turned on and
   * waits for the demo member's request.
   */
  onEnabledChange?: (enabled: boolean) => void;
  /** Guide demo in progress: the switch gets an anchor so the scrim outline lands on it. */
  demoAnchor?: boolean;
  /**
   * The guide is on this row: the switch is shown but cannot be toggled.
   *
   * Receiving assist is now on by default, and this guide step only explains that it is on and can be turned off
   * at any time; letting someone turn it off mid-guide would leave the next step, waiting for the demo member's
   * request, waiting forever.
   */
  locked?: boolean;
  /**
   * Draw this value first when opening: the "do I receive assist requests" flag carried by the cloud project list.
   *
   * Opening project settings has only this ready-made state. Without it the switch would paint as off and flip to
   * on once the cloud read lands — a visible flicker, and a moment of being wrong.
   */
  initialEnabled?: boolean | null;
}) {
  const { t } = useTranslation();
  const { client, projectId } = props;
  const [enabled, setEnabled] = useState<boolean | null>(() => props.initialEnabled ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * Which project the on-screen value belongs to: reset to "not read yet" on project switch, kept within the same
   * project.
   */
  const shownFor = useRef<string>(projectId);
  /**
   * The latest initial value: a list refresh brings in a new object, and the effect should not re-read the cloud
   * because of it.
   */
  const initialEnabled = useRef(props.initialEnabled);
  initialEnabled.current = props.initialEnabled;
  /** Read sequence number: an older read that lands after a toggle must not flip the switch back. */
  const readSeq = useRef(0);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    // On project switch paint the state from the list first and leave it alone within the same project: a switch just
    // toggled must not flip back because of a re-read.
    if (shownFor.current !== projectId) {
      shownFor.current = projectId;
      setEnabled(initialEnabled.current ?? null);
    }
    setError(null);
    const seq = ++readSeq.current;
    // On a failed read (including older local interfaces) show off and note that it was not read; if a state is
    // already shown, keep it rather than flipping on one failure.
    void (async () => {
      try {
        const view = await client.assistReceiving(projectId);
        if (!cancelled && readSeq.current === seq) {
          setEnabled(view.enabled);
          markCollabProjectAssistReceiving(projectId, view.enabled);
        }
      } catch {
        if (!cancelled) {
          setEnabled((current) => current ?? false);
          setError(t("settings.assist.failed"));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, projectId, t]);

  async function toggle(next: boolean) {
    if (!client || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await client.setAssistReceiving(projectId, next);
      setEnabled(saved.enabled);
      // The read issued before the toggle is stale: its value must not overwrite this write.
      readSeq.current += 1;
      // Write back to the project list copy so the next project settings open paints from it without another cloud
      // read.
      markCollabProjectAssistReceiving(projectId, saved.enabled);
      props.onEnabledChange?.(saved.enabled);
    } catch {
      setError(t("collab.settings.assist.saveFailed"));
    } finally {
      setBusy(false);
    }
  }

  const on = enabled === true;
  /** The real state is unknown: draw a spinner instead of painting off. */
  const reading = enabled === null;
  // This row lives in the collaboration group of project settings, which provides the frame.
  return (
    <div className={frame.settingsAssist} data-collab-assist-settings="">
      {/* Clicking anywhere on the row toggles it, the question mark aside; the switch ignores clicks itself so it
          cannot toggle twice */}
      <div
        className={`${frame.settingsRow} ${frame.settingsRowAction}`}
        onClick={() => {
          if (props.locked === true) return;
          if (!busy && client && enabled !== null) void toggle(!on);
        }}
      >
        <LifeBuoy size={16} aria-hidden="true" className={frame.settingsRowIcon} />
        <span className={frame.settingsRowLabel}>{t("collab.settings.assist.title")}</span>
        <span className={frame.settingsRowHint} onClick={(event) => event.stopPropagation()}>
          <InfoHint
            placement="above"
            label={t("collab.settings.assist.helpLabel")}
            text={t("collab.settings.assist.desc")}
          />
        </span>
        <span className={frame.settingsRowControl}>
          {busy || reading ? <Loader2 size={13} className={frame.settingsSpinner} aria-hidden="true" /> : null}
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-busy={reading || busy}
            aria-label={t("collab.settings.assist.title")}
            data-demo-guide={props.demoAnchor ? "settings-assist-switch" : undefined}
            disabled={busy || !client || enabled === null || props.locked === true}
            className={`${frame.settingsSwitch}${on ? ` ${frame.settingsSwitchOn}` : ""}`}
          />
        </span>
      </div>
      {on ? <CollabAssistGrants client={client} projectId={projectId} /> : null}
      {error ? <div className={frame.settingsRowError} role="alert">{error}</div> : null}
    </div>
  );
}

/**
 * Time-limited grants she has given in this project that are still valid: time remaining, which agent executes, with
 * switch or end options.
 */
export function CollabAssistGrants(props: { client: CollabClient | null; projectId: string }) {
  const { t } = useTranslation();
  const { client, projectId } = props;
  const [grants, setGrants] = useState<AssistGrant[] | null>(null);
  const [agents, setAgents] = useState<AssistAgent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());

  const load = useCallback(async () => {
    if (!client) return;
    setError(null);
    try {
      // "Switch agent" shares the candidate list with the authorization dialog: agents that can run on this computer.
      const [grantView, choice] = await Promise.all([client.assistGrants(projectId), client.assistAgents(projectId)]);
      setGrants(grantView.grants.filter((grant) => grant.active));
      setAgents(choice.agents);
    } catch {
      setGrants([]);
      setError(t("settings.assist.failed"));
    }
  }, [client, projectId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Expired grants drop out of the list automatically, and the remaining time follows.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), REMAINING_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  async function update(run: () => Promise<{ grants: AssistGrant[] }>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const view = await run();
      setGrants(view.grants.filter((item) => item.active));
    } catch {
      setError(t("settings.assist.failed"));
    } finally {
      setBusy(false);
    }
  }

  const live = grants?.filter((grant) => !grant.expiresAt || new Date(grant.expiresAt).getTime() > now.getTime()) ?? null;
  // No space while reading or with no grants; with grants it sits under the switch row, one row per member.
  return (
    <>
      {live?.length ? (
        <div className={frame.grantList} aria-label={t("collab.settings.assist.grantsTitle")}>
          {live.map((grant) => {
            const left = grantRemaining(grant.expiresAt, t, now);
            const changeLabel = t("settings.assist.changeAgentLabel", { name: grant.grantee.name });
            return (
              <div key={grant.grantee.userId} className={frame.grantRow}>
                <div className={frame.grantWho}>
                  <span className={frame.grantAvatar} aria-hidden="true">{initialOf(grant.grantee.name)}</span>
                  <div className={frame.grantText}>
                    <span className={frame.grantName}>{grant.grantee.name}</span>
                    {/* Which agent executes is the dropdown on this row itself, so the text does not repeat it */}
                    <span className={frame.grantDetail}>
                      <AgentMark sourceId={grant.agent} />
                      <span className={frame.grantSelectWrap}>
                        <select
                          className={frame.grantSelect}
                          value={grant.agent}
                          aria-label={changeLabel}
                          title={changeLabel}
                          disabled={busy || !client}
                          onChange={(event) => {
                            const agent = event.target.value;
                            if (client) void update(() => client.setAssistGrantAgent(projectId, grant.grantee.userId, agent));
                          }}
                        >
                          {agents.some((agent) => agent.sourceId === grant.agent) ? null : (
                            <option value={grant.agent}>{assistAgentName(grant.agent, grant.agent)}</option>
                          )}
                          {agents.map((agent) => (
                            <option key={agent.sourceId} value={agent.sourceId}>{agent.name}</option>
                          ))}
                        </select>
                        <ChevronDown size={12} aria-hidden="true" className={frame.grantSelectChevron} />
                      </span>
                      {left ? <span>· {left}</span> : null}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className={`${frame.settingsDangerSoft} ${frame.settingsDangerSoftCompact}`}
                  disabled={busy || !client}
                  onClick={() => {
                    if (client) void update(() => client.revokeAssistGrant(projectId, grant.grantee.userId));
                  }}
                >
                  {t("settings.assist.revoke")}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
      {error ? <div className={frame.settingsRowError} role="alert">{error}</div> : null}
    </>
  );
}

/** The first character of the name: fall back to a neutral symbol when the name is empty rather than leaving a gap. */
function initialOf(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : "·";
}

function agentNameOf(agents: readonly AssistAgent[], sourceId: string): string {
  return agents.find((agent) => agent.sourceId === sourceId)?.name ?? assistAgentName(sourceId, sourceId);
}

function AgentMark(props: { sourceId: string | null }) {
  const url = props.sourceId ? agentSourceLogoUrl(props.sourceId) : null;
  if (!url) return null;
  return <img src={url} alt="" className={frame.grantLogo} />;
}
