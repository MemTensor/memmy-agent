/**
 * Which message to show the user when a project operation fails.
 *
 * The board and the sidebar have nowhere to render operation errors: `operationErrorsBySurface.sidebar` is
 * only rendered above the input box on the home page, so when deleting a project, stopping sharing or
 * leaving a project fails on the board, nothing shows up and the user only feels that the click did
 * nothing. These failures also go through a global notification, and the message is taken from here.
 *
 * A removal can also be refused because a collaboration project still binds the local project from another
 * account on this machine. The refusal carries those accounts so the message can name them; without them the
 * wording stays generic.
 */
import type { MessageKey, MessageValues } from "../i18n/messages.js";
import type { SharedProjectAccount, SharedProjectElsewhere } from "../api/memmy-agent-client.js";

const PROJECT_OPERATION_ERROR_MESSAGE_KEYS: Record<string, MessageKey> = {
  /** The current account still shares this project: stop sharing it first. */
  project_shared: "home.error.projectShared",
  /** Another account on this machine still shares it through a collaboration project: stop sharing there. */
  project_shared_elsewhere: "home.error.projectSharedElsewhereGeneric",
  /**
   * A leftover binding of this account whose shared project the cloud no longer lists. The removal re-reads the list
   * and retries by itself; this copy is only shown if that retry still leaves it shared.
   */
  project_shared_stale: "home.error.projectSharedElsewhere",
  project_directory_unavailable: "home.error.projectUnavailable",
  project_unavailable: "home.error.projectUnavailable",
  workspace_unavailable: "home.error.projectUnavailable",
  project_removed: "home.error.projectUnavailable",
  project_deleting: "home.error.projectDeleting",
  project_directory_not_empty: "home.error.projectNotEmpty",
  project_limit_reached: "home.error.projectLimit",
  project_registry_corrupt: "home.error.projectRegistry",
  /** A previous project operation is still running, such as backfilling a project after startup, so this is rejected. */
  project_mutation_conflict: "home.error.projectBusy",
  project_request_invalid: "home.error.generic",
  project_operation_failed: "home.error.generic",
  agent_gateway_unavailable: "home.error.network",
  network_unavailable: "home.error.network"
};

/** Fall back to a generic message when the error code is unknown; never show nothing. */
export function projectOperationErrorMessageKey(code: string | null | undefined): MessageKey {
  return (code && PROJECT_OPERATION_ERROR_MESSAGE_KEYS[code]) || "home.error.generic";
}

/**
 * Builds the message for a removal refused by another account's shared project, naming the accounts.
 *
 * @param sharedProject Accounts that still bind this local project, as reported by the agent gateway.
 * @param t Translation function of the active language.
 * @returns The message to show, or null when the response carried no usable accounts.
 */
export function projectSharedElsewhereMessage(
  sharedProject: SharedProjectElsewhere | undefined,
  t: (key: MessageKey, values?: MessageValues) => string
): string | null {
  if (!sharedProject || sharedProject.accounts.length === 0) {
    return null;
  }
  // Only the other accounts are named: a project the current account still shares has no "remove" entry in the
  // sidebar at all, so this message only ever appears when the current account no longer shares it.
  const named = sharedProject.accounts.filter(hasReadableLabel);
  const unnamed = sharedProject.accounts.length - named.length;
  if (named.length === 0) {
    // The profile this machine cached for that account is gone, so there is no name to show. A user id means
    // nothing to the person, so the message only says that another account is involved and what to do about it.
    return t("home.error.projectSharedElsewhereUnknown");
  }
  const accounts = formatSharedProjectAccounts(named, t);
  return unnamed > 0
    ? t("home.error.projectSharedElsewhereMixed", { accounts })
    : t("home.error.projectSharedElsewhere", { accounts });
}

/**
 * Whether an account can be named the way the account row in settings reads it.
 *
 * @param account Account reported by the agent gateway.
 * @returns True when at least a nickname or a masked identifier is known.
 */
function hasReadableLabel(account: SharedProjectAccount): boolean {
  return Boolean(account.nickname?.trim() || account.identifier?.trim());
}

/**
 * Reads an account the way the account row in settings does: nickname followed by the masked phone or email.
 *
 * @param accounts Accounts to name.
 * @param t Translation function of the active language.
 * @returns Account labels joined for one sentence.
 */
export function formatSharedProjectAccounts(
  accounts: readonly SharedProjectAccount[],
  t: (key: MessageKey, values?: MessageValues) => string
): string {
  return accounts
    .map((account) => {
      const nickname = account.nickname?.trim() ?? "";
      const identifier = account.identifier?.trim() ?? "";
      if (nickname && identifier) return `${nickname} ${identifier}`;
      return nickname || identifier;
    })
    .filter((label) => label.length > 0)
    .join(t("plugin.ui.format.separator"));
}
