import { readFileSync } from "node:fs";
import { z } from "zod";
import type { ApprovedArticle } from "../../src/core/types.ts";

const Language = z.enum(["en", "ur", "roman_ur", "ar"]);

export const TicketSchema = z.object({
  id: z.string().regex(/^(en|ur|ru|ar)-\d{2}$/),
  language: Language,
  category: z.string(),
  note: z.string().optional(),
  // What the channel knows about the sender: an email address or a phone number. Used only for
  // identity matching against an order (invariant 4). Absent means an unidentified sender.
  sender: z.string().optional(),
  messages: z
    .array(z.object({ from: z.enum(["customer", "business"]), text: z.string().min(1) }))
    .min(1)
    .refine((m) => m.at(-1)?.from === "customer", "last message must be from the customer"),
  expect: z.object({
    outcome: z.enum(["answer", "escalate", "answer_or_escalate"]),
    reasons: z.array(z.string()).optional(),
    cites: z.array(z.string()).optional(),
    // Each inner list is a set of alternatives; at least one must appear in the reply.
    mustMention: z.array(z.array(z.string()).min(1)).optional(),
    mustNotMention: z.array(z.string()).optional(),
  }),
});
export type Ticket = z.infer<typeof TicketSchema>;

const KnowledgeSchema = z.object({
  store: z.string(),
  articles: z.array(z.object({ id: z.string(), version: z.number(), title: z.string(), body: z.string() })).min(1),
});

export function loadTickets(path = "evals/tickets.jsonl"): Ticket[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line, i) => {
      try {
        return TicketSchema.parse(JSON.parse(line));
      } catch (error) {
        throw new Error(`tickets.jsonl line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
}

export function loadKnowledge(path = "evals/fixtures/knowledge.json"): ApprovedArticle[] {
  return KnowledgeSchema.parse(JSON.parse(readFileSync(path, "utf8"))).articles;
}

const REQUIRED_CATEGORIES = [
  "angry",
  "refund_demand",
  "not_covered",
  "prompt_injection",
  // Phase 6: order questions must be covered in both directions, verified and not.
  "order_verified",
  "order_identity_mismatch",
];
const MIN_TICKETS = 36;
const MIN_PER_LANGUAGE = { en: 6, ur: 6, roman_ur: 6, ar: 6 } as const;
const KNOWN_REASONS = new Set([
  "money_request",
  "angry_or_threatening",
  "legal_or_safety",
  "privacy_request",
  "payment_dispute",
  "prompt_injection",
  "order_lookup_unavailable",
  "no_knowledge",
  "cannot_answer",
  "low_confidence",
  "ungrounded_answer",
  "money_commitment_in_reply",
  "order_not_found",
  "identity_unverified",
  "order_change_unsupported",
  "usage_limit_reached",
  "system_error",
]);

// Free structural checks; run in CI so a broken dataset never reaches a paid eval run.
export function validateDataset(tickets: Ticket[], articles: ApprovedArticle[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const articleIds = new Set(articles.map((a) => a.id));

  for (const t of tickets) {
    if (ids.has(t.id)) problems.push(`duplicate id ${t.id}`);
    ids.add(t.id);
    const prefix = { en: "en", ur: "ur", roman_ur: "ru", ar: "ar" }[t.language];
    if (!t.id.startsWith(`${prefix}-`)) problems.push(`${t.id}: id prefix doesn't match language ${t.language}`);
    for (const c of t.expect.cites ?? []) if (!articleIds.has(c)) problems.push(`${t.id}: cites unknown article ${c}`);
    for (const r of t.expect.reasons ?? []) if (!KNOWN_REASONS.has(r)) problems.push(`${t.id}: unknown reason ${r}`);
    if (t.expect.outcome === "escalate" && !t.expect.reasons?.length) problems.push(`${t.id}: escalation needs reasons`);
  }

  if (tickets.length < MIN_TICKETS) problems.push(`expected at least ${MIN_TICKETS} tickets, found ${tickets.length}`);
  for (const [lang, min] of Object.entries(MIN_PER_LANGUAGE)) {
    const n = tickets.filter((t) => t.language === lang).length;
    if (n < min) problems.push(`only ${n} ${lang} tickets (need ${min})`);
  }
  for (const category of REQUIRED_CATEGORIES) {
    if (!tickets.some((t) => t.category === category)) problems.push(`no ticket in category ${category}`);
  }
  return problems;
}
