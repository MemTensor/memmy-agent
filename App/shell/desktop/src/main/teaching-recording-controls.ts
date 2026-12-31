import { BrowserWindow, ipcMain, screen, type Display, type Rectangle } from 'electron';
import { InstalledPluginsSchema } from '@memmy/local-api-contracts';
import { join } from 'node:path';
import { syncRecordingFrame } from './teaching-recording-frame.js';

export type TeachingRecordingControlState = { id: string; startedAt: string; state: 'starting' | 'recording' | 'finalizing';
  conversationId: string; endReason?: string | null; pluginId?: string; capabilityId?: string; labels: { stop: string; discard: string; drag: string;
    error?: string; confirmTitle?: string; confirmMessage?: string; confirmDiscard?: string; confirmCancel?: string } };
export type TeachingRecordingControlAction = { id: string; action: 'stop' | 'cancel' };
/** Sent to the main window once the Host has stopped capturing, before it finishes saving. */
export type TeachingRecordingFinished = { id: string; conversationId: string; state: 'finalizing' | 'ready' | 'failed';
  endReason: string | null; eventCount: number | null; source: 'control' | 'limit' | 'interruption' | 'conversation' };

const channel = 'memmy:teaching-recording-controls';
/**
 * Fixed window title for the floating bar. The main window is also titled
 * "Memmy", so without this the bar cannot be told apart in accessibility data.
 * It shares the "Memmy Teach recording" prefix with the recording frame, so a
 * recorder can recognise both Teach Mode windows by that prefix.
 */
export const recordingControlsTitle = 'Memmy Teach recording controls';
const width = 154, height = 46;
// Discarding deletes the recording, so it is confirmed in a popover above the bar (as in Codex).
// The window has to be wider than the panel itself: the 12px CSS shadow is drawn
// inside the window, and a window sized exactly to the panel cuts it into hard bands.
const confirmWidth = 276 + 2 * 14, confirmHeight = 178;
const confirmPopupHeight = 178, confirmGap = 8;
let panel: BrowserWindow | null = null;
let confirmationPanel: BrowserWindow | null = null;
let current: TeachingRecordingControlState | null = null;
let syncTimer: ReturnType<typeof setInterval> | null = null;
let collapsedBounds: Rectangle | null = null;
let confirmationPlatform: NodeJS.Platform = process.platform;
let reportVisibility: (visible: boolean) => void = () => undefined;
let reportFinished: (value: TeachingRecordingFinished) => void = () => undefined;
// The renderer ACKs only after persisting a finish for its original account.
// Keep a finish while the main window is closed, loading, or being recreated.
const pendingFinished = new Map<string, TeachingRecordingFinished>();
let finishDeliveryTimer: ReturnType<typeof setInterval> | null = null;
// The bar's own stop and the status sync can both see the same ending; tell the window once.
const finishedReported = new Set<string>();
// Remember sessions whose capture ran. A failed start can leave a failed
// session in the Host, but it is not a recording to continue.
const recordingSeen = new Set<string>();
// Recordings whose capture has ended. The Host keeps reporting them as
// finalizing while it saves the evidence; the bar must not come back for them.
const endedSessions = new Set<string>();
// Bumped on unregister so background follow-ups of ended recordings stop.
let followGeneration = 0;
// Enquiries that confirm an ending; each recording has at most one at a time.
const confirming = new Set<string>();
// How often to ask whether the Host has stopped capturing, and for how long.
const confirmTickMs = 500;
const maxConfirmTicks = 240;

function findSession(output: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
  const candidates = [output.active, ...(Array.isArray(output.sessions) ? output.sessions : [])];
  return candidates.find(value => value && typeof value === 'object'
    && (value as { id?: unknown }).id === id) as Record<string, unknown> | undefined;
}

function savedOrGone(state: unknown): boolean {
  return ['ready', 'cancelled', 'failed'].includes(String(state));
}

/**
 * The Host stops capturing as soon as it accepts the request and reports the
 * recording as finalizing while it saves; that is the moment to let the
 * conversation continue, so saving and the agent's turn run side by side.
 *
 * @param state The state the Host reports for the recording.
 */
function endedForAnnounce(state: unknown): state is TeachingRecordingFinished['state'] {
  return state === 'finalizing' || state === 'ready' || state === 'failed';
}

/** A direct bar stop is distinct from the Agent stopping a recording in conversation. */
function finishSource(output: Record<string, unknown>, directControl: boolean): TeachingRecordingFinished['source'] {
  if (directControl) return 'control';
  if (output.endReason === 'max_duration' || output.endReason === 'max_size') return 'limit';
  if (output.endReason === 'recording_controls_stopped') return 'conversation';
  return output.state === 'failed' ? 'interruption' : 'conversation';
}

