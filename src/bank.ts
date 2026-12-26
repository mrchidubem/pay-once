/** What the bank says about one transfer. "failed" is final: the money did not move. */
export type Answer = { status: "success" } | { status: "pending" } | { status: "failed"; reason: string };

export type Transfer = { reference: string; recipient: string; amountMinor: number };

export interface Bank {
  /**
   * Must treat a reference it has seen before as the same transfer, whatever became of it, and never move money
   * for it again. Throw only when the outcome is unknown: a timeout, a dropped connection, a 500.
   */
  transfer(transfer: Transfer): Promise<Answer>;
  /** null means the bank has never heard of this reference. */
  lookup(reference: string): Promise<Answer | null>;
}
