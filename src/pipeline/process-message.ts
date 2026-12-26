// The kit's per-message orchestrator (the single-tenant counterpart of the old process-message
// Inngest job). Loads context from the database, runs the pure pipeline core, records the outcome.
// It never throws for a model failure: decide() turns those into system_error escalations, so a
// message always reaches a human (invariant 1). Dispatching pending outbound to a provider is a
// separate step (see channels), so a provider outage cannot undo the audit row.
import type pg from "pg";
import { afterHours } from "../core/business-hours.ts";
import { decide, type Outcome, type PipelineDeps } from "../core/pipeline.ts";
import { menuStep } from "../core/menu.ts";
import { menuOutcome } from "../core/menu-outcome.ts";
import { AnthropicAnswerer, AnthropicClassifier } from "../integrations/anthropic/support-models.ts";
import { DEFAULT_PACK, type IndustryPack } from "../verticals/index.ts";
import {
  approvedArticles,
  decisionExists,
  floodState,
  getConversation,
  getMenuShownAt,
  getMessage,
  recordOutcome,
  setMenuShownAt,
  transcript,
  type RecordResult,
} from "../db/repo.ts";
import { getBusinessHours, getEnabledModules, getMenuSettings, getMode } from "../db/settings.ts";
import { setConsent } from "../db/contacts.ts";
import { consentKeyword, consentReply } from "../outreach/consent.ts";
import type { TranscriptMessage } from "../core/types.ts";
import { buildHandoffSummary } from "../core/escalation.ts";
import { holdingReply } from "../core/templates.ts";
import { codTapOutcome } from "../orders/cod-tap.ts";
import { floodedWindow } from "../core/flood.ts";
import { FLOOD_LIMITS } from "../config/limits.ts";
import { appointmentChoice, appointmentTapOutcome, latestOffer } from "../appointments/tap.ts";
import type { ClinicSettings } from "../appointments/live.ts";
import { postToSlack } from "../alerts/slack.ts";

function lastCustomerText(history: TranscriptMessage[]): string {
  return [...history].reverse().find((m) => m.author === "customer")?.body ?? "";
}

export function defaultDeps(): PipelineDeps {
  // orders is wired in by the orders module (phase 6); null here means every order-specific
  // question goes to a human rather than a guess (invariant 3).
  return { ...liveModels(), orders: null };
}

// The real model clients. Building one can fail before any message is read (ANTHROPIC_API_KEY
// missing or empty in the job's environment). That must not crash the job: the message would sit
// unhandled until the sweep gave up on it. Instead each call fails, decide() turns that into a
// system_error escalation, and a person is told straight away (invariants 1 and 7).
// The classifier and answerer are built for the industry pack, and the pack goes with them.
export function liveModels(pack: IndustryPack = DEFAULT_PACK): Pick<PipelineDeps, "classifier" | "answerer" | "pack"> {
  try {
    return { classifier: new AnthropicClassifier(undefined, pack), answerer: new AnthropicAnswerer(undefined, pack), pack };
  } catch (error) {
    return { ...unavailableModels(error), pack };
  }
}

export function unavailableModels(error: unknown): Pick<PipelineDeps, "classifier" | "answerer"> {
  const fail = async (): Promise<never> => {
    throw error instanceof Error ? error : new Error(String(error));
  };
  return { classifier: { classify: fail }, answerer: { answer: fail } };
}

// The pipeline's deps plus what the clinic's appointment taps need (absent elsewhere).
export type ProcessDeps = PipelineDeps & {
  clinic?: ClinicSettings | null;
  // Tells staff about an appointment write; defaults to the Slack admin channel.
  notifyStaff?: (text: string) => Promise<unknown>;
};

export type ProcessResult =
  | { status: "skipped"; reason: "already_decided" | "paused" | "not_inbound" }
  // quiet: handed to a person without a new staff alert (a flood already alerted on this conversation).
  | { status: "processed"; conversationId: string; outcome: Outcome; recorded: RecordResult; quiet?: boolean };

