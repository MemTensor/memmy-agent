/** Account channel module. */
import type { AccountChannel } from "@memmy/local-api-contracts";

/** Handles resolve desktop account channel. */
export function resolveDesktopAccountChannel(rawChannel = import.meta.env.MEMMY_ACCOUNT_CHANNEL): AccountChannel {
  return rawChannel?.trim().toLowerCase() === "email" ? "email" : "phone";
}
