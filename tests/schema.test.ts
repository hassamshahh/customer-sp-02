import { afterAll, describe, expect, it, inject } from "vitest";
import pg from "pg";

// Smoke test: the migrations applied by tests/setup.ts produce the expected single-tenant schema,
// no table carries a workspace_id, and the inbound-dedupe index exists.
const client = new pg.Client({ connectionString: inject("testDatabaseUrl") });
await client.connect();
afterAll(async () => {
  await client.end();
});

async function tableNames(): Promise<string[]> {
  const { rows } = await client.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public' and table_name <> '_migrations'",
  );
  return rows.map((r) => r.table_name).sort();
}

describe("schema", () => {
  it("creates the core tables", async () => {
    expect(await tableNames()).toEqual([
      "abandoned_carts",
      "appointment_actions",
      "appointments",
      "articles",
      "contacts",
      "conversations",
      "crm_syncs",
      "decisions",
      "job_runs",
      "messages",
      "owner_alerts",
      "settings",
      "slack_events",
      "slack_posts",
      "staff_actions",
      "store_orders",
    ]);
  });

  it("has no workspace_id column anywhere (single-tenant)", async () => {
    const { rows } = await client.query(
      "select table_name from information_schema.columns where table_schema = 'public' and column_name = 'workspace_id'",
    );
    expect(rows).toEqual([]);
  });

  it("dedupes inbound messages by provider_message_id", async () => {
    const convo = await client.query<{ id: string }>(
      "insert into conversations (channel, customer_name) values ('whatsapp', 'A') returning id",
    );
    const conversationId = convo.rows[0]!.id;
    const insert = () =>
      client.query(
        "insert into messages (conversation_id, channel, direction, author, body, provider_message_id) values ($1, 'whatsapp', 'inbound', 'customer', 'hi', 'wamid.1')",
        [conversationId],
      );
    await insert();
    await expect(insert()).rejects.toThrow(/duplicate key/i);
  });
});
