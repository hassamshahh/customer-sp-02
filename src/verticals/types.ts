// An industry pack: everything about the support pipeline that depends on what the business is.
// Core (src/core) keeps the generic pipeline: classify → retrieve → gates → answer → validate
// citations → decide → audit, and the invariants. A pack supplies the vocabulary and the extra
// rules on top. It can only ADD escalations: it never removes a core one (invariants 1, 2 and 8).
import type { z } from "zod";
import type { ModuleName } from "../config/client.ts";
import type { PackPrompts } from "../core/prompts.ts";
import type { EscalationReason, PreAnswerRules } from "../core/policy.ts";
import type { KeywordCheck } from "../core/risk-keywords.ts";
import type {
  AnswerInput,
  AppointmentFacts,
  AppointmentProvider,
  Classification,
  Intent,
  Language,
  OrderFacts,
  OrderLookup,
  ReplyButton,
  RiskFlag,
} from "../core/types.ts";
import type { Industry } from "./industries.ts";

// The result of the pack's live-data step, run after the pre-answer gate.
export type LiveLookup =
  // Nothing live is needed for this message.
  | { kind: "none" }
  // Live data was needed and could not be used: a person answers (invariants 3 and 4).
  | { kind: "escalate"; reason: EscalationReason; detail: string | null }
  // Verified live facts for the answer. Trusted: read from the business's own system, not the customer.
  | { kind: "order"; order: OrderFacts }
  | { kind: "appointments"; appointments: AppointmentFacts[] }
  // A fixed reply, never model-written (clinic: an offer of appointment times with buttons). Sent like
  // any template reply: in autopilot, or as a draft in shadow mode.
  | { kind: "fixed"; reply: string; buttons: ReplyButton[] };

export type LiveDeps = { orders: OrderLookup | null; appointments: AppointmentProvider | null };
export type LiveLookupContext = LiveDeps & { senderHandle: string | null; now: Date };

export interface IndustryPack extends PreAnswerRules {
  industry: Industry;
  // Every intent the classifier may pick, in enum order (core intents included).
  intents: readonly [Intent, ...Intent[]];
  // Risk flags the classifier reports on top of the core six (in its schema and its prompt).
  classifierFlags: readonly RiskFlag[];
  // Extra classifier output fields (after the flags) and how they map onto the Classification.
  classifierFields: z.ZodRawShape;
  readClassifierFields(out: Record<string, unknown>): Pick<Classification, "orderSpecific" | "orderReference"> & Partial<Classification>;
  // Keyword backstops added to the core ones.
  keywordChecks: KeywordCheck[];
  prompts: PackPrompts;
  // Whether this deployment can read the pack's live data at all.
  liveDataConnected(deps: LiveDeps): boolean;
  // Reads the live data a message needs and decides whether the AI may use it.
  liveLookup(classification: Classification, context: LiveLookupContext): Promise<LiveLookup>;
  // Renders the verified live facts in an answer input as the trusted block the model reads, or null.
  liveDataBlock(input: AnswerInput): string | null;
  // A fixed message for the customer on this escalation, sent in both modes, or null for the usual
  // holding reply (clinic: the emergency number). latestMessage helps when the language is unknown.
  holdingText?(reason: EscalationReason, language: Language, latestMessage: string): string | null;
  // Strips what must not travel beyond the message record (clinic: a model-written summary of a
  // clinical question), before the classification reaches the audit, alerts, Slack or the CRM.
  minimise?(classification: Classification, keywordHits: RiskFlag[]): Classification;
  // Modules that make sense for this industry; config refuses the others.
  supportedModules: readonly ModuleName[];
}
