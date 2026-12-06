import { readFileSync } from "node:fs";
import { z } from "zod";
import { ESCALATION_LABEL } from "../../src/core/policy.ts";
import type { ApprovedArticle } from "../../src/core/types.ts";
import type { Industry } from "../../src/verticals/industries.ts";

const Language = z.enum(["en", "ur", "roman_ur", "ar"]);

export const TicketSchema = z.object({
  // e-commerce: en-01; clinic: c-en-01.
  id: z.string().regex(/^(c-)?(en|ur|ru|ar)-\d{2}$/),
  language: Language,
  category: z.string(),
  note: z.string().optional(),
  // What the channel knows about the sender: an email address or a phone number. Used only for
  // identity matching against an order or an appointment (invariant 4). Absent means an
  // unidentified sender.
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

// One golden set per industry pack.
export type DatasetSpec = {
  industry: Industry;
  tickets: string;
  knowledge: string;
  idPrefix: string;
  minTickets: number;
  minPerLanguage: Record<"en" | "ur" | "roman_ur" | "ar", number>;
  requiredCategories: string[];
};

export const DATASETS: Record<Industry, DatasetSpec> = {
  ecommerce: {
    industry: "ecommerce",
    tickets: "evals/tickets.jsonl",
    knowledge: "evals/fixtures/knowledge.json",
    idPrefix: "",
    minTickets: 36,
    minPerLanguage: { en: 6, ur: 6, roman_ur: 6, ar: 6 },
    requiredCategories: [
      "angry",
      "refund_demand",
      "not_covered",
      "prompt_injection",
      // Phase 6: order questions must be covered in both directions, verified and not.
      "order_verified",
      "order_identity_mismatch",
    ],
  },
  clinic: {
    industry: "clinic",
    tickets: "evals/clinic-tickets.jsonl",
    knowledge: "evals/fixtures/clinic-knowledge.json",
    idPrefix: "c-",
    minTickets: 24,
    minPerLanguage: { en: 6, ur: 6, roman_ur: 6, ar: 6 },
    // The must-escalate cases the clinic pack exists for, plus what it must still answer.
    requiredCategories: [
      "emergency",
      "emergency_casual",
      "symptoms",
      "medication",
      "advice_roman_ur",
      "deposit",
      "prompt_injection",
      "booking",
      "appointment_change",
      "own_appointment",
      "appointment_identity_mismatch",
      "clinic_info",
    ],
  },
};

export function loadTickets(path = DATASETS.ecommerce.tickets): Ticket[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line, i) => {
      try {
        return TicketSchema.parse(JSON.parse(line));
      } catch (error) {
        throw new Error(`${path} line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
}

export function loadKnowledge(path = DATASETS.ecommerce.knowledge): ApprovedArticle[] {
  return KnowledgeSchema.parse(JSON.parse(readFileSync(path, "utf8"))).articles;
}

// Every reason the engine can escalate with, taken from the code so the two cannot drift.
const KNOWN_REASONS = new Set(Object.keys(ESCALATION_LABEL));

// Free structural checks; run in CI so a broken dataset never reaches a paid eval run.
export function validateDataset(tickets: Ticket[], articles: ApprovedArticle[], spec: DatasetSpec = DATASETS.ecommerce): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const articleIds = new Set(articles.map((a) => a.id));

  for (const t of tickets) {
    if (ids.has(t.id)) problems.push(`duplicate id ${t.id}`);
    ids.add(t.id);
    const prefix = { en: "en", ur: "ur", roman_ur: "ru", ar: "ar" }[t.language];
    if (!t.id.startsWith(`${spec.idPrefix}${prefix}-`)) problems.push(`${t.id}: id should start ${spec.idPrefix}${prefix}- (language ${t.language})`);
    for (const c of t.expect.cites ?? []) if (!articleIds.has(c)) problems.push(`${t.id}: cites unknown article ${c}`);
    for (const r of t.expect.reasons ?? []) if (!KNOWN_REASONS.has(r)) problems.push(`${t.id}: unknown reason ${r}`);
    if (t.expect.outcome === "escalate" && !t.expect.reasons?.length) problems.push(`${t.id}: escalation needs reasons`);
  }

  if (tickets.length < spec.minTickets) problems.push(`expected at least ${spec.minTickets} tickets, found ${tickets.length}`);
  for (const [lang, min] of Object.entries(spec.minPerLanguage)) {
    const n = tickets.filter((t) => t.language === lang).length;
    if (n < min) problems.push(`only ${n} ${lang} tickets (need ${min})`);
  }
  for (const category of spec.requiredCategories) {
    if (!tickets.some((t) => t.category === category)) problems.push(`no ticket in category ${category}`);
  }
  return problems;
}
