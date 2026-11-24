// Applies migrations/*.sql in filename order to any PostgreSQL database, recording each in a
// _migrations table so a database is never half-migrated and a file is never applied twice.
// Each file runs in its own transaction: a failure leaves the database at the last good migration.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

export async function migrationFiles(dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const names = await readdir(dir);
  return names.filter((n) => n.endsWith(".sql")).sort();
}

export async function applyMigrations(
  databaseUrl: string,
  { dir = MIGRATIONS_DIR, log = () => {} }: { dir?: string; log?: (m: string) => void } = {},
): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(`
      create table if not exists _migrations (
        version text primary key,
        name text not null,
        applied_at timestamptz not null default now()
      )
    `);

    const { rows } = await client.query<{ version: string }>("select version from _migrations");
    const applied = new Set(rows.map((r) => r.version));

    for (const file of await migrationFiles(dir)) {
      // Files are named <version>_<name>.sql; history is keyed on the version alone.
      const version = file.split("_")[0] ?? file;
      if (applied.has(version)) continue;

      const sql = await readFile(join(dir, file), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into _migrations (version, name) values ($1, $2)", [
          version,
          file.slice(version.length + 1).replace(/\.sql$/, ""),
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${file} failed: ${message}`, { cause: error });
      }
      log(`applied ${file}`);
    }
  } finally {
    await client.end();
  }
}
