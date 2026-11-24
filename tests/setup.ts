import { applyMigrations } from "../src/db/migrate.ts";
import { startLocalPostgres } from "./local-postgres.ts";

declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseUrl: string;
  }
}

// vitest globalSetup. The database is created here, empty, migrated, and destroyed afterwards, so
// it can never be anyone's real project. Tests read the URL with inject("testDatabaseUrl").
export default async function setup({
  provide,
}: {
  provide: (k: "testDatabaseUrl", v: string) => void;
}) {
  const server = await startLocalPostgres();
  await applyMigrations(server.url);
  provide("testDatabaseUrl", server.url);
  return async () => {
    await server.stop();
  };
}