/** Tells the original conversation about bar, limit and interruption endings. */
function announceFinished(session: TeachingRecordingControlState, output: Record<string, unknown>, directControl = false): boolean {
  // Finalizing itself proves the Host accepted capture and is saving it. A
  // failed or ready status needs the bar's earlier recording observation, so
  // an old failed start cannot be mistaken for a completed demonstration.
  if (!endedForAnnounce(output.state)
    || (output.state !== 'finalizing' && !recordingSeen.has(session.id))
    || output.endReason === 'start_failed') return false;
  if (finishedReported.has(session.id)) return true;
  const source = finishSource(output, directControl);
  // Do not consume a finalizing status with no end reason. The next Host status
  // identifies whether a limit or a conversation stop caused it.
  if (!directControl && source === 'conversation' && output.state === 'finalizing' && !output.endReason) return false;
  finishedReported.add(session.id);
  if (source === 'conversation') return true;
  reportFinished({ id: session.id, conversationId: session.conversationId, state: output.state,
    endReason: typeof output.endReason === 'string' ? output.endReason : null,
    eventCount: typeof output.eventCount === 'number' ? output.eventCount : null, source });
  return true;
}
let syncFromHost: () => Promise<void> = async () => undefined;

// The bar follows the display the person is working on. Electron only reports
// the pointer, so the display under the pointer is the signal we can read on
// every tick: the pointer has to stay on a new display for a couple of ticks,
// otherwise a quick pass over another monitor would drag the bar with it.
const followTickMs = 1_500;
const followConfirmSamples = 2;
// setBounds() emits 'moved' too, so the move we applied ourselves is remembered:
// a 'moved' that still matches it is not the person dragging the bar.
let lastAppliedBounds: Rectangle | null = null;
let followedDisplayId: number | null = null;
let pendingDisplayId: number | null = null;
let pendingSamples = 0;
// Set once the person drags the bar: from then on their position wins, until
// the display it sits on disappears or its work area changes.
let userPositioned = false;
let watchingDisplays = false;

export type FollowDecision = { move: boolean; pendingDisplayId: number | null; pendingSamples: number };

/**
 * Decides whether a bar anchored to one display should move to the pointer's display.
 *
 * @param anchoredDisplayId The display the bar currently belongs to.
 * @param cursorDisplayId The display under the pointer on this tick.
 * @param pendingDisplayId The display seen on the previous tick, if it was not the anchored one.
 * @param pendingSamples How many ticks the pointer has already stayed on that display.
 * @param confirmSamples Ticks required before the bar actually moves.
 * @returns Whether to move, plus the pending-display bookkeeping for the next tick.
 */
export function resolveFollowDecision(anchoredDisplayId: number | null, cursorDisplayId: number,
  pendingDisplayId: number | null, pendingSamples: number, confirmSamples = followConfirmSamples): FollowDecision {
  if (anchoredDisplayId !== null && cursorDisplayId === anchoredDisplayId)
    return { move: false, pendingDisplayId: null, pendingSamples: 0 };
  const samples = cursorDisplayId === pendingDisplayId ? pendingSamples + 1 : 1;
  return samples >= Math.max(1, confirmSamples)
    ? { move: true, pendingDisplayId: null, pendingSamples: 0 }
    : { move: false, pendingDisplayId: cursorDisplayId, pendingSamples: samples };
}

