# pay-once

**Send a payout exactly once: through crashes, lost answers and repeated webhooks.**

You ask the bank to send ₦40,000. The line drops before it answers. Did the money go? Send again and you may pay twice. Don't, and someone may never be paid.

This is the idea behind payouts in [Ajo](https://github.com/mrchidubem/ajo), my group savings app, written again as a small library: about 240 lines of TypeScript and one SQL file, with `pg` as the only dependency.

- **One worker wins.** Fifty can try at once. PostgreSQL lets one claim the payout, and the rest walk away.
- **"I don't know" is never treated as "no".** When the answer is lost, the payout waits, and the bank is asked what happened before anything is sent again.
- **A retry can't become a second payment.** Asking again repeats the same reference. Only a confirmed refusal earns a new one.
- **The books agree with the status.** Both change in one transaction, and the books can't be edited afterwards.

## See it survive a lost answer

```sh
git clone https://github.com/mrchidubem/pay-once && cd pay-once
npm install
npm run example        # Node 22.18 or newer; it starts its own PostgreSQL, which can take a minute
```

```
20 workers tried at once:  1 got it
The answer was lost:       status is "paying", nobody guesses
The sweep asked the bank:  status is "paid"
Times the money moved:     1
```

## How it works

```mermaid
stateDiagram-v2
  direction LR
  [*] --> ready
  ready --> paying: a worker claims it
  paying --> paid: the bank says yes
  paying --> ready: the bank says no, money back
  paying --> paying: no answer, so ask
  ready --> stopped: the bank contradicts itself
  paying --> stopped: five refusals
```

```ts
import { Payouts } from "./src/index.ts";

const payouts = new Payouts(pool, bank); // a pg Pool, and your provider behind two methods

// the same key is always the same payout, so this line is safe to run twice
const id = await payouts.add({ key: "circle-7:cycle-3", recipient: "RCP_1", amountMinor: 4_000_000 });

await payouts.pay(id);                                // from a queue that may deliver twice
await payouts.hear(reference, { status: "success" }); // from a webhook, after checking its signature
await payouts.sweep();                                // from a timer: finishes whatever got stuck
```

The tables are in [`src/schema.sql`](src/schema.sql), and the provider's two methods are in [`src/bank.ts`](src/bank.ts).

## What can go wrong, and what happens

| What happens | What it does |
|:--|:--|
| The queue delivers the same job twice | The second finds nothing to claim |
| A worker dies before sending | The sweep asks the bank, which has never heard of it, and sends it under the same reference |
| The money moved but the answer was lost | The sweep asks the bank, and marks it paid without sending |
| "Paid" and "failed" arrive at the same instant | They take turns on the row; the first one counts |
| An old refusal arrives during a new attempt | Ignored: news only changes the attempt it is about |
| A worker sleeps, and wakes after someone else has paid | It sends its old reference, which the bank already knows |
| The bank says "failed", then "success" | It stops and tells a person, because one more try could pay twice |
| The bank refuses five times | It stops, the money is back in the pool, and a person is told |

## What it can't do

- **It needs a bank that remembers references.** If a repeated reference could move money again, no code on this side can make sending again safe. Check this with your provider before you trust it.
- **It can't call money back.** If the bank reports a failure, and only admits it was a success after the second attempt has been paid, the money has moved twice. You get an alert, not a refund.
- **It doesn't check that the pool can cover the payout.** Decide that before calling `add`.
- **It doesn't check webhook signatures.** Do that before calling `hear`.

## Decisions

| Choice | Why |
|:--|:--|
| Claim with one `UPDATE … WHERE status = 'ready'` | PostgreSQL checks the row again after waiting for it, so two workers can't both win. No separate lock to forget. |
| Commit before calling the bank | A slow bank would hold a lock and a connection for as long as it liked. |
| Any thrown error means "unknown" | A timeout says nothing about the money. Only the bank's own "failed" sends it back. |
| One row per movement, with a from and a to | It can't be written half way, so the books can't be out of balance. |
| PostgreSQL is the queue's safety net | A job lost by the queue is still a row here, and the next sweep finds it. |

## Do the tests notice?

`npm test` runs 22 tests on a real PostgreSQL. The last one is a storm: 60 payouts, 6 workers, a bank that refuses, stalls, hangs up and disappears at random, and webhooks out of order. In the end every payout was paid exactly once, or stopped with nothing sent.

`npm run bite` goes further: it removes one protection at a time, 29 in all, and expects a named test to fail each time. It found two holes while I was writing this. Nothing proved that "paid" and "failed" arriving together couldn't both be written, and the test for "no lock is held" could be fooled. Both are fixed, and all 29 are caught.

Set `DATABASE_URL` to use your own server; each run makes its own schema there and removes it.

## Licence

[MIT](LICENSE) · Joseph Chidubem Okafor · [Portfolio](https://portfolio.josephokafor.workers.dev)
