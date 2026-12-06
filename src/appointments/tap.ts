// A patient chose an appointment action: tapped a button on an offer or a reminder, or replied to an
// emailed offer with an option's number. Answered by these rules, never by the AI (invariant 10):
//   - book / move: only a choice from the latest offer in this conversation, still valid, and only
//     if the slot is still free;
//   - move / cancel / confirm / reschedule: only an appointment the calendar holds for this sender
//     (invariant 4);
//   - each write runs once per idempotency key, is audited and staff are told (actions.ts).
import type pg from "pg";
import type { ClinicConfig } from "../config/client.ts";
import { buildHandoffSummary } from "../core/escalation.ts";
import type { Outcome } from "../core/pipeline.ts";
import { deliveryDecision, type EscalationReason, type Mode } from "../core/policy.ts";
import type { Appointment, AppointmentProvider, Language, ReplyButton, TranscriptMessage } from "../core/types.ts";
import { holdingReply } from "../core/templates.ts";
import { doctorName, rescheduleOffer, slotLabel } from "../verticals/clinic/offers.ts";
import { bookingWindow } from "../verticals/clinic/pack.ts";
import {
  attendanceConfirmedReply,
  bookedReply,
  cancelledReply,
  offerExpiredReply,
  rescheduledReply,
  slotTakenReply,
} from "../verticals/clinic/texts.ts";
import {
  bookAppointment,
  cancelAppointment,
  confirmAttendance,
  rescheduleAppointment,
  type ActionResult,
} from "./actions.ts";
import { numberedChoice, parseAppointmentPayload, type AppointmentTap } from "./payload.ts";
import { formatSlotTime, pickSlots } from "./slots.ts";

export type Offer = { messageId: string; buttons: ReplyButton[]; createdAt: Date; isLatestOutbound: boolean };

// The newest outbound message with buttons in this conversation: the offer a choice must come from.
export async function latestOffer(db: pg.Pool, conversationId: string): Promise<Offer | null> {
  const { rows } = await db.query<{ id: string; buttons: ReplyButton[]; created_at: Date; latest: boolean }>(
    `select m.id, m.buttons, m.created_at,
       m.id = (select id from messages where conversation_id = $1 and direction = 'outbound' order by created_at desc limit 1) as latest
     from messages m where m.conversation_id = $1 and m.direction = 'outbound' and m.buttons is not null
     order by m.created_at desc limit 1`,
    [conversationId],
  );
  const r = rows[0];
  return r ? { messageId: r.id, buttons: r.buttons, createdAt: new Date(r.created_at), isLatestOutbound: r.latest } : null;
}

// What a message asks for, if it is an appointment choice: a button payload, or (email) the number
// of an option in the offer it answers, which must be the last thing we sent.
export function appointmentChoice(
  message: { channel: string; buttonPayload: string | null; body: string },
  offer: Offer | null,
): AppointmentTap | null {
  const tapped = parseAppointmentPayload(message.buttonPayload);
  if (tapped) return tapped;
  if (message.channel !== "email" || !offer?.isLatestOutbound) return null;
  const n = numberedChoice(message.body);
  const button = n ? offer.buttons[n - 1] : undefined;
  return button ? parseAppointmentPayload(button.id) : null;
}

export type TapContext = {
  db: pg.Pool;
  calendar: AppointmentProvider;
  clinic: ClinicConfig;
  timezone: string;
  notifyStaff: (text: string) => Promise<unknown>;
  conversationId: string;
  channel: string;
  senderHandle: string | null;
  patientName: string | null;
  mode: Mode;
  transcript: TranscriptMessage[];
  now: Date;
};