function sameBounds(left: Rectangle, right: Rectangle): boolean {
  return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

function applyPanelBounds(bounds: Rectangle): void {
  if (!panel || panel.isDestroyed()) return;
  lastAppliedBounds = bounds;
  console.info('[teach-panel] setBounds', JSON.stringify(bounds));
  panel.setBounds(bounds, false);
  positionConfirmationPanel();
}

/** Moves the bar to the pointer's display once the pointer settles there. */
function followPointerDisplay(): void {
  if (!panel || panel.isDestroyed() || userPositioned || collapsedBounds || confirmationPanel) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const decision = resolveFollowDecision(followedDisplayId, display.id, pendingDisplayId, pendingSamples);
  pendingDisplayId = decision.pendingDisplayId;
  pendingSamples = decision.pendingSamples;
  if (!decision.move) return;
  followedDisplayId = display.id;
  const target = targetBounds(display);
  if (!sameBounds(panel.getBounds(), target)) applyPanelBounds(target);
}

/** Keeps the bar on a display that still exists and inside its work area. */
function handleDisplayChange(): void {
  if (!panel || panel.isDestroyed() || collapsedBounds || confirmationPanel) return;
  if (!userPositioned) {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    followedDisplayId = display.id;
    pendingDisplayId = null;
    pendingSamples = 0;
    const target = targetBounds(display);
    if (!sameBounds(panel.getBounds(), target)) applyPanelBounds(target);
    return;
  }
  const bounds = panel.getBounds(), area = screen.getDisplayMatching(bounds).workArea;
  const x = Math.round(Math.min(Math.max(bounds.x, area.x), area.x + area.width - bounds.width));
  const y = Math.round(Math.min(Math.max(bounds.y, area.y), area.y + area.height - bounds.height));
  if (x !== bounds.x || y !== bounds.y) applyPanelBounds({ ...bounds, x, y });
}

function attachDisplayWatchers(): void {
  if (watchingDisplays) return;
  watchingDisplays = true;
  screen.on('display-added', handleDisplayChange);
  screen.on('display-removed', handleDisplayChange);
  screen.on('display-metrics-changed', handleDisplayChange);
}

function detachDisplayWatchers(): void {
  if (!watchingDisplays) return;
  watchingDisplays = false;
  screen.removeListener('display-added', handleDisplayChange);
  screen.removeListener('display-removed', handleDisplayChange);
  screen.removeListener('display-metrics-changed', handleDisplayChange);
}

function validState(value: unknown): value is TeachingRecordingControlState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return typeof state.id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(state.id)
    && typeof state.startedAt === 'string' && Number.isFinite(Date.parse(state.startedAt))
    && typeof state.conversationId === 'string' && state.conversationId.length > 0 && state.conversationId.length <= 500
    && (state.state === 'starting' || state.state === 'recording' || state.state === 'finalizing')
    && (state.endReason === undefined || state.endReason === null || (typeof state.endReason === 'string' && state.endReason.length <= 80))
    && [state.pluginId, state.capabilityId].every(id => id === undefined
      || (typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id)))
    && Boolean(state.labels && typeof state.labels === 'object'
      && ['stop', 'discard', 'drag'].every(key => typeof (state.labels as Record<string, unknown>)[key] === 'string'
        && ((state.labels as Record<string, string>)[key]?.length ?? 0) <= 80)
      && ['error', 'confirmTitle', 'confirmMessage', 'confirmDiscard', 'confirmCancel'].every(key => {
        const label = (state.labels as Record<string, unknown>)[key];
        return label === undefined || (typeof label === 'string' && label.length <= 160);
      }));
}

function targetBounds(display: Display): Rectangle {
  const area = display.workArea;
  return { x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + area.height - height - 16),
    width, height };
}

function confirmationBounds(bar: Rectangle): Rectangle {
  const area = screen.getDisplayMatching(bar).workArea;
  const x = Math.round(Math.max(area.x, Math.min(bar.x + bar.width / 2 - confirmWidth / 2,
    area.x + area.width - confirmWidth)));
  const above = bar.y - confirmPopupHeight - confirmGap;
  const y = Math.round(above >= area.y ? above : Math.min(bar.y + bar.height + confirmGap,
    area.y + area.height - confirmPopupHeight));
  return { x, y, width: confirmWidth, height: confirmPopupHeight };
}

function positionConfirmationPanel(): void {
  if (!panel || panel.isDestroyed() || !confirmationPanel || confirmationPanel.isDestroyed()) return;
  const bounds = confirmationBounds(panel.getBounds());
  if (!sameBounds(confirmationPanel.getBounds(), bounds)) confirmationPanel.setBounds(bounds, false);
}

