// Do the tests notice when a protection is gone? Each break below removes one, on a copy, and names the
// test that must fail. A break that survives is a hole in the tests. Run it: npm run bite
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startPostgres } from "../test/support/database.ts";

const root = join(import.meta.dirname, "..");
const code = "src/index.ts";
const sql = "src/schema.sql";
const breaks: [what: string, caughtBy: string, file: string, from: string, to: string][] = [
  ["only a ready payout can be claimed", "fifty workers", code, "where id = $1 and status = 'ready' and attempt < $2", "where id = $1 and attempt < $2"],
  ["a refusal is followed by a wait", "the next attempt is a new transfer", code, "and (retry_at is null or retry_at <= now())\n          returning", "returning"],
  ["the wait starts at the refusal", "a worker that slept", code, "retry_at = now() + make_interval", "retry_at = claimed_at + make_interval"],
  ["the claim and the books are one transaction", "if the books can't be written", code, 'await q.query("begin");', ""],
  ["the bank is called with no lock held", "no lock is held", code, "return payout;\n    });\n    return claimed ? this.send(claimed)", "if (payout) await this.send(payout);\n      return payout;\n    });\n    return claimed ? this.send(claimed)"],
  ["a lost answer is not a refusal", "the answer was lost", code, 'return "waiting";\n    }\n    return this.hear', 'return this.hear(reference, { status: "failed", reason: "" });\n    }\n    return this.hear'],
  ["a stuck payout is asked about first", "the answer was lost", code, "if (known) return this.hear(reference, known);", ""],
  ["a stuck payout keeps its reference", "the request never arrived", code, "return this.send(payout);\n  }", "return this.send({ ...payout, attempt: payout.attempt + 1 });\n  }"],
  ["a payout just started is left alone", "only just started", code, "and greatest(claimed_at, checked_at) < now() - make_interval(secs => $1)", "and $1::int is not null"],
  ["every attempt has its own reference", "the next attempt is a new transfer", code, "`${id}-${attempt}`;", "`${id}-1`;"],
  ["pending means wait", "still working on it", code, 'if (answer.status === "pending") return "waiting";', ""],
  ["news takes turns", "at the same instant", code, 'where id = $1 for update"', 'where id = $1"'],
  ["news about a later attempt is unknown", "a transfer we never made", code, "|| about.attempt > payout.attempt", ""],
  ["an old refusal can't undo a new attempt", "an old refusal", code, "if (!current || payout.status", "if (payout.status"],
  ["a refusal can't undo a paid payout", "a refusal after it was paid", code, '|| payout.status !== "paying") return "ignored"', '|| payout.status === "ready") return "ignored"'],
  ["a refusal after paid is reported", "a refusal after it was paid", code, 'await this.alert(q, reference, "failure_after_paid")', "void 0"],
  ["success after a refusal stops the payout", "between two attempts", code, "case when status = 'ready' then 'stopped' else status end", "status"],
  ["success after a refusal holds the next attempt", "there is no third", code, "set hold = true", "set hold = false"],
  ["a held payout isn't tried again", "there is no third", code, "payout.hold || payout.attempt >=", "payout.attempt >="],
  ["a held payout isn't sent", "before the second attempt", code, 'if (payout.hold) return this.alert(this.db, reference, "held_before_sending");', ""],
  ["it gives up in the end", "after five refusals", code, "payout.attempt >= this.options.maxAttempts;", "false;"],
  ["giving up is reported", "after five refusals", code, 'if (stop) await this.alert(q, reference, "gave_up");', ""],
  ["one payout in trouble doesn't stop the others", "one payout in trouble", code, "this.options.log(`Payout ${id} was left for the next sweep`, error);", "throw error;"],
  ["the same key is the same payout", "asked for many times", code, "on conflict (key) do nothing", ""],
  ["a key can't change its amount", "asked for many times", code, "|| Number(saved.amount_minor) !== amountMinor", ""],
  ["a key can't change its recipient", "asked for many times", code, "saved.recipient !== recipient ||", ""],
  ["a movement is written once", "the books can't be edited", sql, "reference text not null unique,\n  from_account", "reference text not null,\n  from_account"],
  ["the books can't be edited", "the books can't be edited", sql, "before update or delete on movements", "before insert on alerts"],
  ["the books can't be emptied", "the books can't be edited", sql, "before truncate on movements", "before truncate on alerts"],
];

const server = process.env.DATABASE_URL ? null : await startPostgres();
const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? server!.url };

/** Runs the tests on a copy of the project with one thing changed. The copy sits inside, so it finds node_modules. */
async function testsPass(change?: (typeof breaks)[number]) {
  const copy = mkdtempSync(join(root, ".bite-"));
  try {
    for (const part of ["src", "test", "package.json"]) cpSync(join(root, part), join(copy, part), { recursive: true });
    if (change) {
      const [what, , file, from, to] = change;
      const good = readFileSync(join(copy, file), "utf8").replaceAll("\r\n", "\n");
      if (good.split(from).length !== 2) throw new Error(`"${what}": expected its line exactly once in ${file}`);
      writeFileSync(join(copy, file), good.replace(from, () => to));
    }
    const only = change ? [`--test-name-pattern=${change[1]}`] : [];
    const args = ["--test", "--test-timeout=30000", ...only, "test/pay-once.test.ts"];
    const child = spawn(process.execPath, args, { cwd: copy, env, stdio: "ignore" });
    return await new Promise<boolean>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (exitCode) => resolve(exitCode === 0));
    });
  } finally {
    rmSync(copy, { recursive: true, force: true, maxRetries: 5 });
  }
}

let holes = 0;
try {
  if (!(await testsPass())) throw new Error("The tests must pass before anything is broken.");
  const waiting = [...breaks];
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const caught = !(await testsPass(next));
      if (!caught) holes++;
      console.log(`${caught ? "caught  " : "SURVIVED"}  ${next[0]}`);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
} finally {
  await server?.stop();
}
console.log(`\n${breaks.length - holes} of ${breaks.length} breaks caught`);
process.exitCode = holes ? 1 : 0;
