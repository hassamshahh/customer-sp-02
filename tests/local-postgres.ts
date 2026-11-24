// Starts a throwaway PostgreSQL server for tests: no Docker, no cloud project, no credentials.
// The kit is single-tenant plain Postgres, so unlike the old SaaS this needs no Supabase shim
// (no auth schema, no RLS roles).
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

const PORT = Number(process.env.LOCAL_PG_PORT ?? 55443);
const DATA_DIR = join(tmpdir(), `customer-sp-02-testpg-${PORT}`);

export function localDatabaseUrl(port = PORT): string {
  return `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
}

export async function startLocalPostgres() {
  // A leftover data directory from a killed run would start with unknown contents.
  rmSync(DATA_DIR, { recursive: true, force: true });

  const server = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: "postgres",
    password: "postgres",
    port: PORT,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();

  return {
    url: localDatabaseUrl(),
    stop: async () => {
      await server.stop();
      // On Windows the data dir can stay briefly locked after stop; a leftover temp dir is harmless.
      try {
        rmSync(DATA_DIR, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}
