// Interfaces that vendor adapters (src/integrations, src/channels) implement. Core code depends
// on these, never on an SDK.
import type { EcommerceIntent } from "../verticals/ecommerce/vocabulary.ts";

export type SourceDocument =
  | { kind: "text"; origin: string; text: string }
  | { kind: "pdf"; origin: string; pdfBase64: string };

export type DraftSection = { heading: string; body: string };
export type DraftArticle = { title: string; sections: DraftSection[] };

export type StructuringResult = {
  articles: DraftArticle[];
  usage: { inputTokens: number; outputTokens: number };
};

// Turns one source document into draft articles. Must only restructure, never add facts.
export interface KnowledgeStructurer {
  structure(document: SourceDocument): Promise<StructuringResult>;
}

// ---------------------------------------------------------------------------------------------
// Support pipeline
// ---------------------------------------------------------------------------------------------

export const LANGUAGES = ["en", "ur", "roman_ur", "ar", "other"] as const;
export type Language = (typeof LANGUAGES)[number];

// Intents every industry has. Each industry pack (src/verticals/) adds its own and lists the full
// set its classifier picks from (IndustryPack.intents).
export const CORE_INTENTS = ["policy_question", "complaint", "greeting_or_thanks", "other"] as const;
export type CoreIntent = (typeof CORE_INTENTS)[number];
export type Intent = CoreIntent | EcommerceIntent;

// Risk flags that force a human (invariants 2 and 8). Set by the classifier and/or by keyword checks.
export const RISK_FLAGS = [
  "money_request",
  "angry_or_threatening",
  "legal_or_safety",
  "privacy_request",
  "payment_dispute",
  "prompt_injection",
] as const;
export type RiskFlag = (typeof RISK_FLAGS)[number];

export type Classification = {
  language: Language;
  intent: Intent;
  flags: RiskFlag[];
  orderSpecific: boolean;
  // The order the customer referred to, exactly as they wrote it, or null if they named none.
  // Never used as a fact in itself: it is only a key for looking the order up (invariant 3).
  orderReference: string | null;
  summaryForStaff: string;
  customerWants: string;
};

// ---------------------------------------------------------------------------------------------
// Order lookup (invariants 3 and 4)
// ---------------------------------------------------------------------------------------------

// Facts read from the commerce provider at reply time. Never from the customer's message.
export type OrderFacts = {
  reference: string;
  placedAt: string;
  fulfillmentStatus: string;
  financialStatus: string;
  cancelledAt: string | null;
  items: { title: string; quantity: number }[];
  shipments: { carrier: string | null; trackingNumber: string | null; trackingUrl: string | null; status: string | null }[];
  // A city/country only. A full address is never put in front of the model.
  destination: string | null;
};

export type OrderLookupResult =
  // The order exists and the sender is its customer: the AI may state these facts.
  | { outcome: "verified"; order: OrderFacts; matchedOn: "email" | "phone" }
  // The order exists but the sender is not its customer. A human decides (invariant 4).
  | { outcome: "unverified" }
  | { outcome: "not_found" }
  // The provider is unreachable, unconfigured, or refused. Never guess in this case.
  | { outcome: "unavailable"; detail: string };

export interface OrderLookup {
  lookup(input: { reference: string; senderHandle: string | null }): Promise<OrderLookupResult>;
}

export type ApprovedArticle = { id: string; version: number; title: string; body: string };

export type Citation = { articleId: string; quote: string };
export type ValidatedCitation = { articleId: string; version: number; quote: string };

export type Confidence = "high" | "medium" | "low";

export type AnswerDraft = {
  canAnswer: boolean;
  reply: string;
  citations: Citation[];
  confidence: Confidence;
};

export type TranscriptMessage = { author: "customer" | "ai" | "human"; body: string };

// inputTokens includes cached tokens; cachedInputTokens says how many of them were cache reads,
// which cost a tenth as much. Kept separate so cost can be worked out, not just volume.
export type ModelUsage = { model: string; inputTokens: number; outputTokens: number; cachedInputTokens?: number };

