// `npm run contacts:import <file.csv>`: add opted-in contacts for broadcasts (what the settings
// website's import box did). One contact per line: phone[,name]. Only import people who agreed to
// receive messages; anyone who sent STOP stays opted out and is skipped.
//
//   npm run contacts:import ./customers.csv     (or "-" to read stdin)
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { getPool, closePool } from "../src/db/client.ts";
import { importOptIn } from "../src/db/contacts.ts";
import { parseContacts } from "../src/outreach/contacts-file.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const arg = process.argv[2];
  if (!arg) {
    console.error("Usage: npm run contacts:import <file.csv | ->   (one contact per line: phone[,name])");
    process.exit(2);
  }
  const rows = parseContacts(arg === "-" ? await readStdin() : await readFile(arg, "utf8"));
  try {
    const r = await importOptIn(getPool(), rows);
    console.log(`Imported ${r.added} contact(s); skipped ${r.skippedOptedOut} who opted out.`);
  } finally {
    await closePool();
  }
}

main().catch(async (error) => {
  console.error(`Import failed: ${(error as Error).message}`);
  await closePool();
  process.exit(1);
});
