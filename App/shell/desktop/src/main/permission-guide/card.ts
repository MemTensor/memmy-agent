import type { PermissionPanelState } from '../computer-use-onboarding.js';
import type { SettingsHint } from '../computer-use-settings-window.js';

type State = PermissionPanelState & { appName: string; hint?: SettingsHint };
type Step = 'list' | 'search' | 'path' | 'repair' | 'blocked' | 'error';
type Action = Step | 'back' | 'copy' | 'settings' | 'recheck' | 'later';
type Button = [Action, string, ('primary' | 'quiet')?];
type Page = [string, string, Button[]];
const bridge = (window as Window & typeof globalThis & { computerUsePermissions: {
  subscribe(callback: (value: State) => void): void;
  act(action: string): Promise<unknown>;
  resize(height: number): void;
  close(): void;
} }).computerUsePermissions;
const $ = (id: string) => document.getElementById(id)!;
const escapeText = (text: string) => {
  const span = document.createElement('span');
  span.textContent = text;
  return span.innerHTML;
};
const confirmations = [
  '读取、更改、删除和导出你的所有数据',
  '查看隐藏和最近删除的照片',
  '查看历史记录并以你的身份浏览网站',
  '控制 Mac、App 和设置',
  '读取并监控所有内容',
];
const list = (...items: string[]) => '<ol>' + items.map(item => '<li><span>' + item + '</span></li>').join('') + '</ol>';
const box = (s: string) => '<div class="box">' + s + '</div>';
const back: Button = ['back', '‹ 返回上一步', 'quiet'];
const check: Button = ['recheck', '重新检测', 'quiet'];
const instructions: Button = ['list', '查看授权说明', 'quiet'];
const plus = '<kbd>＋</kbd>';
const full = '<b>「覆盖系统保护」</b>';
let state: State;
let step: Step = 'list';
const trail: Step[] = [];
let copyState: 'waiting' | 'done' | 'failed' = 'waiting';
let copyId = 0;
let lastRender = '';
let lastDetected: Step | undefined;
let screenHint: SettingsHint['step'] | undefined;
let previousHint: SettingsHint['step'] | undefined;
let located = false;

const guideHint = () => state.requiredPermission === 'screenRecording' ? screenHint : state.hint?.step;
const isPickerStep = () => step === 'search' || step === 'path';

function controlInstructions(name: string): Page {
  const rows = confirmations.map(label => '<li>' + label + '</li>').join('');
  const bars = confirmations.map(() => '<i></i>').join('');
  return ['在系统设置中为 ' + state.appName + ' 授权',
    `<div class="box">
      <strong>SideDive 需要控制<span class="scope-label">整台 Mac 和所有 App</span></strong>
      <p>授权后，${name} 可访问所有数据并记录键盘输入。请仅在信任 ${name} 时继续</p>
    </div>
    <ol class="flow">
      <li class="item"><div>点列表下方的 ${plus}，<span class="clause">从「最近请求」选 ${name}</span></div></li>
      <li class="item"><div>确认是 ${name}，<span class="clause">点左下角${full}</span></div></li>
      <li class="item">
        <details id="permissions">
          <summary>核对 <b class="link">5 项操作</b>，<span class="clause">同意后逐项点右侧的<b>「好」</b></span></summary>
          <div class="ack" hidden><span id="count"></span><span class="meter" aria-hidden="true">${bars}</span></div>
          <ol class="review">${rows}</ol>
        </details>
      </li>
      <li class="item"><div>点<b class="action-name">「允许系统与 App 保护覆盖」</b><span class="clause">并验证身份</span></div></li>
    </ol>`, [['recheck', '重新检测', 'primary']]];
}