export async function appointmentTapOutcome(ctx: TapContext, tap: AppointmentTap, offer: Offer | null): Promise<Outcome> {
  const common = { mode: ctx.mode, classification: null, keywordFlags: [], usage: [] };
  const language: Language = tap.language;
  const reply = (text: string, buttons?: ReplyButton[]): Outcome => ({
    ...common,
    decision: deliveryDecision(ctx.mode, "template"),
    reply: text,
    citations: [],
    confidence: "template",
    ...(buttons?.length ? { buttons } : {}),
  });
  const escalate = (reason: EscalationReason, detail: string | null): Outcome => ({
    ...common,
    decision: "escalate",
    reason,
    detail,
    summary: buildHandoffSummary({ reason, classification: null, transcript: ctx.transcript, relatedArticles: [] }),
    suggestion: null,
    holdingText: ctx.mode === "autopilot" ? holdingReply(language, null) : null,
    error: null,
  });
  const describe = (a: Pick<Appointment, "doctorId" | "start">) => slotLabel(ctx.clinic, ctx.timezone, a);
  const deps = { db: ctx.db, calendar: ctx.calendar, notifyStaff: ctx.notifyStaff };
  const failed = (r: Extract<ActionResult, { status: "failed" }>): Outcome =>
    r.code === "slot_taken" ? reply(slotTakenReply(language)) : escalate("calendar_unavailable", `${r.code}: ${r.error}`);

  // book and move must come from the latest offer, still within its validity.
  const fromOffer = (): Offer | null => {
    if (!offer) return null;
    const id = offer.buttons.find((b) => parseSame(b.id, tap))?.id;
    const fresh = ctx.now.getTime() - offer.createdAt.getTime() <= ctx.clinic.offerHours * 3_600_000;
    return id && fresh ? offer : null;
  };
  // The slot is still free and still bookable (minimum notice).
  const slotFree = async (doctorId: string, start: string) => {
    if (Date.parse(start) < bookingWindow(ctx.clinic, ctx.now).from.getTime()) return null;
    const slots = await ctx.calendar.listSlots({ from: new Date(start), to: new Date(Date.parse(start) + 1), doctorId });
    return slots.find((s) => s.start === start && s.doctorId === doctorId) ?? null;
  };
  // Invariant 4: the appointment must be one the calendar holds for this sender.
  const own = async (appointmentId: string): Promise<Appointment | null> => {
    if (!ctx.senderHandle) return null;
    const list = await ctx.calendar.findByPatient({ patientHandle: ctx.senderHandle, from: ctx.now });
    return list.find((a) => a.id === appointmentId) ?? null;
  };

  if (tap.action === "book") {
    const valid = fromOffer();
    if (!valid) return reply(offerExpiredReply(language));
    if (!ctx.senderHandle) return escalate("appointment_needs_person", "booking tap without a sender address");
    const slot = await slotFree(tap.doctorId, tap.start);
    if (!slot) return reply(slotTakenReply(language));
    const r = await bookAppointment(deps, {
      key: `book:${valid.messageId}`,
      conversationId: ctx.conversationId,
      slot,
      patientHandle: ctx.senderHandle,
      patientName: ctx.patientName,
      channel: ctx.channel,
      describe,
    });
    if (r.status === "failed") return failed(r);
    return reply(bookedReply(language, formatSlotTime(r.appointment.start, ctx.timezone), doctorName(ctx.clinic, r.appointment.doctorId)));
  }

  const appointment = await own(tap.appointmentId);
  if (!appointment) return escalate("appointment_not_found", `the patient chose "${tap.action}" for an appointment we could not find for them`);

  if (tap.action === "move") {
    const valid = fromOffer();
    if (!valid) return reply(offerExpiredReply(language));
    const slot = await slotFree(tap.doctorId, tap.start);
    if (!slot) return reply(slotTakenReply(language));
    const r = await rescheduleAppointment(deps, { key: `move:${valid.messageId}`, conversationId: ctx.conversationId, appointment, slot, describe });
    if (r.status === "failed") return failed(r);
    return reply(rescheduledReply(language, formatSlotTime(r.appointment.start, ctx.timezone), doctorName(ctx.clinic, r.appointment.doctorId)));
  }

  if (tap.action === "cancel") {
    const r = await cancelAppointment(deps, { key: `cancel:${appointment.id}`, conversationId: ctx.conversationId, appointment, describe });
    if (r.status === "failed") return failed(r);
    return reply(cancelledReply(language, formatSlotTime(appointment.start, ctx.timezone)));
  }

  if (tap.action === "confirm") {
    const r = await confirmAttendance(deps, { key: `confirm:${appointment.id}`, conversationId: ctx.conversationId, appointment, describe });
    if (r.status === "failed") return failed(r);
    return reply(attendanceConfirmedReply(language, formatSlotTime(appointment.start, ctx.timezone)));
  }

  // reschedule (from a reminder): offer new times; nothing changes until the patient picks one.
  const slots = await ctx.calendar.listSlots({ ...bookingWindow(ctx.clinic, ctx.now), doctorId: appointment.doctorId });
  const picked = pickSlots(slots.filter((s) => s.start !== appointment.start), { count: 2, now: ctx.now, timezone: ctx.timezone });
  const offerNow = rescheduleOffer(ctx.clinic, ctx.timezone, appointment, picked, language);
  return reply(offerNow.reply, offerNow.buttons);
}

// Same action on the same target (the offer's button, whatever language the payload names).
function parseSame(buttonId: string, tap: AppointmentTap): boolean {
  const b = parseAppointmentPayload(buttonId);
  if (!b || b.action !== tap.action) return false;
  if (b.action === "book" && tap.action === "book") return b.doctorId === tap.doctorId && b.start === tap.start;
  if (b.action === "move" && tap.action === "move") return b.appointmentId === tap.appointmentId && b.doctorId === tap.doctorId && b.start === tap.start;
  return "appointmentId" in b && "appointmentId" in tap && b.appointmentId === tap.appointmentId;
}