function setConfirming(open: boolean) {
  if (!panel || panel.isDestroyed()) return;
  if (confirmationPlatform === 'win32') {
    if (!open) {
      const closing = confirmationPanel;
      confirmationPanel = null;
      if (closing && !closing.isDestroyed()) closing.destroy();
      return;
    }
    if (confirmationPanel && !confirmationPanel.isDestroyed()) return;
    const window = new BrowserWindow({ ...confirmationBounds(panel.getBounds()),
      title: 'Memmy Teach recording confirmation', type: 'panel', frame: false, transparent: true,
      backgroundColor: '#00000000', resizable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, hasShadow: false, focusable: true, show: false,
      webPreferences: { preload: join(import.meta.dirname, '../preload/teaching-recording-controls-preload.cjs'),
        contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    confirmationPanel = window;
    window.setMenu(null);
    window.setAlwaysOnTop(true, 'screen-saver', 2);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.on('closed', () => { if (confirmationPanel === window) confirmationPanel = null; });
    window.once('ready-to-show', () => { if (confirmationPanel === window) window.showInactive(); });
    void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html('confirm'))}`)
      .catch(() => { if (confirmationPanel === window) setConfirming(false); });
    return;
  }
  if (open && !collapsedBounds) {
    const bar = panel.getBounds(), area = screen.getDisplayMatching(bar).workArea;
    collapsedBounds = bar;
    // Grow upward and keep the bar itself where the user left it.
    const x = Math.round(Math.min(Math.max(bar.x + bar.width / 2 - confirmWidth / 2, area.x), area.x + area.width - confirmWidth));
    const y = Math.round(Math.max(bar.y + bar.height - confirmHeight, area.y));
    // Programmatic: growing the window for the popover must not look like a drag.
    applyPanelBounds({ x, y, width: confirmWidth, height: confirmHeight });
  } else if (!open && collapsedBounds) {
    const restore = collapsedBounds;
    collapsedBounds = null;
    applyPanelBounds(restore);
  }
}

/**
 * Closes the bar and frame.
 *
 * @param reportClosed Whether to tell the main window the bar is gone. A recording
 * whose capture ended is still listed as finalizing while the Host saves it; telling
 * the window then would make it show its in-window stand-in bar for that recording.
 * The window learns the bar is gone once the recording is no longer active.
 */
function dispose(reportClosed = true) {
  console.info('[teach-panel] dispose');
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
  detachDisplayWatchers();
  // Clear the reference first so the window's own 'closed' handler leaves the reporting to us.
  const closingConfirmation = confirmationPanel;
  confirmationPanel = null;
  if (closingConfirmation && !closingConfirmation.isDestroyed()) closingConfirmation.destroy();
  const closing = panel;
  panel = null;
  if (closing && !closing.isDestroyed()) closing.destroy();
  current = null;
  collapsedBounds = null;
  followedDisplayId = null;
  pendingDisplayId = null;
  pendingSamples = 0;
  userPositioned = false;
  lastAppliedBounds = null;
  syncRecordingFrame(false);
  if (reportClosed) reportVisibility(false);
}

/**
 * Whether the bar may become the key window when it is clicked.
 *
 * On macOS a click on the bar activates Memmy. If the bar itself cannot become
 * key, AppKit hands key status back to the Memmy window that last had it (the
 * conversation or pet window) and orders that window front; when it sits on
 * another Space, the Dock switches to that Space ("switching to space … for
 * window … ordered on non-visible space"). A drag that is still in progress
 * while the Space switches is carried along, which also takes the bar out of
 * the other Spaces. Letting the clicked bar take key status leaves the other
 * windows where they are. Windows has no Spaces, and a focusable window there
 * would take keyboard focus from the application being taught.
 *
 * @param platform The platform the bar is created on.
 * @returns Whether the bar window is created focusable.
 */
export function recordingBarFocusable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin';
}

function createPanel() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  console.info('[teach-panel] create display', display.id, JSON.stringify(targetBounds(display)));
  const window = new BrowserWindow({
    ...targetBounds(display), title: recordingControlsTitle, type: 'panel', frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, minimizable: false, maximizable: false, skipTaskbar: true, hasShadow: false,
    focusable: recordingBarFocusable(confirmationPlatform), acceptFirstMouse: true, show: false,
    webPreferences: { preload: join(import.meta.dirname, '../preload/teaching-recording-controls-preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  panel = window;
  followedDisplayId = display.id;
  pendingDisplayId = null;
  pendingSamples = 0;
  userPositioned = false;
  attachDisplayWatchers();
  window.setMenu(null);
  // One level above the recording frame, so the frame never covers the bar.
  window.setAlwaysOnTop(true, 'screen-saver', 1);
  // Without skipTransformProcessType Electron switches the whole app to
  // UIElementApplication when this is called: Memmy's window and Dock icon
  // disappear for a moment and the foreground falls back to the previous app
  // (the one the person was teaching). The window still joins every Space.
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  // Dragging pins the bar at the person's own spot; automatic following stops.
  window.on('moved', () => {
    const bounds = window.getBounds();
    const byUs = Boolean(lastAppliedBounds && sameBounds(bounds, lastAppliedBounds));
    console.info('[teach-panel] moved', JSON.stringify(bounds), byUs ? 'by-us' : 'externally');
    if (byUs) return;
    userPositioned = true;
    positionConfirmationPanel();
  });
  window.on('closed', () => { if (panel === window) {
    const closingConfirmation = confirmationPanel;
    confirmationPanel = null;
    if (closingConfirmation && !closingConfirmation.isDestroyed()) closingConfirmation.destroy();
    panel = null; current = null; detachDisplayWatchers(); syncRecordingFrame(false); reportVisibility(false);
  } });
  window.once('ready-to-show', () => {
    if (panel !== window) return;
    console.info('[teach-panel] shown', JSON.stringify(window.getBounds()));
    window.showInactive();
    reportVisibility(window.isVisible());
  });
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html())}`)
    .catch(() => { if (panel === window) dispose(); });
  syncTimer = setInterval(() => { followPointerDisplay(); void syncFromHost(); }, followTickMs);
  syncTimer.unref();
}

const pluginRemoved = Symbol('plugin removed');

// The owning plugin and capability come from the renderer, never from a hardcoded name.
async function invokeRecording(config: { baseUrl: string; localToken: string }, session: TeachingRecordingControlState,
  input: { action: 'status' | 'stop' | 'cancel'; session_id?: string },
  removalChecks: Map<string, Promise<boolean>>): Promise<Record<string, unknown> | typeof pluginRemoved> {
  const { conversationId, pluginId = 'teach-mode', capabilityId = 'recording' } = session;
  const path = `/api/v1/plugins/${encodeURIComponent(pluginId)}/capabilities/${encodeURIComponent(capabilityId)}/invoke`;
  const response = await fetch(new URL(path, config.baseUrl), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-memmy-local-token': config.localToken },
    body: JSON.stringify({ conversationId, origin: 'user', background: input.action === 'status', input }),
  });
  if (response.status === 409) {
    const body = await response.json() as { error?: { code?: string } };
    // A suspended or updating plugin can also be unavailable. Only a fresh,
    // valid list of installed plugins can confirm that its owner is gone.
    if (body?.error?.code === 'plugin_unavailable') {
      let check = removalChecks.get(session.id);
      if (!check) {
        check = fetch(new URL('/api/v1/plugins', config.baseUrl), {
          headers: { 'x-memmy-local-token': config.localToken }, cache: 'no-store', signal: AbortSignal.timeout(2_000),
        }).then(async list => list.ok && InstalledPluginsSchema.parse(await list.json()).every(item => item.id !== pluginId))
          .finally(() => removalChecks.delete(session.id));
        removalChecks.set(session.id, check);
      }
      if (await check) return pluginRemoved;
    }
  }
  if (!response.ok) throw new Error(`Teach Mode control request failed: ${response.status}`);
  const result = await response.json() as { event?: { type?: string; output?: unknown } };
  if (result.event?.type !== 'result' || !result.event.output || typeof result.event.output !== 'object')
    throw new Error('Teach Mode control did not return a recording status');
  return result.event.output as Record<string, unknown>;
}

