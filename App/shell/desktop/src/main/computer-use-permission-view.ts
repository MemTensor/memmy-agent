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
.grip{width:32px;height:40px;display:grid;place-items:center;-webkit-app-region:drag;user-select:none}
.grip::before{content:'';width:16px;height:24px;background:radial-gradient(circle,#858585 2px,transparent 2.2px) 0 0/8px 8px}
.heading{min-width:0;padding:0;border:0;background:transparent;text-align:left;color:#616161;font-size:14px;font-weight:400;line-height:1.5;white-space:pre-line;overflow-wrap:anywhere}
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
<div class="grip" title="拖动此处移动引导窗"></div>
<button id="settings" class="heading" title="打开系统设置" disabled>请打开对应的系统权限页面，添加 Memmy。</button>
<button id="close" class="close" title="关闭" aria-label="关闭">关闭</button>
<button id="back" class="back" title="返回 Memmy" aria-label="返回 Memmy"><svg viewBox="0 0 21 28" aria-hidden="true"><path d="M15 4 6 14l9 10" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
<div id="helper-drag" class="tile" draggable="false" tabindex="0" role="button" aria-disabled="true" aria-label="拖动 Memmy 到系统权限列表"><img id="helper-icon" alt="" draggable="false" hidden><strong>Memmy</strong></div>
<div id="aftercare" class="aftercare"><span id="message" class="message" role="status" aria-live="polite">开启权限后，点击“重新检测”。</span><button id="reopen" class="link" disabled>打开系统设置</button><button id="copyPath" class="link" title="列表中找不到时，复制程序路径后用系统设置的加号添加" disabled>复制程序路径</button><button id="primary" class="primary" disabled>重新检测</button></div>
</main><script nonce="${nonce}">
const bridge=window.computerUsePermissions, el=id=>document.getElementById(id);
let state=null,ready=false;
// Measure content, not the viewport: the host may cap its height to the display.
const panel=document.querySelector('.panel');
new ResizeObserver(()=>bridge.resize(Math.ceil(panel.getBoundingClientRect().height))).observe(panel);
const labels={accessibility:'辅助功能',screenRecording:'屏幕录制',inputMonitoring:'输入监控'};
function render(){if(!state)return;
  const required=state.requiredPermission;
  ready=!state.permissions.failure&&state.permissions[required]==='granted';
  const hint=required==='accessibility'
    ? '若权限列表中已有 Memmy，请先选中该行，点击「−」移除。\\n将下方图标拖入列表，再打开右侧开关。'
    : labels[required]+'的旧授权若已失效，请选中并点「−」移除。\\n再拖入下方图标并打开开关。没有「−」时请按系统提示操作。';
  el('settings').textContent=ready?'Memmy 的权限已就绪，可以继续':
    state.permissions.failure?'请打开「'+labels[required]+'」检查 Memmy 的权限。':hint;
  el('settings').disabled=state.busy||ready||state.permissions.failure==='helperPauseFailed';
  el('helper-drag').draggable=Boolean(state.canDragHelper&&!ready);
  el('helper-drag').setAttribute('aria-disabled',String(!state.canDragHelper||ready));
  if(state.helperIcon){el('helper-icon').src=state.helperIcon;el('helper-icon').hidden=false;}
  el('message').textContent=state.busy?'正在检测权限…':state.dragError||state.message||'开启权限后，点击“重新检测”。';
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
el('helper-drag').addEventListener('dragstart',event=>{event.preventDefault();if(el('helper-drag').getAttribute('aria-disabled')==='false')bridge.dragHelper()});
el('helper-drag').addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();bridge.act(state.requiredPermission)}});
bridge.subscribe(next=>{state=next;render()});
</script></body></html>`;
}
