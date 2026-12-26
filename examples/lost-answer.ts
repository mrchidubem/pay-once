// The bank pays, and the line drops before it can say so. Run it: npm run example
import { Payouts } from "../src/index.ts";
import { PretendBank } from "../test/support/bank.ts";
import { freshDatabase } from "../test/support/database.ts";

const { db, close } = await freshDatabase();
const bank = new PretendBank();
const payouts = new Payouts(db, bank, { stuckAfterSeconds: 0 });
const status = async () => (await db.query("select status from payouts")).rows[0].status;

try {
  const id = await payouts.add({ key: "circle-7:cycle-3", recipient: "Amara", amountMinor: 4_000_000 });

  bank.mood = "pays, but the answer is lost";
  const outcomes = await Promise.all(Array.from({ length: 20 }, () => payouts.pay(id)));
  console.log(`20 workers tried at once:  ${outcomes.filter((o) => o !== "not_yours").length} got it`);
  console.log(`The answer was lost:       status is "${await status()}", nobody guesses`);

  await payouts.sweep();
  console.log(`The sweep asked the bank:  status is "${await status()}"`);
  console.log(`Times the money moved:     ${bank.moved.length}`);
} finally {
  await close();
}
