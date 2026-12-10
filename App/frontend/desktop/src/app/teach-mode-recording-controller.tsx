import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { X } from 'lucide-react';
import { EventCaptureSessionSchema, type EventCaptureSession, type InstalledPlugin } from '@memmy/local-api-contracts';
import { createEventsConnection } from '../api/events.js';
import { ApiRequestError } from '../api/http.js';
import { notifyPluginChange, PLUGIN_CHANGE_EVENT } from '../lib/plugin-change-event.js';
import { agentChatScopeKey } from '../state/agent-composer-state.js';
import { TEACH_MODE_PLUGIN_ID } from '../lib/teach-mode-plugin.js';
import { dispatchTeachRecordingFinished, type TeachRecordingFinished } from '../lib/teach-recording-finished.js';
import { useAppState } from '../state/app-state.js';
import { useTranslation } from '../i18n/use-translation.js';
import { useApiClients } from './providers.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { writeSettingsBrowserExtensionFocus } from '../pages/settings-nav.js';
import './teach-mode-recording-controller.css';

type ActiveRecording = { plugin: InstalledPlugin; session: EventCaptureSession };
const activeStates = new Set(['starting', 'recording', 'finalizing']);
const maxSeconds = 30 * 60;
// How often to ask the Host about the recording; more often while it is still
// starting, so the bar appears close to the moment capture begins.
const pollMs = 1_500;
const startingPollMs = 500;
// How often, and for how long, a stop asks the Host whether capture has ended.
const confirmTickMs = 500;
const maxConfirmTicks = 240;

/** The Host has stopped capturing; it may still be saving or may have failed. */
function endedForAnnounce(state: string): state is TeachRecordingFinished['state'] {
  return state === 'finalizing' || state === 'ready' || state === 'failed';
}

function finishSource(session: EventCaptureSession, directControl: boolean): TeachRecordingFinished['source'] {
  if (directControl) return 'control';
  if (session.endReason === 'max_duration' || session.endReason === 'max_size') return 'limit';
  if (session.endReason === 'recording_controls_stopped') return 'conversation';
  return session.state === 'failed' ? 'interruption' : 'conversation';
}

/** A failed start is never an ended recording; a running recorder that failed is. */
function announceEnded(session: EventCaptureSession, seenRecording: Set<string>, announced: Set<string>,
  publish: (detail: TeachRecordingFinished) => void, directControl = false): void {
  // A finalizing session reached capture even if the UI missed its short
  // recording state. A historical ready or failed session needs prior observation.
  if (!endedForAnnounce(session.state)
    || (session.state !== 'finalizing' && !seenRecording.has(session.id))
    || session.endReason === 'start_failed' || announced.has(session.id)) return;
  const source = finishSource(session, directControl);
  // The Host may briefly report finalizing before the end reason arrives.
  // Let the next status poll distinguish a limit from an Agent-initiated stop.
  if (!directControl && source === 'conversation' && session.state === 'finalizing' && !session.endReason) return;
  announced.add(session.id);
  if (source === 'conversation') return;
  publish({ id: session.id, conversationId: session.conversationId, state: session.state,
    endReason: session.endReason ?? null, eventCount: session.eventCount, source });
}

