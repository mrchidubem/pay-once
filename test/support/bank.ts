import type { Answer, Bank, Transfer } from "../../src/index.ts";

/** How the next transfer goes wrong, or doesn't. */
export type Mood =
  | "pays"
  | "refuses"
  | "is slow" // accepts it, and answers "pending"
  | "pays, but the answer is lost"
  | "is unreachable"; // the request never arrived

/** A pretend bank that keeps the one promise a real one must: a reference is never paid twice. */
export class PretendBank implements Bank {
  readonly transfers = new Map<string, { transfer: Transfer; answer: Answer }>();
  /** Every time money really moved. */
  readonly moved: Transfer[] = [];
  calls = 0;
  mood: Mood | (() => Mood) = "pays";
  /** Runs while the request is on its way, before the bank reads it. */
  onTheWay: (transfer: Transfer) => Promise<void> = async () => {};

  async transfer(transfer: Transfer): Promise<Answer> {
    this.calls++;
    const mood = typeof this.mood === "function" ? this.mood() : this.mood;
    await this.onTheWay(transfer);
    if (mood === "is unreachable") throw new Error("connect ETIMEDOUT");
    const seen = this.transfers.get(transfer.reference);
    if (seen) return seen.answer;
    if (mood === "refuses") return this.settle(transfer, { status: "failed", reason: "account closed" });
    if (mood === "is slow") return this.settle(transfer, { status: "pending" });
    const answer = this.settle(transfer, { status: "success" });
    if (mood === "pays, but the answer is lost") throw new Error("socket hang up");
    return answer;
  }

  async lookup(reference: string): Promise<Answer | null> {
    return this.transfers.get(reference)?.answer ?? null;
  }

  /** The bank makes up its mind about a transfer, or changes it. */
  settle(transfer: Transfer, answer: Answer): Answer {
    this.transfers.set(transfer.reference, { transfer, answer });
    if (answer.status === "success") this.moved.push(transfer);
    return answer;
  }
}
