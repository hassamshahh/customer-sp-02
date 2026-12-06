// An industry pack: everything about the support pipeline that depends on what the business is.
// Core (src/core) keeps the generic pipeline: classify → retrieve → gates → answer → validate
// citations → decide → audit, and the invariants. A pack supplies the vocabulary and the extra
// rules on top. It can only ADD escalations: it never removes a core one (invariants 1, 2 and 8).
import type { ModuleName } from "../config/client.ts";
import type { PackPrompts } from "../core/prompts.ts";
import type { EscalationReason, PreAnswerRules } from "../core/policy.ts";
import type { KeywordCheck } from "../core/risk-keywords.ts";
import type { Classification, Intent, OrderFacts, OrderLookup } from "../core/types.ts";
import type { Industry } from "./industries.ts";

// The result of the pack's live-data step, run after the pre-answer gate.
export type LiveLookup =
  // Nothing live is needed for this message.
  | { kind: "none" }
  // Live data was needed and could not be used: a person answers (invariants 3 and 4).
  | { kind: "escalate"; reason: EscalationReason; detail: string | null }
  // Verified live facts for the answer. Trusted: read from the business's own system, not the customer.
  | { kind: "order"; order: OrderFacts };

export type LiveLookupContext = { orders: OrderLookup | null; senderHandle: string | null };

export interface IndustryPack extends PreAnswerRules {
  industry: Industry;
  // Every intent the classifier may pick, in enum order (core intents included).
  intents: readonly [Intent, ...Intent[]];
  // Keyword backstops added to the core ones.
  keywordChecks: KeywordCheck[];
  prompts: PackPrompts;
  // Reads the live data a message needs (an order, for e-commerce) and decides whether the AI may use it.
  liveLookup(classification: Classification, context: LiveLookupContext): Promise<LiveLookup>;
  // Renders verified live facts as the trusted block the answer model reads.
  liveDataBlock(order: OrderFacts): string;
  // Modules that make sense for this industry; config refuses the others.
  supportedModules: readonly ModuleName[];
}