/** Keeps Teach Mode's control available across all Memmy routes and desktop Spaces. */
export function TeachModeRecordingController() {
  const { clients } = useApiClients();
  const { state } = useAppState();
  const { t, language } = useTranslation();
  const [plugin, setPlugin] = useState<InstalledPlugin | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [active, setActive] = useState<ActiveRecording | null>(null);
  const [trackedConversationId, setTrackedConversationId] = useState<string | null>(null);
  const [eventConversationId, setEventConversationId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [nativeVisible, setNativeVisible] = useState(false);
  /** The native panel appears a moment after the session starts, and leaves a moment before it ends. */
  const [fallbackReady, setFallbackReady] = useState(false);
  const [extensionNoticeSessionId, setExtensionNoticeSessionId] = useState<string | null>(null);
  const [fallbackPosition, setFallbackPosition] = useState<{ x: number; y: number } | null>(null);
  const dragRef = useRef<{ x: number; y: number; left: number; top: number; previousSelection: string } | null>(null);
  const busyRef = useRef(false);
  const mutationEpochRef = useRef(0);
  /** Set once per failure so a disabled plugin triggers one list refresh, not one per poll tick. */
  const lifecycleRefreshRef = useRef(false);
  const activeRef = useRef<ActiveRecording | null>(null);
  const seenRecordingRef = useRef(new Set<string>());
  const announcedRef = useRef(new Set<string>());
  const publishFinishedRef = useRef<(detail: TeachRecordingFinished) => boolean>(() => false);
  publishFinishedRef.current = detail => {
    const prompt = t(detail.state === 'failed' && detail.source === 'interruption'
      ? 'plugins.recording.interruptedPrompt' : 'plugins.recording.finishedPrompt');
    return dispatchTeachRecordingFinished(detail, prompt);
  };
  const warnedExtensionSessions = useRef(new Set<string>());
  activeRef.current = active;
  const recordingSessionId = active?.session.state === 'recording' ? active.session.id : null;

  const selectedConversationId = (state.agent.currentChatId ?? state.agent.currentSessionKey
    ?? agentChatScopeKey(null, state.agent.newChatRequestId)).replace(/^websocket:/, '');
  const conversationId = trackedConversationId ?? eventConversationId ?? selectedConversationId;

  useEffect(() => window.memmy?.onTeachingRecordingControlsVisibility?.(setNativeVisible), []);
  // The native bar and the Host limits end recordings in the main process; relay them to the conversation.
  useEffect(() => window.memmy?.onTeachingRecordingFinished?.(detail => publishFinishedRef.current(detail)), []);

  useEffect(() => {
    if (!clients?.plugins) return;
    let mounted = true;
    const refresh = () => void clients.plugins.list().then(plugins => {
      if (mounted) setPlugin(plugins.find(item => item.id === TEACH_MODE_PLUGIN_ID && item.state === 'active'
        && item.manifest.conversation) ?? null);
    }).catch(() => { if (mounted) setPlugin(null); });
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener(PLUGIN_CHANGE_EVENT, refresh);
    window.addEventListener('memmy:plugins-changed', refresh);
    return () => { mounted = false; window.removeEventListener('focus', refresh);
      window.removeEventListener(PLUGIN_CHANGE_EVENT, refresh); window.removeEventListener('memmy:plugins-changed', refresh); };
  }, [clients]);

  useEffect(() => {
    if (!plugin || !clients || !conversationId) { setActive(null); return; }
    let mounted = true, pending = false, starting = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    lifecycleRefreshRef.current = false;
    const refresh = async () => {
      if (pending || busyRef.current) return;
      pending = true;
      const epoch = mutationEpochRef.current;
      try {
        const result = await clients.plugins.invoke(plugin.id, plugin.manifest.conversation!.recordingCapabilityId,
          { conversationId, input: { action: 'status' }, origin: 'user', background: true });
        if (result.event.type === 'error') throw new Error(result.event.message);
        const output = result.event.type === 'result' ? result.event.output as { sessions?: unknown[]; active?: unknown } : {};
        const globalActive = output.active ? EventCaptureSessionSchema.parse(output.active) : null;
        const sessions = (output.sessions ?? []).map(raw => EventCaptureSessionSchema.parse(raw));
        if (!mounted || epoch !== mutationEpochRef.current) return;
        for (const item of [...sessions, ...(globalActive ? [globalActive] : [])]) {
          if (item.conversationId !== conversationId) continue;
          if (item.state === 'recording') {
            seenRecordingRef.current.add(item.id);
          } else announceEnded(item, seenRecordingRef.current, announcedRef.current, publishFinishedRef.current);
        }
        const session = globalActive && activeStates.has(globalActive.state)
          ? globalActive
          : sessions.find(item => item.conversationId === conversationId && activeStates.has(item.state));
        starting = session?.state === 'starting';
        if (session) {
          setActive({ plugin, session });
          setTrackedConversationId(globalActive?.conversationId ?? conversationId);
          setError(null);
        } else {
          setActive(null);
          if (trackedConversationId === conversationId) setTrackedConversationId(null);
          if (eventConversationId === conversationId) setEventConversationId(null);
        }
      } catch (cause) {
        if (isPluginLifecycleError(cause)) {
          // Disabled, suspended, updating, or unpermissioned plugins are lifecycle
          // states. Refresh the plugin list once so polling stops instead of showing
          // the raw transport error and retrying every 1.5 seconds.
          if (mounted && !lifecycleRefreshRef.current) { lifecycleRefreshRef.current = true; notifyPluginChange(); }
          if (mounted) setError(null);
        } else if (mounted && activeRef.current) setError(cause instanceof Error ? cause.message : String(cause));
      } finally { pending = false; }
    };
    const poll = () => { timer = setTimeout(() => void refresh().finally(() => { if (mounted) poll(); }),
      starting ? startingPollMs : pollMs); };
    void refresh().finally(() => { if (mounted) poll(); });
    const events = typeof EventSource !== 'undefined' ? createEventsConnection(clients.runtimeConfig) : null;
    const onEvent = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(String(event.data)) as { pluginId?: string; conversationId?: string };
        if (payload.pluginId !== plugin.id || !payload.conversationId) return;
        if (!trackedConversationId) setEventConversationId(payload.conversationId.replace(/^websocket:/, ''));
        if (payload.conversationId.replace(/^websocket:/, '') === conversationId) void refresh();
      } catch { /* Other events do not describe this recording. */ }
    };
    events?.addEventListener('plugin.capability_event', onEvent as EventListener);
    window.addEventListener('memmy:plugins-changed', refresh);
    return () => { mounted = false; clearTimeout(timer); events?.close(); window.removeEventListener('memmy:plugins-changed', refresh); };
  }, [clients, plugin, conversationId, trackedConversationId, eventConversationId]);

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active?.session.id]);

  // Check only once capture is actually running. Unknown installation metadata
  // must not be presented as a missing extension.
  useEffect(() => {
    if (!recordingSessionId) { setExtensionNoticeSessionId(null); return; }
    let mounted = true;
    const checkInstallation = async () => {
      const memmy = window.memmy;
      if (!memmy?.getBrowserExtensionInstallation) return;
      try {
        const host = clients?.memmyAgent;
        const [installation, connection] = await Promise.all([
          memmy.getBrowserExtensionInstallation(),
          host?.getExternalBrowserStatus ? host.getExternalBrowserStatus() : Promise.resolve(null),
        ]);
        if (!mounted) return;
        // The live Host connection is authoritative when native installation
        // metadata cannot describe the browser profile in use.
        if (connection?.connected.length) {
          setExtensionNoticeSessionId(current => current === recordingSessionId ? null : current);
          return;
        }
        const browsers = [installation.chrome, installation.edge];
        const known = browsers.every(browser => browser?.installed === false
          || (browser?.installed === true && typeof browser.enabled === 'boolean'));
        const enabled = browsers.some(browser => browser?.installed === true && browser.enabled === true);
        if (!known || enabled) {
          setExtensionNoticeSessionId(current => current === recordingSessionId ? null : current);
          return;
        }
        if (!warnedExtensionSessions.current.has(recordingSessionId)) {
          warnedExtensionSessions.current.add(recordingSessionId);
          setExtensionNoticeSessionId(recordingSessionId);
        }
      } catch { /* A failed probe cannot establish that the extension is missing. */ }
    };
    void checkInstallation();
    const onFocus = () => { if (document.visibilityState !== 'hidden') void checkInstallation(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { mounted = false; window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus); };
  }, [recordingSessionId, clients?.memmyAgent]);

  // The setup reminder is a one-time notice for this recording, not a new
  // permanent Computer Control entry.
  useEffect(() => {
    if (!extensionNoticeSessionId) return;
    const timer = setTimeout(() => setExtensionNoticeSessionId(null), 12_000);
    return () => clearTimeout(timer);
  }, [extensionNoticeSessionId]);

  // The bar stands for capture that is already under way. While the Host is
  // still starting the recorder nothing is being recorded yet, so the bar waits.
  useEffect(() => {
    const session = active?.session;
    const value = session && (session.state === 'recording' || session.state === 'finalizing')
      ? { id: session.id, startedAt: session.startedAt, state: session.state,
        conversationId: session.conversationId, endReason: session.endReason ?? null,
        pluginId: active?.plugin.id,
        capabilityId: active?.plugin.manifest.conversation?.recordingCapabilityId,
        labels: { error: t('plugins.recording.controlFailed'), stop: t('plugins.recording.floatingStop'), discard: t('plugins.recording.floatingDiscard'),
          drag: t('plugins.recording.floatingDrag'), confirmTitle: t('plugins.recording.discardConfirmTitle'),
          confirmMessage: t('plugins.recording.discardConfirmMessage'), confirmDiscard: t('plugins.recording.discardConfirmAction'),
          confirmCancel: t('plugins.recording.discardConfirmCancel') } }
      : null;
    if (!value) setNativeVisible(false);
    const update = window.memmy?.updateTeachingRecordingControls?.(value);
    void update?.catch(() => setNativeVisible(false));
  }, [active?.session.id, active?.session.startedAt, active?.session.state, language]);

  // The main process owns the native panel after it appears. Unmounting the
  // conversation renderer must never close the recording controls.

  /**
   * The stop's response waits for the Host to save the recording, which can take
   * minutes. Like the native bar, ask the Host whether capture has ended and let
   * the conversation continue as soon as it has, while saving goes on.
   *
   * @param selected The recording being stopped.
   * @param stop Marked settled once the ending is known, from the confirmation or from the request's answer.
   */
  async function confirmEnded(selected: ActiveRecording, stop: { settled: boolean }) {
    const capabilityId = selected.plugin.manifest.conversation!.recordingCapabilityId;
    for (let tick = 0; tick < maxConfirmTicks && !stop.settled && clients; tick++) {
      if (tick) await new Promise(resolve => setTimeout(resolve, confirmTickMs));
      if (stop.settled) return;
      const result = await clients.plugins.invoke(selected.plugin.id, capabilityId, { conversationId: selected.session.conversationId,
        input: { action: 'status' }, origin: 'user', background: true }).catch(() => null);
      if (stop.settled || result?.event.type !== 'result') continue;
      const output = result.event.output as { sessions?: unknown[]; active?: unknown };
      const raw = [output.active, ...(output.sessions ?? [])].find(item => item && typeof item === 'object'
        && (item as { id?: unknown }).id === selected.session.id);
      const parsed = raw ? EventCaptureSessionSchema.safeParse(raw) : null;
      if (!parsed?.success) continue;
      const session = parsed.data;
      if (endedForAnnounce(session.state)) {
        stop.settled = true;
        announceEnded(session, seenRecordingRef.current, announcedRef.current, publishFinishedRef.current, true);
        // Only saving is left, so the bar leaves now.
        if (session.state === 'finalizing') setActive(current => current?.session.id === session.id ? { ...current, session } : current);
        return;
      }
      if (!activeStates.has(session.state)) return;
    }
  }

  async function control(action: 'stop' | 'cancel') {
    const selected = activeRef.current;
    if (!selected || !clients || busyRef.current || (action === 'stop' && selected.session.state !== 'recording')) return;
    mutationEpochRef.current++;
    busyRef.current = true; setBusy(true); setError(null);
    // Shared with the confirmation, so the conversation is told once, by whichever learns of the ending first.
    const stop = { settled: false };
    const request = clients.plugins.invoke(selected.plugin.id, selected.plugin.manifest.conversation!.recordingCapabilityId,
      { conversationId: selected.session.conversationId, origin: 'user',
        input: { action, session_id: selected.session.id } });
    // Only an ending counts: a discard removes the recording instead.
    if (action === 'stop') void confirmEnded(selected, stop);
    try {
      const response = await request;
      if (response.event.type === 'error') throw new Error(response.event.message);
      if (response.event.type === 'result') {
        const session = EventCaptureSessionSchema.parse(response.event.output);
        setActive(activeStates.has(session.state) ? { ...selected, session } : null);
        if (!activeStates.has(session.state)) setTrackedConversationId(null);
        if (action === 'stop' && !stop.settled && endedForAnnounce(session.state))
          announceEnded(session, seenRecordingRef.current, announcedRef.current, publishFinishedRef.current, true);
      }
      notifyPluginChange();
    } catch (cause) {
      if (isPluginLifecycleError(cause)) { notifyPluginChange(); setError(null); }
      else setError(cause instanceof Error ? cause.message : String(cause));
    }
    finally { stop.settled = true; mutationEpochRef.current++; busyRef.current = false; setBusy(false); }
  }

  useEffect(() => window.memmy?.onTeachingRecordingControlAction?.(({ id, action }) => {
    if (activeRef.current?.session.id === id) void control(action);
  }), [clients]);

  function startFallbackDrag(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!bounds) return;
    event.preventDefault();
    dragRef.current = { x: event.clientX, y: event.clientY, left: bounds.left, top: bounds.top,
      previousSelection: document.body.style.userSelect };
    document.body.style.userSelect = 'none';
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function moveFallbackDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    setFallbackPosition({ x: Math.max(0, Math.min(window.innerWidth - 148, drag.left + event.clientX - drag.x)),
      y: Math.max(0, Math.min(window.innerHeight - 40, drag.top + event.clientY - drag.y)) });
  }
  function endFallbackDrag() {
    const drag = dragRef.current;
    if (!drag) return;
    document.body.style.userSelect = drag.previousSelection;
    dragRef.current = null;
  }

  // The bar that lives inside the window is only a stand-in for browser previews
  // and for a native panel that never arrives. Showing it right away (or right
  // after the panel disappears) made it flash inside the conversation before the
  // floating bar appeared, so it waits out that hand-off first.
  const capturing = active?.session.state === 'recording';
  useEffect(() => {
    if (!capturing || nativeVisible) { setFallbackReady(false); return; }
    const timer = setTimeout(() => setFallbackReady(true), 1_200);
    return () => clearTimeout(timer);
  }, [active?.session.id, capturing, nativeVisible]);

  // Browser previews have no native panel; keep the same compact control on
  // every route so the UI still exposes a way to end the recording. Like the
  // native bar it only appears once capture is under way; after capture has ended
  // the Host only saves the recording, so no bar is needed while it does.
  const extensionNotice = extensionNoticeSessionId === recordingSessionId && recordingSessionId
    ? <aside className="teach-recording-extension-notice" role="status">
    <div className="teach-recording-extension-notice__body">
      <strong>{t('plugins.recording.extensionNoticeTitle')}</strong>
      <p>{t('plugins.recording.extensionNotice')}</p>
      <button type="button" className="teach-recording-extension-notice__action"
        onClick={() => { setExtensionNoticeSessionId(null); writeSettingsBrowserExtensionFocus(); }}>
        {t('plugins.recording.extensionNoticeAction')}
      </button>
    </div>
    <button type="button" className="teach-recording-extension-notice__dismiss"
      aria-label={t('plugins.recording.extensionNoticeDismiss')} onClick={() => setExtensionNoticeSessionId(null)}>
      <X size={16} aria-hidden="true" />
    </button>
  </aside> : null;
  if (!active || !capturing || nativeVisible || !fallbackReady) return extensionNotice;
  const elapsed = Math.max(0, Math.min(maxSeconds, Math.floor((now - Date.parse(active.session.startedAt)) / 1_000)));
  const duration = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  return <>{extensionNotice}<div className="teach-recording-control" role="group" aria-label={t('plugins.recording.floatingLabel')}
    style={fallbackPosition ? { left: fallbackPosition.x, top: fallbackPosition.y, bottom: 'auto', transform: 'none' } : undefined}>
    <button type="button" aria-label={t('plugins.recording.floatingStop')} title={t('plugins.recording.floatingStop')} disabled={busy || active.session.state !== 'recording'} onClick={() => void control('stop')}>
      <span className="teach-recording-control__stop" /><span className={elapsed >= maxSeconds - 60 ? 'teach-recording-control__warning' : ''}>{duration}</span>
    </button>
    <button type="button" aria-label={t('plugins.recording.floatingDiscard')} title={t('plugins.recording.floatingDiscard')} disabled={busy} onClick={() => setConfirmingDiscard(true)}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 10v7M14 10v7" /></svg>
    </button>
    <div className="teach-recording-control__handle" title={t('plugins.recording.floatingDrag')} aria-label={t('plugins.recording.floatingDrag')}
      onPointerDown={startFallbackDrag} onPointerMove={moveFallbackDrag} onPointerUp={endFallbackDrag}
      onPointerCancel={endFallbackDrag}><svg viewBox="0 0 12 16" aria-hidden="true"><path d="M2 4h8M2 8h8M2 12h8" /></svg></div>
    {error && <span role="alert" className="teach-recording-control__error">{error}</span>}
    <ConfirmDialog open={confirmingDiscard} title={t('plugins.recording.discardConfirmTitle')}
      message={t('plugins.recording.discardConfirmMessage')} confirmLabel={t('plugins.recording.discardConfirmAction')}
      cancelLabel={t('plugins.recording.discardConfirmCancel')} confirmVariant="danger"
      onCancel={() => setConfirmingDiscard(false)} onConfirm={() => { setConfirmingDiscard(false); void control('cancel'); }} />
  </div></>;
}

/**
 * Lifecycle errors mean the plugin changed state (disabled, suspended, updating, or
 * missing permissions) rather than that the recording call itself failed. They must
 * refresh the plugin list and stay out of the user-facing error slot.
 */
function isPluginLifecycleError(reason: unknown): boolean {
  return reason instanceof ApiRequestError
    && (reason.code === 'plugin_unavailable' || reason.code === 'conflict' || reason.code === 'plugin_permission_denied');
}
