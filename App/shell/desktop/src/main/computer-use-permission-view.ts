/** The host owns all state and actions; the view only renders the permission card. */
export function computerUsePermissionHtml(nonce: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
<title>Memmy 权限</title><style>
*{box-sizing:border-box}
html,body{width:100%;margin:0;background:transparent;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#353535}
html{height:100%;overflow:auto}
button{font:inherit;cursor:pointer}
button:disabled{cursor:default}
button:focus-visible,[draggable=true]:focus-visible{outline:2px solid #1685ee;outline-offset:2px}
.panel{width:100%;padding:12px;display:grid;grid-template-columns:32px minmax(0,1fr) auto;align-items:center;gap:10px;background:#e5e5e5;border:1px solid #bdbdbd;border-radius:17px;box-shadow:inset 0 1px #fff9}
.arrow{width:32px;height:40px;filter:drop-shadow(0 1px 1px #0005);pointer-events:none}
.panel:not(.side-dive) .side-dive-guide,.side-dive .shared-guide{display:none}
.picker .arrow,.picker .back,.picker .tile,.picker .message:empty{display:none}
.panel.picker{padding:15px;gap:12px;background:#f7f7f8;border-color:#c9c9ca;-webkit-app-region:drag}
.picker button{ -webkit-app-region:no-drag }
.picker .heading{grid-column:1/3;font-weight:600;font-size:15px;color:#222}
.picker .aftercare{grid-column:1/-1;flex-wrap:wrap;gap:6px 12px}
.picker .message{flex-basis:100%}
.picker .primary{margin-left:auto}
.steps{grid-column:1/-1;padding:0 0 0 20px;margin:0;font-size:13px;line-height:1.55;color:#333;overflow-wrap:anywhere}
.steps li+li{margin-top:8px}
.steps li::marker{font-weight:600;color:#126aca}
.steps li:empty{display:none}
.heading{min-width:0;padding:0;border:0;background:transparent;text-align:left;color:#616161;font-size:14px;font-weight:400;line-height:1.5;overflow-wrap:anywhere}
.heading:hover:not(:disabled){color:#484848}.heading:disabled{cursor:default}
.close{min-height:32px;padding:5px 10px;border:0;border-radius:7px;background:#dedede;color:#444;font-size:13px;white-space:nowrap}
.close:hover{background:#d3d3d3}
.back{width:32px;height:32px;border:0;border-radius:50%;background:#dedede;color:#444;display:grid;place-items:center;padding:0}
.back:hover{background:#d3d3d3}.back svg{width:11px;height:14px}
.tile{grid-column:2/-1;min-width:0;min-height:48px;padding:8px;border:1px solid #dcdae0;border-radius:6px;background:#f6f6f6;display:flex;align-items:center;gap:8px;user-select:none;cursor:grab;text-align:left}
.tile:active{cursor:grabbing}.tile[aria-disabled=true]{cursor:default}.tile:hover{background:#f8f8f8}
.tile img{flex:none;width:30px;height:30px;object-fit:contain;pointer-events:none}
.tile strong{min-width:0;overflow-wrap:anywhere;font-size:16px;line-height:1.5;font-weight:400;color:#343434}
.aftercare{grid-column:2/-1;min-width:0;display:flex;align-items:center;gap:10px;color:#666;font-size:13px;line-height:1.5}
.message{flex:1;min-width:0;overflow-wrap:anywhere}
.link{min-height:32px;padding:5px 2px;border:0;background:transparent;color:#555;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}
.link:disabled{opacity:.5}
.primary{min-height:32px;padding:5px 11px;border:0;border-radius:6px;background:#147ce9;color:#fff;white-space:nowrap;font-size:13px}
.primary:hover{background:#086bd5}.primary:disabled{opacity:.5;cursor:default}
@media(max-width:420px){.aftercare{grid-column:1/-1;flex-wrap:wrap}.message{flex-basis:100%}}
</style></head><body><main class="panel" role="dialog" aria-label="Memmy 权限">
<svg viewBox="0 0 64 80" class="arrow side-dive-guide" aria-hidden="true">
  <path d="M32 6Q34 6 36 9L57 34Q62 41 54 41H44V68Q44 74 38 74H26Q20 74 20 68V41H10Q2 41 7 34L28 9Q30 6 32 6Z" fill="#168775" stroke="white" stroke-width="4" />
  <path d="M27 61H37" stroke="#ffc078" stroke-width="5" stroke-linecap="round" />
</svg>
<svg class="arrow shared-guide" viewBox="0 0 64 80" aria-hidden="true"><path d="M32 4 5 37c-2 3 0 6 4 6h10v27c0 3 2 5 5 5h16c3 0 5-2 5-5V43h10c4 0 6-3 4-6L32 4Z" fill="#0785f5" stroke="#fff" stroke-width="4" stroke-linejoin="round"/></svg>
<button id="settings" class="heading" title="打开系统设置" disabled>正在读取权限</button>
<button id="close" class="close" title="关闭" aria-label="关闭">关闭</button>
<button id="back" class="back" title="返回 Memmy" aria-label="返回 Memmy"><svg viewBox="0 0 24 24" class="side-dive-guide" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round">
  <path d="M15.5 4.5 8 12 15.5 19.5" />
</svg><svg class="shared-guide" viewBox="0 0 21 28" aria-hidden="true"><path d="M15 4 6 14l9 10" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
<div id="helper-drag" class="tile" draggable="false" tabindex="0" role="button" aria-disabled="true" aria-label="Memmy"><img id="helper-icon" alt="" draggable="false" hidden><strong id="helper-name">Memmy</strong></div>
<ol class="steps" id="steps" hidden><li id="select"></li><li id="scope"></li><li id="confirm"></li></ol>
<div id="aftercare" class="aftercare"><span id="message" class="message" role="status" aria-live="polite">开启权限后，点击「重新检测」</span><button id="reopen" class="link" disabled>打开系统设置</button><button id="copyPath" class="link" title="列表中找不到时，复制程序路径后用系统设置的加号添加" disabled>复制程序路径</button><button id="primary" class="primary" disabled>重新检测</button></div>
</main><script nonce="${nonce}">
const bridge=window.computerUsePermissions, el=id=>document.getElementById(id);
let state=null,ready=false;
// Measure content, not the viewport: the host may cap its height to the display.
const panel=document.querySelector('.panel');
const tile=el('helper-drag');
function measure(){
  bridge.resize(Math.ceil(panel.getBoundingClientRect().height));
}
new ResizeObserver(measure).observe(panel);
const labels={accessibility:'辅助功能',screenRecording:'屏幕录制',inputMonitoring:'输入监控'};
const pickerPanes={screenRecording:'录屏与系统录音',inputMonitoring:'输入监控'};
function showSteps(picker,required,appName){
  el('steps').hidden=!picker||ready;
  if(!picker||ready)return;
  const control=required==='accessibility';
  const screen=required==='screenRecording';
  let select='点按列表下方的「＋」，选择 '+appName;
  let scope=screen?'请在上方的「录屏与系统录音」列表中开启权限':control
    ?'用「选取 App」指定可控制的应用，或用「覆盖系统保护」允许控制整台 Mac'
    :'在列表中允许此应用监控输入';
  let confirm='';
  if(control){
    select='点按「＋」，在「最近请求」中选择 '+appName+'。找不到时，点「选取 App…」并使用下方的程序路径';
    if(state.sideDiveControl){
      scope='点「选取 App」，选择要让 SideDive 操作的应用。只允许部分 App 也可以使用 SideDive';
      confirm='如需控制整台 Mac，可选择「覆盖系统保护」，按系统提示确认';
    }
  }
  el('select').textContent=select;
  el('scope').textContent=scope;
  el('confirm').textContent=confirm;
}
function render(){if(!state)return;
  const required=state.requiredPermission;
  const appName=state.appName||'Memmy';
  const picker=state.appPicker===true;
  const pane=required==='accessibility'?(state.deviceControlPane||labels.accessibility):pickerPanes[required];
  panel.classList.toggle('picker',picker);
  panel.classList.toggle('side-dive',Boolean(state.sideDiveControl));
  ready=!state.permissions.failure&&state.permissions[required]==='granted';
  el('settings').textContent=ready?appName+' 的权限已就绪，可以继续':picker
    ? pane
    : '将 '+appName+' 拖入「'+(required==='accessibility'?pane:labels[required])+'」列表，再开启权限';
  el('settings').disabled=state.busy||ready||state.permissions.failure==='helperPauseFailed';
  el('helper-name').textContent=appName;
  showSteps(picker,required,appName);
  tile.hidden=picker;
  tile.setAttribute('aria-label',picker?appName:'拖动 '+appName+' 到系统权限列表');
  const canDrag=Boolean(!picker&&state.canDragHelper&&!ready);
  tile.setAttribute('draggable',String(canDrag));
  tile.setAttribute('aria-disabled',String(!canDrag));
  if(state.helperIcon){el('helper-icon').src=state.helperIcon;el('helper-icon').hidden=false;}
  el('message').textContent=state.busy?'正在检测权限…':state.dragError||state.message||
    (picker?'':'开启权限后，点击「重新检测」');
  el('reopen').disabled=state.busy||ready||state.permissions.failure==='helperPauseFailed';
  el('copyPath').title=state.helperApp||'';
  el('copyPath').disabled=state.busy;
  el('primary').disabled=state.busy;
  el('primary').textContent=state.busy?'检测中…':ready?(state.canContinue?'继续任务':'完成'):'重新检测';

}
el('back').addEventListener('click',()=>bridge.act('later'));
el('close').addEventListener('click',()=>bridge.close());
document.addEventListener('keydown',event=>{if(event.key==='Escape')bridge.act('later')});
el('settings').addEventListener('click',()=>bridge.act(state.requiredPermission));
el('reopen').addEventListener('click',()=>bridge.act(state.requiredPermission));
el('copyPath').addEventListener('click',()=>bridge.act('copyPath'));
el('primary').addEventListener('click',()=>bridge.act(ready?'continue':'recheck'));
el('helper-drag').addEventListener('dragstart',event=>{event.preventDefault();if(tile.getAttribute('draggable')==='true'&&tile.getAttribute('aria-disabled')==='false')bridge.dragHelper()});
el('helper-drag').addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();bridge.act(state.requiredPermission)}});
bridge.subscribe(next=>{state=next;render()});
</script></body></html>`;
}
