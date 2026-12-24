import type { BrowserWindow } from "electron";

// loadFile can resolve for the HTML even when the sandbox rejected its preload.
// Keep the window hidden until both have loaded.
export async function loadSideDivePage(win: BrowserWindow, file: string, hash?: "pointer" | "marks") {
  const { webContents } = win;
  let failed = false;
  const onError = () => { failed = true; };
  webContents.once("preload-error", onError);
  try {
    await win.loadFile(file, hash ? { hash } : undefined);
    if (failed) throw Error("SideDive preload failed");
  } finally {
    webContents.removeListener("preload-error", onError);
  }
}
