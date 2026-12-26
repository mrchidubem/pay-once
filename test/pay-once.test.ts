import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type pg from "pg";
import { type Answer, Payouts, referenceFor } from "../src/index.ts";
import { type Mood, PretendBank } from "./support/bank.ts";
import { freshDatabase } from "./support/database.ts";

const POT = 4_000_000; // ₦40,000 in kobo
const success: Answer = { status: "success" };
const failed: Answer = { status: "failed", reason: "account closed" };

let database: Awaited<ReturnType<typeof freshDatabase>>;
let db: pg.Pool;
let bank: PretendBank;
let payouts: Payouts;
let logged: string[];

before(async () => {
  database = await freshDatabase();
  db = database.db;
});
after(() => database.close());
beforeEach(async () => {
  await database.reset();
  bank = new PretendBank();
  logged = [];
  payouts = new Payouts(db, bank, { log: (message) => logged.push(message) });
});

const newPayout = () => payouts.add({ key: randomUUID(), recipient: "Amara", amountMinor: POT });
const row = async (id: string) => (await db.query("select * from payouts where id = $1", [id])).rows[0];
/** The steps written in the books for one payout, oldest first: "claimed 1", "paid 1". */
const books = async (id: string) => {
  const { rows } = await db.query("select reference from movements where reference like $1 order by id", [`%:${id}-%`]);
  return rows.map((r) => r.reference.replace(`:${id}-`, " "));
};
const alerts = async (id: string) => {
  const { rows } = await db.query("select problem from alerts where reference like $1 order by problem", [`${id}-%`]);
  return rows.map((r) => r.problem);
};
/** Moves the payout a day into the past, so every waiting time is over. */
const aDayLater = (id: string) =>
  db.query(
    `update payouts set claimed_at = claimed_at - interval '1 day', checked_at = checked_at - interval '1 day',
       retry_at = retry_at - interval '1 day' where id = $1`,
    [id],
  );

describe("one payout, many workers", () => {
  test("fifty workers try at once and the money moves once", async () => {
    const id = await newPayout();
    const outcomes = await Promise.all(Array.from({ length: 50 }, () => payouts.pay(id)));
    assert.equal(outcomes.filter((o) => o === "paid").length, 1);
    assert.equal(outcomes.filter((o) => o === "not_yours").length, 49);
    assert.equal(bank.calls, 1);
    assert.deepEqual(await books(id), ["claimed 1", "paid 1"]);
  });

  test("the same payout asked for many times at once is one payout", async () => {
    const key = randomUUID();
    const ask = () => payouts.add({ key, recipient: "Amara", amountMinor: POT });
    assert.equal(new Set(await Promise.all(Array.from({ length: 20 }, ask))).size, 1);
    await assert.rejects(payouts.add({ key, recipient: "Amara", amountMinor: POT + 1 }), /different/);
    await assert.rejects(payouts.add({ key, recipient: "Bola", amountMinor: POT }), /different/);
  });

  test("no lock is held while the bank is thinking", async () => {
    const id = await newPayout();
    let free = false;
    bank.onTheWay = async () => {
      await db.query("select 1 from payouts where id = $1 for update nowait", [id]);
      free = true;
    };
    assert.equal(await payouts.pay(id), "paid");
    assert.ok(free);
    assert.equal(bank.calls, 1);
  });

  test("if the books can't be written, nothing is claimed and nothing is sent", async () => {
    const id = await newPayout();
    await db.query("insert into movements (reference, from_account, to_account, amount_minor) values ($1, 'a', 'b', 1)", [
      `claimed:${referenceFor(id, 1)}`,
    ]);
    await assert.rejects(payouts.pay(id), /movements_reference_key/);
    const after = await row(id);
    assert.deepEqual([after.status, after.attempt, bank.calls], ["ready", 0, 0]);
  });
});

describe("the answer never came", () => {
  test("the money moved but the answer was lost: the sweep asks, and never sends again", async () => {
    const id = await newPayout();
    bank.mood = "pays, but the answer is lost";
    assert.equal(await payouts.pay(id), "waiting");
    assert.equal((await row(id)).status, "paying");
    assert.equal(logged.length, 1);
    await aDayLater(id);
    await payouts.sweep();
    assert.equal((await row(id)).status, "paid");
    assert.equal(bank.calls, 1);
    assert.equal(bank.moved.length, 1);
  });

  test("the request never arrived: it is sent again under the same reference", async () => {
    const id = await newPayout();
    bank.mood = "is unreachable";
    assert.equal(await payouts.pay(id), "waiting");
    bank.mood = "pays";
    await aDayLater(id);
    await payouts.sweep();
    assert.deepEqual([...bank.transfers.keys()], [referenceFor(id, 1)]);
    assert.deepEqual(await books(id), ["claimed 1", "paid 1"]);
  });

  test("a payout that only just started is left alone", async () => {
    const id = await newPayout();
    bank.mood = "is unreachable";
    await payouts.pay(id);
    await payouts.sweep();
    assert.equal(bank.calls, 1);
  });

  test("the bank is still working on it: wait", async () => {
    const id = await newPayout();
    bank.mood = "is slow";
    assert.equal(await payouts.pay(id), "waiting");
    await aDayLater(id);
    await payouts.sweep();
    assert.equal((await row(id)).status, "paying");
    assert.equal(bank.calls, 1);
  });

  test("one payout in trouble doesn't stop the others", async () => {
    const [bad, good] = [await newPayout(), await newPayout()];
    bank.mood = "pays, but the answer is lost";
    await payouts.pay(bad);
    await payouts.pay(good);
    await aDayLater(bad);
    await aDayLater(bad); // the oldest, so it is asked about first
    await aDayLater(good);
    const lookup = bank.lookup.bind(bank);
    bank.lookup = async (reference) => {
      if (reference.startsWith(bad)) throw new Error("bank is down");
      return lookup(reference);
    };
    await payouts.sweep();
    assert.equal((await row(bad)).status, "paying");
    assert.equal((await row(good)).status, "paid");
  });
});

