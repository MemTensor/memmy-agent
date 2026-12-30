/** Keep platform errors readable when Electron adds its IPC transport prefix. */
export function imConnectionErrorMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  message = message.trim().replace(/^(?:Error:\s*)?Error invoking remote method\s+['"][^'"]+['"]:\s*/u, "");
  return message.replace(/^Error:\s*/u, "").trim();
}