function helpMenu() {
  const help = document.createElement('details');
  help.id = 'help';
  const name = escapeText(state.appName);
  help.innerHTML = `<summary>遇到问题</summary><div class="answers">
    <details name="fix" id="missing">
      <summary>「最近请求」里找不到 ${name}</summary>
      <p>点「选取 App…」，搜索并选中正在运行的 ${name}，点「打开」</p>
      <button class="quiet" data-action="search">按名称搜索</button>
      <button class="quiet" data-action="path">按路径添加</button>
    </details>
    <details name="fix">
      <summary>列表里已有 ${name}，或误选了「选取 App」</summary>
      <p>先点「重新检测」。如果只授权了部分 App，请移除 ${name} 后重新添加，再选${full}</p>
      <p>移除会清除 ${name} 原有的设备控制权限</p>
      <button class="quiet" data-action="repair">查看重新设置方法</button>
    </details>
  </div>`;
  return help;
}

// Only an observed system control can move the highlight. The five acknowledgements
// are not an OS permission grant, which is verified independently by the host.
function updateControlGuide(first: boolean) {
  const found = state.hint?.step;
  const flags = found === 'review' ? state.hint?.checked : undefined;
  // Before the first observation show where to start. A lost reading later
  // must not suggest that Settings has returned to the add button.
  if (found) located = true;
  let active = -1;
  if (found === 'review') active = flags?.every(Boolean) ? 3 : 2;
  else if (found === 'scope') active = 1;
  else if (!located || found === 'add' || found === 'recent' || found === 'browse') active = 0;
  document.querySelectorAll<HTMLElement>('.flow > .item').forEach((node, index) => {
    node.classList.toggle('current', index === active);
    node.classList.toggle('past', index < active);
    if (index === active) node.setAttribute('aria-current', 'step');
    else node.removeAttribute('aria-current');
  });
  if (first || found !== previousHint) {
    if (found === 'review') ($('permissions') as HTMLDetailsElement).open = true;
    if (found === 'browse') {
      ($('help') as HTMLDetailsElement).open = true;
      ($('missing') as HTMLDetailsElement).open = true;
    } else if (found === 'scope' || found === 'review') ($('help') as HTMLDetailsElement).open = false;
  }
  const next = flags?.indexOf(false);
  const style = (index: number) => flags?.[index] ? 'done' : index === next ? 'next' : '';
  document.querySelectorAll('.review li').forEach((node, i) => { node.className = style(i); });
  document.querySelectorAll('.meter i').forEach((node, i) => { node.className = style(i); });
  document.querySelector<HTMLElement>('.ack')!.hidden = !flags;
  $('count').textContent = flags ? '已确认 ' + flags.filter(Boolean).length + ' / 5' : '';
}

function copyNotice(path: boolean) {
  const value = path ? state.helperApp : state.appName;
  const result = copyState === 'done' ? path ? '✓ 已复制程序路径' : '✓ 已复制名称「' + escapeText(value) + '」' :
    copyState === 'failed' ? '请手动复制 ' + escapeText(value) : '正在复制…';
  return '<div class="copy ' + copyState + '" role="status">' + result +
    (copyState === 'waiting' ? '' : '<button class="quiet" data-action="copy">重新复制</button>') + '</div>';
}

