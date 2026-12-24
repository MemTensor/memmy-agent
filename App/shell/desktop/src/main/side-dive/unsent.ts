export type RecoveryAction = "edit" | "retry";
export type RecoveryOffer = { id: number; action: RecoveryAction };

// An edit invalidates the old offer even when the user later deletes the
// new draft. The renderer can redeem a number, never supply retry text.
export class UnsentInstruction {
  private next = 0;
  private text = "";
  private offer?: RecoveryOffer;

  begin(text: string) {
    this.text = text;
    this.offer = undefined;
  }
  clear() {
    this.begin("");
  }
  fail(text: string, action?: RecoveryAction): RecoveryOffer | undefined {
    if (!text || text !== this.text || this.offer || (action !== "edit" && action !== "retry")) return;
    return (this.offer = { id: ++this.next, action });
  }
  retry(id: unknown, eligible: boolean): string | undefined {
    if (this.offer?.action !== "retry" || this.offer.id !== id) return;
    const text = this.text;
    this.clear();
    return eligible ? text : undefined;
  }
}