describe("the bank says no", () => {
  test("the money goes back, and the next attempt is a new transfer", async () => {
    const id = await newPayout();
    bank.mood = "refuses";
    assert.equal(await payouts.pay(id), "failed");
    assert.equal((await row(id)).status, "ready");
    bank.mood = "pays";
    assert.equal(await payouts.pay(id), "not_yours", "too soon to try again");
    await aDayLater(id);
    await payouts.sweep();
    assert.equal((await row(id)).status, "paid");
    assert.deepEqual([...bank.transfers.keys()], [referenceFor(id, 1), referenceFor(id, 2)]);
    assert.deepEqual(await books(id), ["claimed 1", "returned 1", "claimed 2", "paid 2"]);
  });

  test("after five refusals it stops, and a person is told once", async () => {
    const id = await newPayout();
    bank.mood = "refuses";
    for (let i = 0; i < 8; i++) {
      await payouts.sweep();
      await aDayLater(id);
    }
    assert.equal((await row(id)).status, "stopped");
    assert.equal(bank.calls, 5);
    assert.deepEqual(await alerts(id), ["gave_up"]);
  });
});

describe("webhooks", () => {
  test("the same news ten times at once is written once", async () => {
    const id = await newPayout();
    bank.mood = "is slow";
    await payouts.pay(id);
    await Promise.all(Array.from({ length: 10 }, () => payouts.hear(referenceFor(id, 1), success)));
    assert.deepEqual(await books(id), ["claimed 1", "paid 1"]);
    assert.deepEqual(await alerts(id), []);
  });

  test("paid and failed arrive at the same instant: only the first one counts", async () => {
    const id = await newPayout();
    bank.mood = "is slow";
    await payouts.pay(id);
    // hold the row until both pieces of news are waiting for it, so they really do meet
    const holder = await db.connect();
    await holder.query("begin");
    await holder.query("select 1 from payouts where id = $1 for update", [id]);
    const news = [success, failed].map((answer) => payouts.hear(referenceFor(id, 1), answer));
    const waiting = () =>
      holder.query(
        "select 1 from pg_stat_activity where application_name = current_setting('application_name') and wait_event_type = 'Lock'",
      );
    while ((await waiting()).rowCount !== 2) await new Promise((resolve) => setTimeout(resolve, 10));
    await holder.query("commit");
    holder.release();
    await Promise.all(news);
    const steps = await books(id);
    assert.equal(steps.length, 2, steps.join(", "));
    assert.equal(steps[1], (await row(id)).status === "paid" ? "paid 1" : "returned 1");
  });

  test("an old refusal can't undo the attempt under way", async () => {
    const id = await newPayout();
    bank.mood = "refuses";
    await payouts.pay(id);
    await aDayLater(id);
    bank.mood = "is slow";
    await payouts.pay(id);
    assert.equal(await payouts.hear(referenceFor(id, 1), failed), "ignored");
    assert.equal((await row(id)).status, "paying");
    assert.deepEqual(await books(id), ["claimed 1", "returned 1", "claimed 2"]);
  });

  test("a refusal after it was paid changes nothing, and a person is told", async () => {
    const id = await newPayout();
    await payouts.pay(id);
    assert.equal(await payouts.hear(referenceFor(id, 1), failed), "ignored");
    assert.equal((await row(id)).status, "paid");
    assert.deepEqual(await alerts(id), ["failure_after_paid"]);
  });

  test("news about a transfer we never made is written down and changes nothing", async () => {
    const id = await newPayout();
    for (const reference of [referenceFor(id, 1), referenceFor(randomUUID(), 1), "not-ours"]) {
      assert.equal(await payouts.hear(reference, success), "ignored");
      const { rows } = await db.query("select problem from alerts where reference = $1", [reference]);
      assert.deepEqual(rows, [{ problem: "unknown_reference" }]);
    }
    assert.equal((await row(id)).status, "ready");
  });
});

