import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

// Ids fit comfortably in a JavaScript number, and dates stay as plain YYYY-MM-DD text.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export type Db = pg.Pool;

export function connect(databaseUrl: string): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // Without this, a dropped idle connection would crash the server.
  pool.on("error", (error) => console.error("Idle database connection failed:", error.message));
  return pool;
}

export async function transaction<T>(db: Db, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Runs every file in migrations/ that this database has not had yet, in name order. */
export async function migrate(db: Db, directory = path.resolve("migrations")): Promise<void> {
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  await transaction(db, async (client) => {
    // Two servers starting together must not run the same migration twice.
    await client.query("SELECT pg_advisory_xact_lock(727001)");
    await client.query("CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, ran_at timestamptz DEFAULT now())");
    const { rows } = await client.query<{ name: string }>("SELECT name FROM migrations");
    const done = new Set(rows.map((row) => row.name));
    for (const file of files) {
      if (done.has(file)) continue;
      await client.query(await readFile(path.join(directory, file), "utf8"));
      await client.query("INSERT INTO migrations (name) VALUES ($1)", [file]);
    }
  });
}
