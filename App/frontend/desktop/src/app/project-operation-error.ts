/**
 * Which message to show the user when a project operation fails.
 *
 * The board and the sidebar have nowhere to render operation errors: `operationErrorsBySurface.sidebar` is
 * only rendered above the input box on the home page, so when deleting a project, stopping sharing or
 * leaving a project fails on the board, nothing shows up and the user only feels that the click did
 * nothing. These failures also go through a global notification, and the message is taken from here.
 */
import type { MessageKey } from "../i18n/messages.js";

const PROJECT_OPERATION_ERROR_MESSAGE_KEYS: Record<string, MessageKey> = {
  /** The current account still shares this project: stop sharing it first. */
  project_shared: "home.error.projectShared",
  /** Another account on this machine still shares it through a collaboration project: stop sharing there. */
  project_shared_elsewhere: "home.error.projectSharedElsewhere",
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
