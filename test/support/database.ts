import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const schema = readFileSync(join(import.meta.dirname, "../../src/schema.sql"), "utf8");

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/** A real PostgreSQL in a temporary folder. Nothing to install or start first. */
export async function startPostgres() {
  const dir = mkdtempSync(join(tmpdir(), "pay-once-pg-"));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: dir,
    port,
    user: "postgres",
    password: "postgres",
    persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C", "--no-sync"],
    postgresFlags: ["-c", "fsync=off", "-c", "max_connections=200"],
    onLog: () => {},
  });
  await server.initialise();
  await server.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    async stop() {
      await server.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** Empty tables in a schema of their own, so any number of runs can share one server: DATABASE_URL, or a new one. */
export async function freshDatabase() {
  const server = process.env.DATABASE_URL ? null : await startPostgres();
  const name = `pay_once_${randomBytes(6).toString("hex")}`;
  const db = new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? server!.url,
    options: `-c search_path=${name}`,
    application_name: name,
    max: 20,
  });
  // The tables are made again each time, because the books refuse to be emptied.
  const reset = () => db.query(`drop schema if exists ${name} cascade; create schema ${name}; ${schema}`);
  await reset();
  return {
    db,
    reset,
    async close() {
      await db.query(`drop schema ${name} cascade`);
      await db.end();
      await server?.stop();
    },
  };
}
