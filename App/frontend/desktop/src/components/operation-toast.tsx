import { StatusToast } from "./status-toast.js";

/** Brief operation feedback floating above the page without moving its content. */
export function OperationToast(props: { message: string; onDismiss: () => void }) {
  return <StatusToast className="operation-toast" variant="success" message={props.message} onDismiss={props.onDismiss} />;
}
