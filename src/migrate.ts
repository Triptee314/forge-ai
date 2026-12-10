import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "./db.js";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

// Apply every *.up.sql file that has not run yet, in name order.
export async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727276)"); // a second copy starting now waits here
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`
    );
    const files = readdirSync(DIR).filter((f) => f.endsWith(".up.sql")).sort();
    for (const file of files) {
      const version = file.replace(/\.up\.sql$/, "");
      const done = await client.query("SELECT 1 FROM schema_migrations WHERE version = $1", [version]);
      if (done.rowCount) continue;
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(path.join(DIR, file), "utf8"));
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
        await client.query("COMMIT");
        console.log(`applied migration ${version}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727276)").catch(() => {});
    client.release();
  }
}