describe("the bank changes its mind: failed, then success", () => {
  test("between two attempts: it stops, and never sends again", async () => {
    const id = await newPayout();
    bank.mood = "refuses";
    await payouts.pay(id);
    await payouts.hear(referenceFor(id, 1), success);
    await aDayLater(id);
    await payouts.sweep();
    assert.equal(await payouts.pay(id), "not_yours");
    assert.equal(bank.calls, 1);
    assert.equal((await row(id)).status, "stopped");
    assert.deepEqual(await alerts(id), ["success_after_failure"]);
  });

  test("during the second attempt: if that one fails, there is no third", async () => {
    const id = await newPayout();
    bank.mood = "refuses";
    await payouts.pay(id);
    await aDayLater(id);
    bank.mood = "is slow";
    await payouts.pay(id);
    await payouts.hear(referenceFor(id, 1), success);
    assert.equal((await row(id)).status, "paying");
    assert.equal(await payouts.hear(referenceFor(id, 2), failed), "failed");
    assert.equal((await row(id)).status, "stopped");
  });

  test("before the second attempt reached the bank: it isn't sent", async () => {
    const id = await newPayout();
    bank.mood = "refuses";
    await payouts.pay(id);
    await aDayLater(id);
    bank.mood = "is unreachable";
    await payouts.pay(id);
    await payouts.hear(referenceFor(id, 1), success);
    bank.mood = "pays";
    await aDayLater(id);
    await payouts.sweep();
    assert.equal(bank.moved.length, 0);
    assert.deepEqual(await alerts(id), ["held_before_sending", "success_after_failure"]);
  });
});

test("a worker that slept through everything wakes up and still can't pay twice", async () => {
  const id = await newPayout();
  let wake = () => {};
  let asleep = () => {};
  const sleeping = new Promise<void>((resolve) => (asleep = resolve));
  bank.onTheWay = () => {
    bank.onTheWay = async () => {}; // only the first worker falls asleep
    asleep();
    return new Promise<void>((resolve) => (wake = resolve));
  };
  const first = payouts.pay(id);
  await sleeping;

  bank.mood = "refuses";
  await aDayLater(id);
  await payouts.sweep(); // attempt 1 is sent for the sleeper, and refused
  assert.equal((await row(id)).attempt, 1, "the wait starts at the refusal, not at the claim");
  await aDayLater(id);
  bank.mood = "pays";
  await payouts.sweep(); // attempt 2 is paid
  assert.equal((await row(id)).status, "paid");

  wake(); // the first worker now sends attempt 1
  assert.equal(await first, "ignored");
  assert.deepEqual(bank.moved.map((t) => t.reference), [referenceFor(id, 2)]);
  assert.deepEqual(await books(id), ["claimed 1", "returned 1", "claimed 2", "paid 2"]);
});

test("the books can't be edited, emptied or written twice", async () => {
  const id = await newPayout();
  await payouts.pay(id);
  await assert.rejects(db.query("update movements set amount_minor = 1"), /append-only/);
  await assert.rejects(db.query("delete from movements"), /append-only/);
  await assert.rejects(db.query("truncate movements"), /append-only/);
  await assert.rejects(
    db.query(
      "insert into movements (reference, from_account, to_account, amount_minor) select reference, from_account, to_account, amount_minor from movements",
    ),
    /movements_reference_key/,
  );
});

test("a storm: 60 payouts, 6 workers, a bank that fails in every way, and webhooks out of order", async () => {
  const ids = await Promise.all(Array.from({ length: 60 }, newPayout));
  const moods: Mood[] = ["pays", "refuses", "is slow", "pays, but the answer is lost", "is unreachable"];
  const anyOf = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)]!;
  bank.mood = () => anyOf(moods);
  bank.onTheWay = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 5));

  const worker = async () => {
    for (let i = 0; i < 25; i++) {
      const id = anyOf(ids);
      await payouts.pay(id);
      // a slow transfer is decided, and any old news may arrive again
      const known = bank.transfers.get(referenceFor(anyOf(ids), 1 + Math.floor(Math.random() * 5)));
      if (known?.answer.status === "pending") bank.settle(known.transfer, anyOf([success, failed]));
      if (known) await payouts.hear(known.transfer.reference, known.answer);
      if (i % 5 === 0) await payouts.sweep();
      await aDayLater(anyOf(ids));
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));

  // the storm passes: everything unfinished is finished
  bank.mood = "pays";
  for (const { transfer, answer } of bank.transfers.values())
    if (answer.status === "pending") bank.settle(transfer, success);
  for (let i = 0; i < 6; i++) {
    await Promise.all(ids.map(aDayLater));
    await payouts.sweep();
  }

  let paid = 0;
  for (const id of ids) {
    const { status } = await row(id);
    const times = bank.moved.filter((t) => t.reference.startsWith(id)).length;
    assert.ok(status === "paid" || status === "stopped", `${id} is ${status}`);
    assert.equal(times, status === "paid" ? 1 : 0, `${id} is ${status} and the money moved ${times} times`);
    if (status === "paid") paid++;
  }
  const { rows } = await db.query("select account, amount_minor from balances");
  const balance = Object.fromEntries(rows.map((r) => [r.account, Number(r.amount_minor)]));
  assert.deepEqual(balance, { pool: -paid * POT, in_flight: 0, sent: paid * POT });
});