export type ClassifierInput = { transcript: TranscriptMessage[] };
export interface Classifier {
  classify(input: ClassifierInput): Promise<{ classification: Classification; usage: ModelUsage }>;
}

// "reply": an answer that may be sent. "suggestion": a draft for a human who is handling an
// escalation; it is never sent without that human.
export type AnswerPurpose = { kind: "reply" } | { kind: "suggestion"; escalationReason: string };
export type AnswerInput = {
  transcript: TranscriptMessage[];
  language: Language;
  articles: ApprovedArticle[];
  purpose: AnswerPurpose;
  // Live order facts, when the sender's identity was verified. Trusted input, unlike the
  // transcript: it came from our own authenticated call, not from the customer.
  order?: OrderFacts | null;
};
export interface Answerer {
  answer(input: AnswerInput): Promise<{ draft: AnswerDraft; usage: ModelUsage }>;
}

// Thrown for failures that retrying cannot fix (bad input, refusal, unreadable document), so the
// job runner fails fast instead of spending money on retries.
export class PermanentImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentImportError";
  }
}

// ---------------------------------------------------------------------------------------------
// Slack (the team's inbox and, from v1.1, the control panel). Implemented over Slack's Web API in
// src/integrations/slack; a fake implements it in tests and the demo.
// ---------------------------------------------------------------------------------------------
export type SlackBlock = Record<string, unknown>;
export type SlackView = Record<string, unknown>;

export interface SlackApi {
  postMessage(m: { channel: string; text: string; blocks?: SlackBlock[]; threadTs?: string }): Promise<{ channel: string; ts: string }>;
  updateMessage(m: { channel: string; ts: string; text: string; blocks?: SlackBlock[] }): Promise<void>;
  postEphemeral(m: { channel: string; user: string; text: string; blocks?: SlackBlock[] }): Promise<void>;
  // Display name for audit rows and "taken over by" labels.
  userName(userId: string): Promise<string>;
  openView(triggerId: string, view: SlackView): Promise<void>;
  publishHome(userId: string, view: SlackView): Promise<void>;
  authTest(): Promise<{ team: string | null; botUserId: string | null }>;
  // Answer a slash command later through its response_url (shown only to the person who asked).
  respond(responseUrl: string, m: { text: string; blocks?: SlackBlock[] }): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// CRM sync (module crm_sync): contacts and conversation outcomes in the client's CRM. Generic enough
// for HubSpot, Zoho or Pipedrive; HubSpot is implemented in src/integrations/hubspot. Runs only in its
// own background task, after the decision is audited: a CRM can never block or delay a reply.
// ---------------------------------------------------------------------------------------------
export type CrmContact = { name: string | null; phone: string | null; email: string | null };

// What one conversation outcome looks like in the CRM (data minimisation: no transcript unless the
// client turned it on, never risk-flag detail beyond the reason label).
export type CrmConversationEntry = {
  at: string;
  channel: string;
  intent: string | null;
  decision: "auto_reply" | "draft" | "escalate";
  reason: string | null;
  summary: string | null;
  slackLink: string | null;
  transcript: string | null;
};

export interface CrmSync {
  // Find the contact by phone or email (or the id stored from an earlier sync) and create or update it.
  upsertContact(contact: CrmContact, knownId?: string | null): Promise<{ id: string; created: boolean }>;
  logConversation(contactId: string, entry: CrmConversationEntry): Promise<{ id: string }>;
  // Adds tags (keeps the ones already on the contact).
  setTags(contactId: string, tags: string[]): Promise<void>;
  // A read-only call for /health and setup.
  ping(): Promise<void>;
}

export class TransientCrmError extends Error {
  constructor(message: string, readonly retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "TransientCrmError";
  }
}
export class PermanentCrmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentCrmError";
  }
}