function page(): Page {
  const control = state.requiredPermission === 'accessibility';
  const name = '<b class="name">' + escapeText(state.appName) + '</b>';
  const found = guideHint();
  const picker = found === 'search' || found === 'open';
  const missing: Button = ['search', '列表里没有 ' + state.appName];
  const lead = (text: string) => '<span class="hint">' + text + '</span>';
  switch (step) {
    case 'list':
      if (!control) return ['打开 ' + state.appName + ' 的屏幕录制',
        found === 'add' ? '<p>点列表下方的 ' + plus + '，在选择窗口里找到 ' + name + '</p>' :
          '<p>找到 ' + name + '，打开这一行右侧的开关</p><p class="end">如系统提示退出并重新打开，请按提示操作</p>', [missing, check]];
      return controlInstructions(name);
    case 'search':
    case 'path': {
      const path = step === 'path';
      const first = picker ? '' : control ? '点「选取 App…」，' : '点 ' + plus + '，';
      if (found === 'open') return ['打开 ' + state.appName,
        '<p>确认选中的是 ' + name + '，点右下角「打开」</p>' +
        (control ? lead('接着选「覆盖系统保护」') : lead('回到列表打开开关')), [control ? instructions : check, back]];
      const lines = path ? [
        first + '在选择窗口按 <kbd>⇧⌘G</kbd>',
        '按 <kbd>⌘V</kbd> 粘贴路径，回车后点「打开」',
      ] : [
        first + '在搜索框按 <kbd>⌘V</kbd>',
        '选中 ' + name + '，点「打开」',
      ];
      lines.push(control ? '点左下角' + full : '回到列表，打开 ' + name + ' 的开关');
      const toggle: Button = path ? ['search', '改用名称搜索'] : ['path', '重名或搜不到？改用路径'];
      return [path ? '按路径添加 ' + state.appName : '添加 ' + state.appName,
        list(...lines) + copyNotice(path), [toggle, back, check]];
    }
    case 'repair':
      return [found === 'minus' ? '点减号移除 ' + state.appName : '重新设置设备控制',
        list('选中列表里的 ' + name + '，点下方的 <kbd>−</kbd>',
          '点 ' + plus + ' 重新添加 ' + name, '选择' + full) +
        box('移除会清空 ' + name + ' 原有的控制权限，其他应用不受影响'),
        [['list','重新添加'], back, check]];
    case 'blocked':
      return ['设备控制尚未生效', '<p>已允许控制整台 Mac，但鼠标和键盘输入尚未生效</p>' +
        box('若重新检测后仍未生效，请回到权限弹窗，退出并重新打开 Memmy'),
        [['later','返回权限弹窗'], check]];
    case 'error':
      return ['暂时无法打开系统设置', '<p>请在「隐私与安全」中打开「' +
        (control ? '系统与 App 保护覆盖' : '录屏与系统录音') + '」</p>',
        [['settings','重新打开系统设置','primary'], ['list','查看操作说明','quiet']]];
  }
}

function render() {
  // Publish the screen picker instructions and clipboard result together.
  if (state.requiredPermission === 'screenRecording' && isPickerStep() && copyState === 'waiting') return;
  // Passive polling must not collapse details, reset scroll or steal focus.
  const control = state.requiredPermission === 'accessibility' && step === 'list';
  const key = JSON.stringify([step, state.requiredPermission, state.appName, state.helperApp,
    control ? null : guideHint(), step === 'error' ? state.message : '', copyState]);
  const changed = key !== lastRender;
  if (changed) {
    lastRender = key;
    const [title, content, buttons] = page();
    $('guide').classList.toggle('control', control);
    $('kind').textContent = 'SideDive · ' + (state.requiredPermission === 'accessibility' ? '设备控制' : '屏幕录制');
    $('content').innerHTML = '<h2 id="title">' + escapeText(title) + '</h2>' + content;
    $('actions').replaceChildren(...buttons.map(([action, label, style]) => {
      const node = document.createElement('button');
      node.dataset.action = action;
      node.className = style ?? '';
      node.textContent = label;
      return node;
    }));
    if (control) $('actions').prepend(helpMenu());
  }
  if (control) updateControlGuide(changed);
  document.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach(node => { node.disabled = state.busy; });
  const unreadable = control && state.hint?.step === 'review' && !state.hint.checked;
  const message = state.busy ? '正在检测权限…' : step === 'error' ? '' :
    state.message || (unreadable ? '暂时无法读取确认进度，请以系统设置为准' : '');
  $('message').textContent = message;
  $('message').hidden = !message;
}

