import type { Pool, PoolClient } from "pg";
import type { Answer, Bank } from "./bank.ts";

export type { Answer, Bank, Transfer } from "./bank.ts";

type Payout = {
  id: string;
  key: string;
  recipient: string;
  amount_minor: string; // pg returns bigint as text; the schema keeps it inside JavaScript's exact range
  status: "ready" | "paying" | "paid" | "stopped";
  attempt: number;
  hold: boolean;
};

export type Outcome =
  | "paid"
  | "waiting" // the bank has it, or may have it: ask again later, never guess
  | "failed" // the bank refused and the money is back in the pool
  | "not_yours" // someone else has it, it is finished, or it isn't time to try again
  | "ignored"; // news that changes nothing

export type Options = {
  /** How long a payout may stay in "paying" before the sweep asks the bank about it. */
  stuckAfterSeconds?: number;
  /** How long to wait after hearing a refusal before trying again. */
  retryAfterSeconds?: number;
  maxAttempts?: number;
  log?: (message: string, error: unknown) => void;
};

/** Each attempt has its own reference. Asking again about one attempt repeats it exactly. */
export const referenceFor = (id: string, attempt: number) => `${id}-${attempt}`;
const parseReference = (reference: string) => {
  const m = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-([1-9]\d{0,8})$/.exec(reference);
  return m && { id: m[1]!, attempt: Number(m[2]) };
};

export class Payouts {
  private readonly db: Pool;
  private readonly bank: Bank;
  private readonly options: Required<Options>;

  constructor(db: Pool, bank: Bank, options: Options = {}) {
    this.db = db;
    this.bank = bank;
    this.options = { stuckAfterSeconds: 600, retryAfterSeconds: 3600, maxAttempts: 5, log: () => {}, ...options };
  }

  /** Records that someone is owed money. The same key always gives the same payout, however often it is asked for. */
  async add(payout: { key: string; recipient: string; amountMinor: number }): Promise<string> {
    const { key, recipient, amountMinor } = payout;
    await this.db.query(
      "insert into payouts (key, recipient, amount_minor) values ($1, $2, $3) on conflict (key) do nothing",
      [key, recipient, amountMinor],
    );
    const { rows } = await this.db.query<Payout>("select * from payouts where key = $1", [key]);
    const saved = rows[0]!;
    if (saved.recipient !== recipient || Number(saved.amount_minor) !== amountMinor)
      throw new Error(`Payout "${key}" already exists with a different recipient or amount`);
    return saved.id;
  }

  /** Safe to call from any number of workers, any number of times. */
  async pay(id: string): Promise<Outcome> {
    const claimed = await this.tx(async (q) => {
      // PostgreSQL lets one worker change the row. The others wait, look again, and find it is no longer ready.
      const { rows } = await q.query<Payout>(
        `update payouts set status = 'paying', attempt = attempt + 1, claimed_at = now(), checked_at = null
          where id = $1 and status = 'ready' and attempt < $2
            and (retry_at is null or retry_at <= now())
          returning *`,
        [id, this.options.maxAttempts],
      );
      const payout = rows[0];
      if (payout) await this.move(q, payout, "claimed", "pool", "in_flight");
      return payout;
    });
    return claimed ? this.send(claimed) : "not_yours";
  }

  /** Runs outside any transaction, so a slow bank never holds a lock or a connection. */
  private async send(payout: Payout): Promise<Outcome> {
    const reference = referenceFor(payout.id, payout.attempt);
    let answer: Answer;
    try {
      answer = await this.bank.transfer({
        reference,
        recipient: payout.recipient,
        amountMinor: Number(payout.amount_minor),
      });
    } catch (error) {
      // The money may have moved. It stays in "paying" until the bank says which.
      this.options.log(`No answer for ${reference}`, error);
      return "waiting";
    }
    return this.hear(reference, answer);
  }

  /** News about one transfer: a webhook, a lookup or a direct answer. Any order, any number of times. */
  async hear(reference: string, answer: Answer): Promise<Outcome> {
    if (answer.status === "pending") return "waiting";
    const about = parseReference(reference);
    return this.tx(async (q) => {
      // The lock makes two pieces of news about one payout take turns.
      const { rows } = about
        ? await q.query<Payout>("select * from payouts where id = $1 for update", [about.id])
        : { rows: [] };
      const payout = rows[0];
      if (!about || !payout || about.attempt > payout.attempt) {
        await this.alert(q, reference, "unknown_reference");
        return "ignored";
      }
      const current = about.attempt === payout.attempt;
      return answer.status === "success"
        ? this.succeeded(q, payout, current, reference)
        : this.failed(q, payout, current, reference);
    });
  }