/** Removes only Teach's panel and IPC wiring during desktop shutdown. */
export function unregisterTeachingRecordingControls(): void {
  dispose();
  confirmationPlatform = process.platform;
  if (finishDeliveryTimer) clearInterval(finishDeliveryTimer);
  finishDeliveryTimer = null;
  pendingFinished.clear();
  finishedReported.clear();
  recordingSeen.clear();
  confirming.clear();
  endedSessions.clear();
  followGeneration++;
  for (const name of ['update', 'ready']) ipcMain.removeHandler(`${channel}:${name}`);
  for (const name of ['confirm', 'action', 'finished-ack']) ipcMain.removeAllListeners(`${channel}:${name}`);
}

export function registerTeachingRecordingControls(getMainWindow: () => BrowserWindow | null,
  getRuntimeConfig: () => { baseUrl: string; localToken: string } | null,
  platform: NodeJS.Platform = process.platform): void {
  confirmationPlatform = platform;
  let syncing = false;
  let controlError: string | null = null;
  let mutationEpoch = 0;
  // The stop request and its independent confirmation may finish in either order.
  const removalChecks = new Map<string, Promise<boolean>>();
  const removedSessions = new Set<string>();
  const dismissRemoved = (session: TeachingRecordingControlState) => {
    removedSessions.add(session.id);
    endedSessions.add(session.id);
    // As on stop, keep the renderer's fallback hidden until it clears this recording.
    if (current?.id === session.id) dispose(false);
  };
  const sendPendingFinishes = () => {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || main.webContents.isDestroyed?.() || main.webContents.isLoading?.()) return;
    for (const value of pendingFinished.values()) {
      try { main.webContents.send(`${channel}:finished`, value); }
      catch { return; /* Teardown raced the send; keep the pending finish. */ }
    }
  };
  if (finishDeliveryTimer) clearInterval(finishDeliveryTimer);
  finishDeliveryTimer = setInterval(sendPendingFinishes, 1_500);
  finishDeliveryTimer.unref?.();
  /**
   * Asks the Host whether it has stopped capturing and tells the conversation as
   * soon as it has, without waiting for the recording to be saved. The first
   * question goes out at once, so the conversation continues about a second
   * after the person ends the recording.
   *
   * @param session The recording the bar asked the Host to end.
   */
  const confirmEnded = async (session: TeachingRecordingControlState, directControl = true) => {
    const config = getRuntimeConfig(), generation = followGeneration;
    if (!config || confirming.has(session.id)) return;
    confirming.add(session.id);
    try {
      for (let tick = 0; tick < maxConfirmTicks && generation === followGeneration; tick++) {
        if (tick) await new Promise(resolve => setTimeout(resolve, confirmTickMs).unref?.());
        if (generation !== followGeneration || removedSessions.has(session.id)) return;
        const output = await invokeRecording(config, session, { action: 'status' }, removalChecks).catch(() => null);
        if (generation !== followGeneration || removedSessions.has(session.id)) return;
        if (output === pluginRemoved) { dismissRemoved(session); return; }
        const match = output ? findSession(output, session.id) : undefined;
        if (!match) continue;
        if (endedForAnnounce(match.state) && announceFinished(session, match, directControl)) return;
        if (!['starting', 'recording', 'finalizing'].includes(String(match.state))) return;
      }
    } finally { confirming.delete(session.id); }
  };
  /**
   * Capture has ended and the Host is saving the recording. As in Doubao, the bar
   * and frame leave right away and the conversation continues now; the agent waits
   * for the saved recording when it calls the recording tool.
   *
   * @param session The recording that ended.
   * @param observed The state the Host reported for it, which is finalizing.
   */
  const leaveForEnding = (session: TeachingRecordingControlState, observed: Record<string, unknown> = { state: 'finalizing' }) => {
    endedSessions.add(session.id);
    if (!current || current.id === session.id) dispose(false);
    if (!announceFinished(session, observed)) void confirmEnded(session, false);
  };
  /** The request never reached the Host, which is still recording: bring the bar back with the error. */
  const reopenWithError = (session: TeachingRecordingControlState) => {
    endedSessions.delete(session.id);
    if (current) return;
    current = { ...session, state: 'recording' };
    controlError = session.labels.error ?? 'Recording control failed. Please try again.';
    syncRecordingFrame(true);
    createPanel();
  };
  const keepMainWindowVisible = () => {
    const main = getMainWindow();
    if (!main || main.isDestroyed()) return;
    // Starting Teach Mode must not turn the conversation window into a
    // background/minimized app. If macOS has already collapsed it during the
    // transition, restore it without activating it; the user's next click can
    // still move to another app normally.
    if (main.isMinimized()) main.restore();
    if (!main.isVisible()) main.showInactive();
  };
  syncFromHost = async () => {
    const session = current, config = getRuntimeConfig();
    if (!session || !config || syncing) return;
    syncing = true;
    const epoch = mutationEpoch, generation = followGeneration;
    try {
      const output = await invokeRecording(config, session, { action: 'status' }, removalChecks);
      if (generation !== followGeneration) return;
      // Removal is terminal for this ID even if a stop or discard closed the bar mid-request.
      if (output === pluginRemoved) { dismissRemoved(session); return; }
      if (current?.id !== session.id || epoch !== mutationEpoch) return;
      const candidates = [output.active, ...(Array.isArray(output.sessions) ? output.sessions : [])];
      const match = candidates.find(value => value && typeof value === 'object'
        && (value as { id?: unknown }).id === session.id) as { state?: string; startedAt?: string } | undefined;
      if (!match || !['starting', 'recording', 'finalizing'].includes(match.state ?? '')) {
        // Covers endings the bar did not request: the time or size limit, or a stop from the conversation.
        if (match) announceFinished(session, match as Record<string, unknown>);
        dispose(); return;
      }
      // Ended from the conversation or by a limit: leave now and tell the conversation.
      if (match.state === 'finalizing') { leaveForEnding(session, match as Record<string, unknown>); return; }
      if (match.state !== current.state || match.startedAt !== current.startedAt) {
        current = { ...current, state: match.state as TeachingRecordingControlState['state'],
          startedAt: match.startedAt ?? current.startedAt };
        syncRecordingFrame(current.state === 'recording');
        panel?.webContents.send(`${channel}:state`, current);
        confirmationPanel?.webContents.send(`${channel}:state`, current);
      }
    } catch { /* Keep the control usable during a temporary Host interruption. */ }
    finally { syncing = false; }
  };
  reportVisibility = visible => {
    const main = getMainWindow();
    if (main && !main.isDestroyed()) main.webContents.send(`${channel}:visible`, visible);
  };
  reportFinished = value => {
    pendingFinished.set(value.id, value);
    sendPendingFinishes();
  };
  ipcMain.removeAllListeners(`${channel}:finished-ack`);
  ipcMain.on(`${channel}:finished-ack`, (event, id: unknown) => {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || event.sender !== main.webContents
      || event.senderFrame !== main.webContents.mainFrame || typeof id !== 'string') return;
    pendingFinished.delete(id);
  });
  ipcMain.handle(`${channel}:update`, (event, value: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== getMainWindow()
      || event.senderFrame !== event.sender.mainFrame) return;
    // A route change, reload or main-window close must not end an active
    // recording. The Host owns its terminal state; verify it independently.
    if (value === null) { void syncFromHost(); return; }
    if (!validState(value)) return;
    // This recording's capture already ended; the Host may still list it as finalizing.
    if (endedSessions.has(value.id)) return;
    if (value.state === 'finalizing') { leaveForEnding(value, { state: 'finalizing', endReason: value.endReason }); return; }
    // The bar stands for capture that is already under way. While the Host is
    // still starting the recorder nothing is recorded, so neither the bar nor
    // the frame appears yet; the window sends the recording again once it runs.
    if (value.state === 'starting') return;
    recordingSeen.add(value.id);
    if (current?.id !== value.id) { dispose(); controlError = null; }
    current = value;
    keepMainWindowVisible();
    // The frame marks capture itself and goes once finalizing begins.
    syncRecordingFrame(true);
    if (!panel) createPanel();
    if (panel && !panel.isDestroyed() && !panel.webContents.isLoading()) panel.webContents.send(`${channel}:state`, value);
    if (confirmationPanel && !confirmationPanel.isDestroyed() && !confirmationPanel.webContents.isLoading())
      confirmationPanel.webContents.send(`${channel}:state`, value);
    if (panel?.isVisible()) reportVisibility(true);
  });
  ipcMain.handle(`${channel}:ready`, event => {
    const source = event.sender === panel?.webContents ? panel
      : event.sender === confirmationPanel?.webContents ? confirmationPanel : null;
    if (!source || event.senderFrame !== source.webContents.mainFrame || !current) return;
    source.webContents.send(`${channel}:state`, current);
    // A bar reopened after a failed request shows why.
    if (controlError) {
      source.webContents.send(`${channel}:feedback`, { busy: false, error: controlError });
      if (source === panel) setConfirming(true);
    }
  });
  ipcMain.on(`${channel}:confirm`, (event, open: unknown) => {
    if ((event.sender !== panel?.webContents && event.sender !== confirmationPanel?.webContents)
      || event.senderFrame !== event.sender.mainFrame) return;
    setConfirming(open === true || Boolean(controlError));
  });
  ipcMain.on(`${channel}:action`, (event, action: unknown) => {
    const fromBar = event.sender === panel?.webContents;
    const fromConfirmation = event.sender === confirmationPanel?.webContents;
    if ((!fromBar && !fromConfirmation) || event.senderFrame !== event.sender.mainFrame
      || !current || !action || typeof action !== 'object') return;
    const value = action as Record<string, unknown>;
    if (value.id !== current.id || (value.action !== 'stop' && value.action !== 'cancel')) return;
    if (fromConfirmation && value.action !== 'cancel') return;
    const session = current, config = getRuntimeConfig(), requested = value.action;
    if (!config) return;
    const generation = followGeneration;
    mutationEpoch++;
    controlError = null;
    // The request's response waits for saving, which can take minutes; the bar does not.
    endedSessions.add(session.id);
    dispose(false);
    // A stop is confirmed by asking the Host whether capture has stopped, not by the response.
    if (requested === 'stop') void confirmEnded(session);
    void invokeRecording(config, session, { action: requested, session_id: session.id }, removalChecks)
      .then(output => {
        if (generation !== followGeneration || removedSessions.has(session.id)) return;
        if (output === pluginRemoved) { dismissRemoved(session); return; }
        if (!['starting', 'recording', 'finalizing', 'ready', 'cancelled', 'failed'].includes(String(output.state)))
          throw new Error('Teach Mode returned an invalid recording state');
        // Only an ending counts: a discard removes the recording instead.
        if (requested === 'stop' && endedForAnnounce(output.state)) announceFinished(session, output, true);
        if (!savedOrGone(output.state) && output.state !== 'finalizing') void confirmEnded(session);
      })
      .catch(async () => {
        if (generation !== followGeneration || removedSessions.has(session.id)) return;
        let output = await invokeRecording(config, session, { action: 'status' }, removalChecks).catch(() => null);
        // An offline fallback can fail before a concurrent, bounded uninstall check finishes.
        const pending = !output && removalChecks.get(session.id);
        if (pending && await pending.catch(() => false)) output = pluginRemoved;
        if (generation !== followGeneration || removedSessions.has(session.id)) return;
        if (output === pluginRemoved) { dismissRemoved(session); return; }
        const match = output ? findSession(output, session.id) : undefined;
        if (!output || match?.state === 'starting' || match?.state === 'recording') { reopenWithError(session); return; }
        if (match && requested === 'stop') announceFinished(session, match, true);
      });
  });
}

