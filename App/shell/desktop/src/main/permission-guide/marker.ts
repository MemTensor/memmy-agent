import { BrowserWindow } from 'electron';
import type { WindowFrame } from '../computer-use-settings-window.js';

// Reserve room for the halo outside the control. A glyph-sized plus/minus
// needs its pointer above it, away from the adjacent button.
export function guideMarkerBounds({ x, y, width, height }: WindowFrame): WindowFrame {
  if (width <= 20) return { x: x - 18, y: y - 49, width: width + 36, height: height + 65 };
  const left = width > 190;
  return { x: x - (left ? 50 : 16), y: y - 16, width: width + 66, height: height + 32 };
}

// The pointer is an independent, click-through panel. Never put an input
// surface (even a transparent one) over a system consent control.
export function createGuideMarker() {
  let marker: BrowserWindow | undefined;
  let ready = false;
  let target: WindowFrame | undefined;
  const paint = () => {
    if (!marker || marker.isDestroyed() || !ready) return;
    if (!target) { marker.hide(); return; }
    marker.setBounds(guideMarkerBounds(target), false);
    if (!marker.isVisible()) marker.showInactive();
  };
  return {
    update(frame?: WindowFrame) {
      target = frame;
      if (target && !marker) {
        marker = new BrowserWindow({
          type: 'panel', title: 'SideDive', width: 90, height: 60,
          show: false, transparent: true, hasShadow: false, frame: false, focusable: false,
          resizable: false, minimizable: false, maximizable: false, skipTaskbar: true,
          backgroundColor: '#00000000',
          webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        marker.setIgnoreMouseEvents(true);
        marker.setAlwaysOnTop(true, 'floating');
        marker.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        marker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        const current = marker;
        current.once('closed', () => { if (marker === current) { marker = undefined; ready = false; } });
        current.once('ready-to-show', () => { if (marker === current) { ready = true; paint(); } });
        const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
        <style>
        body{margin:0;overflow:hidden;pointer-events:none}
        div{position:fixed;inset:12px 46px 12px 12px;border:2px solid #bd660f;border-radius:9px;
          outline:2px solid #fff9ea;box-shadow:0 0 0 5px #f3b3546e,0 2px 9px #62390f2e}
        div:after{position:absolute;content:"";inset:-3px;border-radius:inherit;animation:ring 1.8s ease-out infinite}
        svg{position:fixed;right:2px;top:calc(50% - 14.5px);width:33px;height:29px;shape-rendering:crispEdges;
          filter:drop-shadow(1px 2px 0 #5e341859);animation:point 1.25s steps(4,end) infinite}
        @media(max-width:56px){
          div{inset:45px 14px 12px}
          svg{top:3px;left:calc(50% - 16.5px);rotate:-90deg;animation-name:down}
        }
        @media(min-width:257px){body{transform:scaleX(-1);height:100vh}}
        @keyframes point{50%{translate:-4px}}
        @keyframes down{50%{translate:0 4px}}
        @keyframes ring{0%{box-shadow:0 0 0 1px #e59938a1}60%,100%{box-shadow:0 0 0 8px transparent}}
        @media(prefers-reduced-motion:reduce){svg,div:after{animation:none}}</style>
        <div></div><svg viewBox="0 0 34 30" xmlns="http://www.w3.org/2000/svg">
        <path fill="#4c2c16" d="M0 12h4V8h4V4h5V0h6v7h11v3h4v10h-4v3H19v7h-6v-4H8v-4H4v-4H0Z"/>
        <path fill="#f19630" d="M3 14h4v-4h4V6h5v4h12v3h3v4h-3v3H16v4h-5v-4H7v-4H3Z"/>
        <path fill="#ffcf62" d="M3 14h4v-4h4V6h5v4h12v3h3v2H16v5h-5v-4H3Z"/>
        <path fill="#fff6be" d="M7 12h4V8h4v4h10v2H7Z"/></svg>`;
        void current.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => { if (!current.isDestroyed()) current.destroy(); });
      }
      paint();
    },
    close() {
      if (marker && !marker.isDestroyed()) marker.destroy();
      marker = undefined;
    },
  };
}