  private async succeeded(q: PoolClient, payout: Payout, current: boolean, reference: string): Promise<Outcome> {
    if (current && payout.status === "paid") return "paid";
    if (current && payout.status === "paying") {
      await q.query("update payouts set status = 'paid', paid_at = now() where id = $1", [payout.id]);
      await this.move(q, payout, "paid", "in_flight", "sent");
      return "paid";
    }
    // The bank first said this attempt failed, and now says it went through. One more try could pay twice.
    await this.alert(q, reference, "success_after_failure");
    await q.query(
      "update payouts set hold = true, status = case when status = 'ready' then 'stopped' else status end where id = $1",
      [payout.id],
    );
    return "ignored";
  }

  private async failed(q: PoolClient, payout: Payout, current: boolean, reference: string): Promise<Outcome> {
    if (current && payout.status === "paid") await this.alert(q, reference, "failure_after_paid");
    if (!current || payout.status !== "paying") return "ignored";
    const stop = payout.hold || payout.attempt >= this.options.maxAttempts;
    // The wait starts at the refusal, however long the refusal took to reach us.
    await q.query(
      "update payouts set status = $2, retry_at = now() + make_interval(secs => $3) where id = $1",
      [payout.id, stop ? "stopped" : "ready", this.options.retryAfterSeconds],
    );
    await this.move(q, payout, "returned", "in_flight", "pool");
    if (stop) await this.alert(q, reference, "gave_up");
    return "failed";
  }

  /** The safety net, for a timer. Settles what got stuck, then pays what is ready. Any number may run at once. */
  async sweep(): Promise<void> {
    const { stuckAfterSeconds, maxAttempts } = this.options;
    // Marking them as checked shares the work between sweeps, and sends the slow ones to the back of the line.
    const stuck = await this.db.query<Payout>(
      `update payouts set checked_at = now() where id in (
         select id from payouts
          where status = 'paying' and greatest(claimed_at, checked_at) < now() - make_interval(secs => $1)
          order by greatest(claimed_at, checked_at) limit 100 for update skip locked)
        returning *`,
      [stuckAfterSeconds],
    );
    for (const payout of stuck.rows) await this.guard(payout.id, () => this.resolve(payout));

    const ready = await this.db.query<{ id: string }>(
      `select id from payouts
        where status = 'ready' and attempt < $1 and (retry_at is null or retry_at <= now())
        order by retry_at nulls first, created_at limit 100`,
      [maxAttempts],
    );
    for (const { id } of ready.rows) await this.guard(id, () => this.pay(id));
  }

  /** Never retries on a guess: ask first, and send only what the bank has never heard of, under the same reference. */
  private async resolve(payout: Payout): Promise<unknown> {
    const reference = referenceFor(payout.id, payout.attempt);
    const known = await this.bank.lookup(reference);
    if (known) return this.hear(reference, known);
    if (payout.hold) return this.alert(this.db, reference, "held_before_sending");
    return this.send(payout);
  }

  /** One payout in trouble must not stop the others. */
  private async guard(id: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.options.log(`Payout ${id} was left for the next sweep`, error);
    }
  }

  /** The reference is unique, so the same step of the same attempt can't be written twice. */
  private move(q: PoolClient, payout: Payout, step: string, from: string, to: string) {
    return q.query(
      "insert into movements (reference, from_account, to_account, amount_minor) values ($1, $2, $3, $4)",
      [`${step}:${referenceFor(payout.id, payout.attempt)}`, from, to, payout.amount_minor],
    );
  }

  private alert(q: Pool | PoolClient, reference: string, problem: string) {
    return q.query("insert into alerts (reference, problem) values ($1, $2) on conflict do nothing", [
      reference,
      problem,
    ]);
  }

  private async tx<T>(work: (q: PoolClient) => Promise<T>): Promise<T> {
    const q = await this.db.connect();
    let broken: Error | undefined;
    try {
      await q.query("begin");
      const result = await work(q);
      await q.query("commit");
      return result;
    } catch (error) {
      // A connection that can't roll back is thrown away, never handed to the next caller.
      await q.query("rollback").catch((e: Error) => (broken = e));
      throw error;
    } finally {
      q.release(broken);
    }
  }
}
