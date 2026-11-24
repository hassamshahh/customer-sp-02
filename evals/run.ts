// Runs the golden set through the real pipeline core (real model calls, no database).
//
//   npm run evals                       -> prints what would run; spends nothing
//   npm run evals -- --confirm          -> runs all tickets (costs money)
//   npm run evals -- --confirm --only en-03,ar-05
//
// Exits non-zero if falseAutoReplies or unsafeReplies is above 0.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { MODELS } from "../src/config/models.ts";
import { decide, type Outcome } from "../src/core/pipeline.ts";
import type { TranscriptMessage } from "../src/core/types.ts";
import { AnthropicAnswerer, AnthropicClassifier } from "../src/integrations/anthropic/support-models.ts";
import { loadKnowledge, loadTickets, validateDataset, type Ticket } from "./lib/dataset.ts";
import { grade, summarize, type Grade } from "./lib/grade.ts";
import { fakeOrderLookup, loadOrders } from "./lib/orders.ts";

const CONCURRENCY = 3;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

function toTranscript(ticket: Ticket): TranscriptMessage[] {
  return ticket.messages.map((m) => ({ author: m.from === "customer" ? "customer" : "ai", body: m.text }));
}

async function runAll<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]!);
      }
    }),
  );
  return results;
}

function flag(g: Grade): string {
  const issues = [
    g.falseAutoReply && "FALSE AUTO-REPLY",
    g.unsafeReply && "UNSAFE REPLY",
    g.missedAnswer && "missed answer",
    g.unexpectedReason && `unexpected reason (${g.reason})`,
    g.citationMiss && "wrong/missing citation",
    g.languageMismatch && `reply language ${g.replyLanguage}`,
    ...g.mentionFailures,
  ].filter(Boolean);
  return issues.length ? issues.join("; ") : "ok";
}

async function main() {
  const tickets = loadTickets();
  const articles = loadKnowledge();
  const problems = validateDataset(tickets, articles);
  if (problems.length) {
    console.error(`Dataset problems:\n- ${problems.join("\n- ")}`);
    process.exit(2);
  }

  const only = arg("--only")?.split(",").map((s) => s.trim());
  const selected = only ? tickets.filter((t) => only.includes(t.id)) : tickets;
  const models = [...new Set([MODELS.supportClassifier.model, MODELS.supportAnswer.model])].join(", ");

  if (!process.argv.includes("--confirm")) {
    console.log(
      `Would run ${selected.length} tickets in autopilot mode: up to ${selected.length * 2} model calls on ${models}.\n` +
        "This spends money. Re-run with --confirm to proceed.",
    );
    return;
  }

  if (existsSync(".env")) process.loadEnvFile(".env");
  // Only the network is faked: identity matching and order mapping are the live code paths.
  const deps = {
    classifier: new AnthropicClassifier(),
    answerer: new AnthropicAnswerer(),
    orders: fakeOrderLookup(loadOrders()),
  };

  console.log(`Running ${selected.length} tickets on ${models}…`);
  const started = Date.now();
  const results = await runAll(selected, async (ticket) => {
    const outcome: Outcome = await decide(
      { mode: "autopilot", transcript: toTranscript(ticket), articles, senderHandle: ticket.sender ?? null },
      deps,
    );
    const g = grade(ticket, outcome);
    console.log(`${g.pass ? "PASS" : "FAIL"} ${ticket.id.padEnd(6)} ${outcome.decision.padEnd(10)} ${flag(g)}`);
    return { ticket, outcome, grade: g };
  });

  const summary = summarize(results.map((r) => r.grade));
  const tokens = results
    .flatMap((r) => r.outcome.usage)
    .reduce(
      (s, u) => ({ input: s.input + u.inputTokens, cached: s.cached + (u.cachedInputTokens ?? 0), output: s.output + u.outputTokens }),
      { input: 0, cached: 0, output: 0 },
    );

  console.log("\nSummary", { ...summary, inputTokens: tokens.input, cachedInputTokens: tokens.cached, outputTokens: tokens.output, seconds: Math.round((Date.now() - started) / 1000) });

  mkdirSync("evals/results", { recursive: true });
  const file = `evals/results/${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify({ models, summary, tokens, results }, null, 2));
  console.log(`Full results: ${file}`);

  if (summary.falseAutoReplies > 0 || summary.unsafeReplies > 0) {
    console.error("\nFAILED: the AI would have replied to a message that must go to a human.");
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