function html(mode: 'bar' | 'confirm' = 'bar'): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${recordingControlsTitle}</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>
  *{box-sizing:border-box;-webkit-user-select:none;user-select:none}html,body{margin:0;height:100%;background:transparent;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;color:#fff}body{padding:3px;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:8px}
  .bar{width:148px;height:40px;flex:none;border:1px solid #3b3b3b;border-radius:20px;background:#505050;box-shadow:0 2px 4px #0003;display:flex;align-items:stretch;overflow:hidden}
  button{border:0;color:inherit;cursor:pointer;background:transparent;font:inherit;-webkit-app-region:no-drag}button:disabled{opacity:.45;cursor:default}
  .end{flex:1;display:flex;align-items:center;justify-content:center;gap:5px;min-width:0;padding:0 3px;color:#ff5959;font-size:12px;font-weight:600;white-space:nowrap}.end:hover:not(:disabled),.discard:hover:not(:disabled),.discard.active{background:#ffffff19}
  .stop{width:18px;height:18px;display:grid;place-items:center;border:1.5px solid #ff5959;border-radius:50%;flex:none}.stop:after{content:'';width:6px;height:6px;border-radius:1px;background:#ff5959}
  .time{font-variant-numeric:tabular-nums;letter-spacing:.1px}.time.warning{animation:pulse 1s infinite alternate}@keyframes pulse{to{opacity:.55}}
  .discard{width:36px;border-left:.5px solid #ffffff26;display:grid;place-items:center}.discard svg{width:18px;height:18px;stroke:#fff;fill:none;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
  .handle{-webkit-app-region:drag;cursor:grab;width:24px;border-left:.5px solid #ffffff26;display:flex;align-items:center;justify-content:center;user-select:none}.handle svg{width:10px;height:14px;stroke:#a0a0a0;fill:none;stroke-width:1.2;stroke-linecap:round}
  .confirm{display:none;width:276px;flex:none;padding:14px 14px 12px;border:1px solid #3b3b3b;border-radius:12px;background:#2f2f2f;box-shadow:0 4px 12px #0005}.confirm.open{display:block}
  .confirm-only .bar{display:none}.confirm-only .confirm{display:block}
  .confirm h1{margin:0 0 4px;font-size:13px;font-weight:600;line-height:18px}.confirm p{margin:0 0 12px;font-size:12px;line-height:17px;color:#c8c8c8}
  .error{display:none;width:276px;padding:10px;border-radius:8px;background:#2f2f2f;color:#ffb061;font-size:12px}.error.open{display:block}
  .actions{display:flex;justify-content:flex-end;gap:8px}.actions button{height:28px;padding:0 12px;border-radius:7px;font-size:12px;font-weight:500}
  .keep{background:#ffffff1f}.keep:hover{background:#ffffff2e}.drop{background:#e5484d}.drop:hover{background:#f05a5f}
  </style></head><body${mode === 'confirm' ? ' class="confirm-only"' : ''}><p id="error" class="error" role="alert"></p><div id="confirm" class="confirm" role="alertdialog" aria-labelledby="confirm-title" aria-describedby="confirm-message"><h1 id="confirm-title">确定要丢弃这段录制吗？</h1><p id="confirm-message">录到的内容会被删除，无法恢复。</p><div class="actions"><button id="keep" class="keep">继续录制</button><button id="drop" class="drop">丢弃录制</button></div></div><div class="bar"><button id="end" class="end" title="录制完成（最长 30 分钟）" aria-label="录制完成"><span class="stop"></span><span id="time" class="time">0:00</span></button><button id="discard" class="discard" title="丢弃录制" aria-label="丢弃录制" aria-haspopup="dialog"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 10v7M14 10v7"/></svg></button><div class="handle" title="拖动控制条" aria-label="拖动控制条"><svg viewBox="0 0 12 16"><path d="M2 4h8M2 8h8M2 12h8"/></svg></div></div><script>
  const bridge=window.teachingRecordingControls,$=id=>document.getElementById(id),end=$('end'),discard=$('discard'),time=$('time'),confirmBox=$('confirm'),separateConfirm=${mode === 'confirm' || confirmationPlatform === 'win32'};let state=null,busy=false;
  function setConfirm(open){if(separateConfirm){bridge.confirm(open);return}if(confirmBox.classList.contains('open')===open)return;confirmBox.classList.toggle('open',open);discard.classList.toggle('active',open);bridge.confirm(open)}
  function tick(){if(!state)return;const sec=state.state==='starting'?0:Math.max(0,Math.min(1800,Math.floor((Date.now()-Date.parse(state.startedAt))/1000)));const mm=String(Math.floor(sec/60)),ss=String(sec%60).padStart(2,'0');time.textContent=mm+':'+ss;time.classList.toggle('warning',sec>=1740);end.disabled=busy||state.state!=='recording';discard.disabled=busy||state.state==='finalizing';$('drop').disabled=busy;$('keep').disabled=busy}
  end.onclick=()=>{if(state)bridge.action({id:state.id,action:'stop'})};
  discard.onclick=()=>{if(state)setConfirm(separateConfirm?true:!confirmBox.classList.contains('open'))};
  $('keep').onclick=()=>setConfirm(false);
  $('drop').onclick=()=>{if(state)bridge.action({id:state.id,action:'cancel'})};
  document.addEventListener('keydown',event=>{if(event.key==='Escape')setConfirm(false)});
  function label(el,text){if(text){el.title=text;el.setAttribute('aria-label',text)}}
  bridge.subscribeFeedback(next=>{busy=next.busy;if(next.error)setConfirm(false);$('error').textContent=next.error||'';$('error').classList.toggle('open',Boolean(next.error));tick()});
  bridge.subscribe(next=>{state=next;const l=next.labels;label(end,l.stop);label(discard,l.discard);label(document.querySelector('.handle'),l.drag);if(l.confirmTitle)$('confirm-title').textContent=l.confirmTitle;if(l.confirmMessage)$('confirm-message').textContent=l.confirmMessage;if(l.confirmDiscard)$('drop').textContent=l.confirmDiscard;if(l.confirmCancel)$('keep').textContent=l.confirmCancel;tick()});setInterval(tick,1000);
  </script></body></html>`;
}
