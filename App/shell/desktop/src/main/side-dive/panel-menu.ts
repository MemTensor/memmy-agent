import { Menu, type BrowserWindow, type ContextMenuParams } from "electron";

// The panel has one editable field. Never delegate these roles to the
// application's key window, which can be different for an NSPanel.
export class PanelMenu {
  private active?: Menu;
  private generation = 0;
  constructor(
    private panel: BrowserWindow,
    private origin: string,
    private en: boolean,
    private current: () => boolean,
    private pause: (open: boolean) => void,
    private track: (command: "beginMenu" | "ownsMenu") => boolean,
  ) {}

  get open() {
    return !!this.active;
  }

  show(params: ContextMenuParams) {
    if (this.active || !params.isEditable || params.formControlType !== "text-area") return;
    const panel = this.panel;
    const frame = params.frame;
    if (!frame || params.pageURL !== this.origin || params.frameURL !== this.origin) return;
    const valid = () =>
      !panel.isDestroyed() && panel.isVisible() && this.current() && !panel.webContents.isDestroyed() &&
      panel.webContents.mainFrame === frame && panel.webContents.getURL() === this.origin;
    if (!valid() || !panel.isFocused()) return;
    const flags = params.editFlags;
    const generation = ++this.generation;
    let tracked = false;
    const sameOwner = () => tracked && this.track("ownsMenu");
    const item = (command: "cut" | "copy" | "paste", label: string, enabled: boolean) => ({
      label,
      enabled: enabled === true,
      click: () => {
        if (enabled !== true || this.active !== menu || this.generation !== generation) return;
        if (!valid() || !panel.isFocused()) return;
        if (tracked && !sameOwner()) return;
        panel.webContents[command]();
      },
    });
    let menu: Menu;
    try {
      menu = Menu.buildFromTemplate([
        item("cut", this.en ? "Cut" : "剪切", flags.canCut),
        item("copy", this.en ? "Copy" : "复制", flags.canCopy),
        item("paste", this.en ? "Paste" : "粘贴", flags.canPaste),
      ]);
    } catch {
      return;
    }
    const closed = () => {
      if (this.active !== menu) return;
      this.active = undefined;
      if (!valid()) return;
      const refocus = panel.isFocused() && sameOwner();
      panel.webContents.send("side-dive:menu", false, refocus);
      this.pause(false);
    };
    this.active = menu;
    try {
      tracked = this.track("beginMenu");
      this.pause(true);
      panel.webContents.send("side-dive:menu", true);
      menu.popup({ window: panel, callback: closed });
    } catch {
      closed();
    }
  }

  destroy() {
    const menu = this.active;
    this.active = undefined;
    this.generation++;
    if (menu && !this.panel.isDestroyed()) {
      try {
        menu.closePopup(this.panel);
      } catch {
        // Closing the window still takes priority over a failed popup.
      }
    }
  }
}