export async function processInboundMessage(
  db: pg.Pool,
  messageId: string,
  deps: ProcessDeps = defaultDeps(),
  now: Date = new Date(),
): Promise<ProcessResult> {
  const message = await getMessage(db, messageId);
  if (!message || message.direction !== "inbound") return { status: "skipped", reason: "not_inbound" };
  if (await decisionExists(db, messageId)) return { status: "skipped", reason: "already_decided" };

  const conversation = await getConversation(db, message.conversation_id);
  // A human has taken over this conversation (manual handoff or a coexistence echo): stay quiet.
  if (conversation?.paused_until && conversation.paused_until > now) return { status: "skipped", reason: "paused" };

  const [mode, hours, articles, history, modules] = await Promise.all([
    getMode(db),
    getBusinessHours(db),
    approvedArticles(db),
    transcript(db, message.conversation_id, message.id),
    getEnabledModules(db),
  ]);
  const opening = afterHours(hours, now);
  const latest = lastCustomerText(history);
  // Who the sender is, for anything about their own orders or appointments (invariant 4). An email
  // whose From address its own domain does not vouch for (no aligned SPF or DKIM) could be anyone,
  // so it has no handle: general answers only, and any account or appointment question goes to a person.
  const senderHandle = message.sender_unverified ? null : (conversation?.customer_handle ?? null);

  const record = async (outcome: Outcome): Promise<ProcessResult> => {
    const recorded = await recordOutcome(db, messageId, outcome);
    return { status: "processed", conversationId: message.conversation_id, outcome, recorded };
  };

  // Messages arriving faster than a person types: an auto-responder or another bot. Answering would
  // feed the loop (and every turn costs a model call), so a person decides, no model runs and nothing
  // is sent. Staff are alerted on the first flooded message, not on every one after it.
  const windows = FLOOD_LIMITS.windows;
  const flood = await floodState(db, message.conversation_id, message.id, windows.map((w) => w.seconds), FLOOD_LIMITS.quietMinutes);
  const flooded = floodedWindow(flood.counts, windows);
  if (flooded) {
    const result = await record({
      mode,
      classification: null,
      keywordFlags: [],
      usage: [],
      decision: "escalate",
      reason: "message_flood",
      detail: `more than ${flooded.maxMessages} messages in ${flooded.seconds} seconds`,
      summary: buildHandoffSummary({ reason: "message_flood", classification: null, transcript: history, relatedArticles: [] }),
      suggestion: null,
      holdingText: null,
      error: null,
    });
    return result.status === "processed" && flood.recentlyAlerted ? { ...result, quiet: true } : result;
  }

  // Something we cannot read (a photo, a voice note): a person handles it, no model runs. The
  // customer is told someone will look, in autopilot (a fixed message, never model-written).
  if (message.human_reason === "unreadable_message") {
    return record({
      mode,
      classification: null,
      keywordFlags: [],
      usage: [],
      decision: "escalate",
      reason: "unreadable_message",
      detail: null,
      summary: buildHandoffSummary({ reason: "unreadable_message", classification: null, transcript: history, relatedArticles: [] }),
      suggestion: null,
      holdingText: mode === "autopilot" ? holdingReply("other", opening) : null,
      error: null,
    });
  }

  // An appointment choice (a button tap, or an emailed option number) is answered by fixed rules, not
  // the AI, and is the patient's explicit confirmation of the write (invariant 10; see appointments/tap).
  if (deps.clinic && deps.appointments && conversation) {
    const offer = await latestOffer(db, message.conversation_id);
    const choice = appointmentChoice({ channel: message.channel, buttonPayload: message.button_payload, body: latest }, offer);
    if (choice) {
      const { rows } = await db.query<{ customer_name: string }>("select customer_name from conversations where id = $1", [conversation.id]);
      const tap = await appointmentTapOutcome(
        {
          db,
          calendar: deps.appointments,
          clinic: deps.clinic.config,
          timezone: deps.clinic.timezone,
          notifyStaff: deps.notifyStaff ?? ((text) => postToSlack(text)),
          conversationId: message.conversation_id,
          channel: message.channel,
          senderHandle,
          patientName: rows[0]?.customer_name ?? null,
          mode,
          transcript: history,
          now,
        },
        choice,
        offer,
      );
      return record(tap);
    }
  }

  // A tap on a COD confirmation button is answered by fixed rules, not the AI (see cod-tap).
  if (modules.includes("cod") && message.channel === "whatsapp" && message.button_payload) {
    const tap = await codTapOutcome(db, {
      buttonPayload: message.button_payload,
      senderHandle,
      mode,
      transcript: history,
      now,
    });
    if (tap) return record(tap);
  }

  // STOP / JOIN for marketing is handled before everything else, in both modes, and confirmed
  // once: ignoring a STOP is the fastest way to get a WhatsApp number restricted. Only when the
  // broadcasts module (which is the only thing that ever sends marketing) is on.
  if (modules.includes("broadcasts") && message.channel === "whatsapp" && conversation?.customer_handle) {
    const keyword = consentKeyword(latest);
    if (keyword) {
      await setConsent(db, {
        phone: conversation.customer_handle,
        consent: keyword.consent,
        source: keyword.consent === "opted_out" ? "stop" : "keyword",
      });
      const reply: Outcome = {
        mode,
        classification: null,
        keywordFlags: [],
        usage: [],
        decision: "auto_reply",
        reply: consentReply(keyword.consent, keyword.language),
        citations: [],
        confidence: "template",
      };
      const recorded = await recordOutcome(db, messageId, reply);
      return { status: "processed", conversationId: message.conversation_id, outcome: reply, recorded };
    }
  }

  // The welcome menu answers before the AI, in both modes, and is not an AI reply: every word is
  // the business's own or an approved article. Only when the module is switched on.
  if (modules.includes("welcome_menu")) {
    const settings = await getMenuSettings(db);
    const step = menuStep({
      settings,
      message: latest,
      menuShownAt: await getMenuShownAt(db, message.conversation_id),
      now,
    });
    const menuDecision = step ? menuOutcome(step, { mode, articles, transcript: history, afterHours: opening }) : null;
    if (step && menuDecision) {
      if (step.kind === "show") await setMenuShownAt(db, message.conversation_id, now);
      const recorded = await recordOutcome(db, messageId, menuDecision);
      return { status: "processed", conversationId: message.conversation_id, outcome: menuDecision, recorded };
    }
  }

  const outcome = await decide(
    {
      mode,
      transcript: history,
      articles,
      senderHandle,
      afterHours: opening,
      now,
    },
    deps,
  );

  const recorded = await recordOutcome(db, messageId, outcome);
  return { status: "processed", conversationId: message.conversation_id, outcome, recorded };
}
