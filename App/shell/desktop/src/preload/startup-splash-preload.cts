const { ipcRenderer } = require("electron") as typeof import("electron");

let pending: ReturnType<typeof setTimeout> | undefined;
let clock: ReturnType<typeof setInterval> | undefined;
ipcRenderer.on("memmy:startup-progress", (_event, hint: string, startedAt: number | null) => {
  // Skip brief intermediate stages without slowing down startup or restarting the spinner.
  clearTimeout(pending);
  pending = setTimeout(() => {
    const label = document.querySelector(".hint");
    if (label && label.textContent !== hint) label.textContent = hint;
  }, 250);

  if (startedAt === null || clock !== undefined) return;
  const elapsed = document.querySelector<HTMLElement>(".elapsed");
  const seconds = document.getElementById("seconds");
  if (!elapsed || !seconds) return;
  const tick = () => { seconds.textContent = String(Math.floor((Date.now() - startedAt) / 1000)); };
  tick();
  elapsed.hidden = false;
  clock = setInterval(tick, 1000);
});
export {};
