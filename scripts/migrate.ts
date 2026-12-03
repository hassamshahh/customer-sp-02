// `npm run db:migrate` — apply pending migrations to the client's database (DATABASE_URL).
import { existsSync } from "node:fs";
import { applyMigrations } from "../src/db/migrate.ts";

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const url = process.env.DATABASE_URL;
  if (!url || url.trim() === "") {
    throw new Error("DATABASE_URL is not set. A present-but-empty value is not configured.");
  }
  await applyMigrations(url, { log: (m) => console.log(m) });
  console.log("migrations up to date");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
