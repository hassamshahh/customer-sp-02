// `npm run test-chat` — talk to the pipeline from the terminal, against the configured database
// and the real Anthropic models (this spends money, a little per message). No webhooks, no sending:
// it stores your line as a test_chat message, runs the pipeline, and prints what it decided.
import { createInterface } from "node:readline/promises";
import { existsSync } from "node:fs";
import { stdin, stdout } from "node:process";
import { getPool, closePool } from "../src/db/client.ts";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { processInboundMessage } from "../src/pipeline/process-message.ts";

function printOutcome(outcome: import("../src/core/pipeline.ts").Outcome) {
  if (outcome.decision === "escalate") {
    console.log(`\n[escalated to a human — reason: ${outcome.reason}]`);
    if (outcome.holdingText) console.log(`Customer is told: ${outcome.holdingText}`);
    if (outcome.suggestion) {
      console.log(`Suggested reply for staff: ${outcome.suggestion.text}`);
      for (const w of outcome.suggestion.warnings) console.log(`  ! ${w}`);
    }
    console.log("");
  } else if (outcome.decision === "draft") {
    console.log(`\n[shadow mode — draft for staff, not sent]\n${outcome.reply}\n`);
  } else {
    console.log(`\nAI (${outcome.confidence}): ${outcome.reply}\n`);
  }
}

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const db = getPool();
  const conversationId = await ensureConversation(db, { channel: "test_chat", customerName: "Test chat", customerHandle: null });
  console.log("Test chat. Type a customer message and press Enter. Ctrl+C to quit.\n");

  const rl = createInterface({ input: stdin, output: stdout });
  try {
    while (true) {
      const line = (await rl.question("Customer> ")).trim();
      if (!line) continue;
      const { messageId } = await insertInboundMessage(db, { conversationId, channel: "test_chat", body: line });
      const result = await processInboundMessage(db, messageId);
      if (result.status === "processed") printOutcome(result.outcome);
      else console.log(`(skipped: ${result.reason})`);
    }
  } finally {
    rl.close();
    await closePool();
  }
}

main().catch(async (error) => {
  console.error(error);
  await closePool();
  process.exit(1);
});
