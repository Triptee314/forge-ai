import pg from "pg";

// A pool keeps database connections open and reuses them.
export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? "postgresql://forge:forge@127.0.0.1:5443/ai",
});