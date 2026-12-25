const { ipcRenderer } = require("electron") as typeof import("electron");

let pending: ReturnType<typeof setTimeout> | undefined;
ipcRenderer.on("memmy:startup-progress", (_event, hint: string, slow: boolean) => {
  // Skip brief stages, but replace any pending stage immediately at the slow-start threshold.
  clearTimeout(pending);
  const showHint = () => {
    const label = document.querySelector(".hint");
    if (label && label.textContent !== hint) label.textContent = hint;
  };
  if (slow) showHint();
  else pending = setTimeout(showHint, 250);
});
export {};