async function copy() {
  const id = ++copyId;
  copyState = 'waiting';
  render();
  const ok = await bridge.act(step === 'path' ? 'copyPath' : 'copyName').catch(() => false);
  if (copyId !== id) return;
  const showResult = () => {
    if (copyId !== id) return;
    copyState = ok === true ? 'done' : 'failed';
    render();
  };
  if (state.requiredPermission !== 'screenRecording' || !document.startViewTransition) {
    showResult();
    return;
  }
  // Keep the previous card visible until Electron has room for the new one.
  const transition = document.startViewTransition(async () => {
    showResult();
    if (reportHeight() <= window.innerHeight) return;
    await new Promise<void>(resolve => {
      function done() {
        clearTimeout(timeout);
        window.removeEventListener('resize', done);
        resolve();
      }
      // A small work area can cap the height without resizing the window.
      const timeout = window.setTimeout(done, 120);
      window.addEventListener('resize', done);
    });
  });
  void transition.ready.then(() => transition.skipTransition(), () => undefined);
}

function go(next: Step, returning = false) {
  if (!returning && step !== next) {
    if (next === 'list') trail.length = 0;
    else if (!(['path','search'].includes(next) && ['path','search'].includes(step))) {
      if (trail.length > 12) trail.shift();
      trail.push(step);
    }
  }
  const changed = next !== step;
  step = next;
  if (changed) {
    ++copyId;
    window.scrollTo(0, 0);
    if (step === 'search' || step === 'path') { void copy(); return; }
  }
  render();
}

document.addEventListener('click', event => {
  const action = (event.target as HTMLElement).closest('button')?.dataset.action as Action | undefined;
  if (!action || state.busy) return;
  if (action === 'back') go(trail.pop() ?? 'list', true);
  else if (action === 'copy') void copy();
  else if (action === 'recheck' || action === 'later') void bridge.act(action);
  else if (action === 'settings') { go('list'); void bridge.act(state.requiredPermission); }
  else go(action);
});
$('close').addEventListener('click', () => bridge.close());
document.addEventListener('keydown', event => { if (event.key === 'Escape') bridge.close(); });
function reportHeight() {
  const height = Math.ceil(document.body.getBoundingClientRect().height);
  bridge.resize(height);
  return height;
}
new ResizeObserver(reportHeight).observe(document.body);

function detected(value: State): Step | undefined {
  if (value.openFailed) return 'error';
  if (value.permissions.controlStatus === 'inputBlocked') return 'blocked';
  if (value.permissions[value.requiredPermission] === 'granted') return;
  switch (value.hint?.step) {
    case 'add': return 'list';
    case 'screen': return 'list';
    case 'recent': case 'browse': case 'scope': case 'review': return 'list';
    case 'search': case 'open': return 'search';
    case 'existing': case 'minus': return 'repair';
    default: return value.permissions.controlStatus === 'reset' ? 'repair' : undefined;
  }
}

bridge.subscribe(next => {
  const prior = state;
  state = next;
  const screenRecording = next.requiredPermission === 'screenRecording';
  const permissionChanged = prior?.requiredPermission !== next.requiredPermission;
  if (permissionChanged) screenHint = undefined;
  const before = screenHint;
  if (screenRecording && next.hint) screenHint = next.hint.step;
  const suggested = detected(next);
  // An unreadable sheet has no progress. Keep the current instructions,
  // but clear the live ticks and don't overwrite a manually chosen path.
  const switched = suggested && (suggested !== lastDetected || permissionChanged ||
    (suggested === 'list' && previousHint !== next.hint?.step));
  // Refocusing Settings can expose the same list again before the user opens
  // the picker. Return from the manual instructions only after seeing it open.
  const stillOnScreenList = screenRecording && !permissionChanged && isPickerStep() && suggested === 'list' &&
    before !== 'search' && before !== 'open';
  if (suggested && switched && !stillOnScreenList && !(suggested === 'search' && step === 'path')) go(suggested);
  else if (!suggested && prior?.permissions.controlStatus && !next.permissions.controlStatus &&
    (step === 'repair' || step === 'blocked')) go('list');
  else render();
  previousHint = next.hint?.step;
  if (suggested) lastDetected = suggested;
  else if (!next.hint && lastDetected !== 'search') lastDetected = undefined;
});
