import { describe, expect, it } from "vitest";
import { ClientConfigSchema } from "../src/config/client.ts";
import { CLINIC } from "./fixtures/clinic.ts";
import { decide, type PipelineDeps } from "../src/core/pipeline.ts";
import { classifierSystemPrompt, answerSystemPrompt } from "../src/core/prompts.ts";
import { keywordFlags } from "../src/core/risk-keywords.ts";
import type { AnswerInput, Classification, Classifier } from "../src/core/types.ts";
import { freeSlots, formatSlotTime, onPreferredDay, pickSlots, zonedInstant } from "../src/appointments/slots.ts";
import { appointmentPayload, numberedChoice, parseAppointmentPayload } from "../src/appointments/payload.ts";
import { FakeCalendar } from "../src/integrations/google-calendar/fake.ts";
import { slotRules } from "../src/integrations/google-calendar/rules.ts";
import { clinicPack } from "../src/verticals/clinic/pack.ts";
import { matchDoctor } from "../src/verticals/clinic/offers.ts";
import { whatsappMessagePayload } from "../src/channels/whatsapp/outbound.ts";
import { cardFor } from "../src/slack-inbox/inbox.ts";
import { handoffBlocks, handoffText } from "../src/slack-inbox/blocks.ts";
import { classification, fakeAnswerer, fakeClassifier } from "./helpers.ts";

const TZ = "Asia/Karachi";
// Monday 7 Dec 2026, 10:00 in Karachi.
const NOW = new Date("2026-12-07T05:00:00Z");


const pack = clinicPack(CLINIC, TZ);
const clinicCls = (over: Partial<Classification> = {}) => classification({ intent: "clinic_info", ...over });

function throwingAnswerer(): PipelineDeps["answerer"] {
  return {
    async answer() {
      throw new Error("the answerer must not run");
    },
  };
}

describe("slots", () => {
  const rules = { timezone: TZ, slotMinutes: 20, bufferMinutes: 0, doctors: [{ id: "d", days: [1], open: "09:00", close: "10:00" }] };
  const from = new Date("2026-12-07T00:00:00Z");
  const to = new Date("2026-12-07T23:00:00Z");

  it("turns opening hours in the clinic's zone into slots", () => {
    expect(zonedInstant({ year: 2026, month: 12, day: 7 }, "09:00", TZ).toISOString()).toBe("2026-12-07T04:00:00.000Z");
    expect(freeSlots(rules, new Map(), from, to).map((s) => s.start)).toEqual([
      "2026-12-07T04:00:00.000Z",
      "2026-12-07T04:20:00.000Z",
      "2026-12-07T04:40:00.000Z",
    ]);
  });

  it("leaves out busy times, the buffer after each slot, and days off", () => {
    const busy = new Map([["d", [{ start: "2026-12-07T04:20:00.000Z", end: "2026-12-07T04:40:00.000Z" }]]]);
    expect(freeSlots(rules, busy, from, to).map((s) => s.start)).toEqual(["2026-12-07T04:00:00.000Z", "2026-12-07T04:40:00.000Z"]);
    const buffered = { ...rules, bufferMinutes: 10 };
    expect(freeSlots(buffered, new Map(), from, to).map((s) => s.start)).toEqual(["2026-12-07T04:00:00.000Z", "2026-12-07T04:30:00.000Z"]);
    expect(freeSlots(rules, new Map(), new Date("2026-12-08T00:00:00Z"), new Date("2026-12-08T23:00:00Z"))).toEqual([]);
  });

  it("picks the preferred day and one slot per start time", () => {
    const slots = freeSlots(slotRules(CLINIC, TZ), new Map(), NOW, new Date(NOW.getTime() + 7 * 86_400_000));
    const friday = pickSlots(slots, { count: 3, preferredDay: "friday", now: NOW, timezone: TZ });
    expect(friday).toHaveLength(3);
    expect(friday.every((s) => onPreferredDay(s, "friday", NOW, TZ))).toBe(true);
    expect(formatSlotTime(friday[0]!.start, TZ)).toBe("Fri 11 Dec 09:00");
    expect(pickSlots(slots, { count: 3, preferredDay: "sunday", now: NOW, timezone: TZ })).toEqual([]);
  });
});

describe("appointment payloads", () => {
  it("round-trips and rejects anything malformed", () => {
    const book = { action: "book" as const, language: "ur" as const, doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z" };
    expect(parseAppointmentPayload(appointmentPayload(book))).toEqual(book);
    const cancel = { action: "cancel" as const, language: "en" as const, appointmentId: "abc123" };
    expect(parseAppointmentPayload(appointmentPayload(cancel))).toEqual(cancel);
    expect(appointmentPayload(book).length).toBeLessThanOrEqual(256);
    for (const bad of ["appt:book:xx:dr-sana:1", "appt:delete:en:abc", "cod:confirm:1", "appt:cancel:en:a b", "appt:book:en:DR:zz", null]) {
      expect(parseAppointmentPayload(bad)).toBeNull();
    }
  });

  it("an emailed choice is a bare option number on the first line", () => {
    expect(numberedChoice("2")).toBe(2);
    expect(numberedChoice("\n  #1.\nthanks")).toBe(1);
    expect(numberedChoice("option 3")).toBe(3);
    expect(numberedChoice("2 tablets a day?")).toBeNull();
    expect(numberedChoice("4")).toBeNull();
  });
});

describe("clinic keywords", () => {
  const flags = (text: string) => keywordFlags(text, pack.keywordChecks);

  it("catches an emergency in all four languages, however casual", () => {
    for (const text of ["my dad has chest pain and is sweating", "Abbu ko seene mein dard ho raha hai", "امی بے ہوش ہو گئی ہیں", "أبي لديه ألم في الصدر"]) {
      expect(flags(text)).toContain("medical_emergency");
    }
  });

  it("catches clinical questions in all four languages", () => {
    for (const text of ["what dose of paracetamol should I take", "kya main yeh dawai le sakti hoon", "کیا یہ دوا حمل میں ٹھیک ہے", "هل هذا الدواء آمن"]) {
      expect(flags(text)).toContain("clinical_question");
    }
  });

  it("a deposit is a money request; a plain booking is nothing", () => {
    expect(flags("do I need to pay a deposit to book")).toContain("money_request");
    expect(flags("I'd like an appointment with Dr Sana on Friday")).toEqual([]);
    expect(flags("Can I book in advance for next week?")).toEqual([]);
  });
});

describe("clinic prompts and config", () => {
  it("prompts name the clinic intents, flags and live block, and nothing about orders", () => {
    const classifier = classifierSystemPrompt(pack.prompts);
    for (const word of ["appointment_booking", "clinical_question", "emergency", "medical_emergency", "preferred_day"]) expect(classifier).toContain(word);
    expect(classifier).not.toMatch(/order/i);
    const answer = answerSystemPrompt(pack.prompts);
    expect(answer).toContain("Never give medical advice");
    expect(answer).toContain("<live_appointment_data>");
    expect(answer).not.toContain("live_order_data");
  });

  const base = { businessName: "Clinic", languages: ["en"], timezone: TZ, staff: [{ name: "A", email: "a@example.com" }], handoff: "alert" };

  it("a clinic needs its settings, and only clinic modules", () => {
    expect(ClientConfigSchema.safeParse({ ...base, industry: "clinic" }).success).toBe(false);
    expect(ClientConfigSchema.safeParse({ ...base, industry: "clinic", clinic: CLINIC, modules: ["appointment_reminders", "slack_inbox"] }).success).toBe(true);
    const cod = ClientConfigSchema.safeParse({ ...base, industry: "clinic", clinic: CLINIC, modules: ["cod"] });
    expect(cod.success).toBe(false);
    expect(ClientConfigSchema.safeParse({ ...base, modules: ["appointment_reminders"] }).success).toBe(false);
  });

  it("each doctor needs a calendar unless there is a shared one", () => {
    const doctors = CLINIC.doctors.map(({ calendarId: _c, ...d }) => d);
    expect(ClientConfigSchema.safeParse({ ...base, industry: "clinic", clinic: { ...CLINIC, doctors } }).success).toBe(false);
    expect(ClientConfigSchema.safeParse({ ...base, industry: "clinic", clinic: { ...CLINIC, doctors, sharedCalendarId: "front@example.com" } }).success).toBe(true);
  });

  it("matches the doctor a patient names, ignoring titles", () => {
    expect(matchDoctor(CLINIC, "doctor sana")).toBe("dr-sana");
    expect(matchDoctor(CLINIC, "Dr. Farooq")).toBe("dr-omar");
    expect(matchDoctor(CLINIC, "the dentist")).toBeNull();
  });
});

describe("decide() with the clinic pack", () => {
  const calendar = () => new FakeCalendar(slotRules(CLINIC, TZ));
  const input = (text: string, over: Record<string, unknown> = {}) => ({
    mode: "autopilot" as const,
    transcript: [{ author: "customer" as const, body: text }],
    articles: [{ id: "a1", version: 1, title: "Timings", body: "We are open Monday to Saturday, 9am to 1pm." }],
    senderHandle: "+923001234567",
    now: NOW,
    ...over,
  });

  it("an emergency gets the fixed emergency message in both modes, no AI text, and outranks anger", async () => {
    const deps = { classifier: fakeClassifier(clinicCls({ intent: "emergency", flags: ["angry_or_threatening"] })), answerer: throwingAnswerer(), pack };
    for (const mode of ["autopilot", "shadow"] as const) {
      const out = await decide(input("my mother fainted, what do I do", { mode }), deps);
      expect(out.decision).toBe("escalate");
      if (out.decision !== "escalate") return;
      expect(out.reason).toBe("medical_emergency");
      expect(out.holdingText).toContain("1122");
      expect(out.suggestion).toBeNull();
      expect(out.summary.reasonLabel).toMatch(/^URGENT/);
    }
  });

  it("if the classifier fails, an emergency keyword still gets the emergency message, in the patient's script", async () => {
    const failing: Classifier = {
      async classify() {
        throw new Error("model down");
      },
    };
    const out = await decide(input("امی بے ہوش ہو گئی ہیں"), { classifier: failing, answerer: throwingAnswerer(), pack });
    expect(out.decision === "escalate" && out.reason).toBe("medical_emergency");
    expect(out.decision === "escalate" && out.holdingText).toContain("ایمرجنسی");
  });

  it("a clinical question escalates with no suggestion, and its summary never leaves the message record", async () => {
    const deps = {
      classifier: fakeClassifier(clinicCls({ intent: "service_or_price_question", summaryForStaff: "Asks about eczema and steroid cream" })),
      answerer: throwingAnswerer(),
      pack,
    };
    const out = await decide(input("which cream for my eczema, and what dose?"), deps);
    expect(out.decision === "escalate" && out.reason).toBe("clinical_question");
    expect(out.decision === "escalate" && out.suggestion).toBeNull();
    expect(out.classification?.summaryForStaff).not.toContain("steroid");
    expect(out.decision === "escalate" && out.summary.summary).not.toContain("steroid");
  });

  it("a booking request gets three times as buttons (a fixed reply, not the model's)", async () => {
    const deps = { classifier: fakeClassifier(clinicCls({ intent: "appointment_booking" })), answerer: throwingAnswerer(), pack, appointments: calendar() };
    const out = await decide(input("I'd like an appointment"), deps);
    expect(out.decision).toBe("auto_reply");
    if (out.decision !== "auto_reply") return;
    expect(out.confidence).toBe("template");
    expect(out.buttons).toHaveLength(3);
    expect(out.buttons!.every((b) => b.title.length <= 20 && parseAppointmentPayload(b.id)?.action === "book")).toBe(true);
    // Minimum notice: nothing before 12:00 today.
    expect(out.reply).toContain("Mon 7 Dec 12:00, Dr Sana Malik");
    expect(out.reply).toContain("Nothing is booked until you choose");

    const shadow = await decide(input("I'd like an appointment", { mode: "shadow" }), deps);
    expect(shadow.decision).toBe("draft");
  });

  it("honours the doctor and day asked for, and escalates when nothing is free", async () => {
    const deps = (c: Partial<Classification>) => ({
      classifier: fakeClassifier(clinicCls({ intent: "appointment_booking", ...c })),
      answerer: throwingAnswerer(),
      pack,
      appointments: calendar(),
    });
    const omar = await decide(input("Dr Farooq on friday please"), deps({ doctor: "Dr Farooq", preferredDay: "friday" }));
    expect(omar.decision === "auto_reply" && omar.reply).toContain("Fri 11 Dec 16:00, Dr Omar Farooq");
    expect(omar.decision === "auto_reply" && omar.reply).not.toContain("Sana");
    const sunday = await decide(input("sunday?"), deps({ preferredDay: "sunday" }));
    expect(sunday.decision === "escalate" && sunday.reason).toBe("no_slots_available");
  });

  it("without a calendar, appointment requests go to a person", async () => {
    const out = await decide(input("book me in"), { classifier: fakeClassifier(clinicCls({ intent: "appointment_booking" })), answerer: throwingAnswerer(), pack });
    expect(out.decision === "escalate" && out.reason).toBe("calendar_unavailable");
  });

  it("a change request: only the sender's own appointment, offered new times and a cancel button", async () => {
    const cal = calendar();
    const deps = { classifier: fakeClassifier(clinicCls({ intent: "appointment_change" })), answerer: throwingAnswerer(), pack, appointments: cal };
    const none = await decide(input("I need to move my appointment"), deps);
    expect(none.decision === "escalate" && none.reason).toBe("appointment_not_found");

    cal.add({ doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z", end: "2026-12-08T04:20:00.000Z", patientHandle: "923001234567", patientName: "Ayesha" });
    const out = await decide(input("I need to move my appointment"), deps);
    expect(out.decision).toBe("auto_reply");
    if (out.decision !== "auto_reply") return;
    expect(out.reply).toContain("Tue 8 Dec 09:00, Dr Sana Malik");
    expect(out.buttons!.map((b) => parseAppointmentPayload(b.id)?.action)).toEqual(["move", "move", "cancel"]);
    // Someone else's number sees nothing.
    const other = await decide(input("move my appointment", { senderHandle: "+923339999999" }), deps);
    expect(other.decision === "escalate" && other.reason).toBe("appointment_not_found");
  });

  it("a question about the patient's own appointment is answered from the live calendar, uncited", async () => {
    const cal = calendar();
    cal.add({ doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z", end: "2026-12-08T04:20:00.000Z", patientHandle: "923001234567", patientName: null });
    let seen: AnswerInput | null = null;
    const answerer: PipelineDeps["answerer"] = {
      async answer(i) {
        seen = i;
        return { draft: { canAnswer: true, reply: "Your appointment is on Tue 8 Dec at 09:00.", citations: [], confidence: "high" }, usage: { model: "fake", inputTokens: 1, outputTokens: 1 } };
      },
    };
    const out = await decide(input("when is my appointment?"), {
      classifier: fakeClassifier(clinicCls({ intent: "clinic_info", appointmentSpecific: true })),
      answerer,
      pack,
      appointments: cal,
    });
    expect(out.decision).toBe("auto_reply");
    expect(seen!.appointments).toEqual([{ doctorName: "Dr Sana Malik", startsAt: "Tue 8 Dec 09:00" }]);
    expect(pack.liveDataBlock(seen!)).toContain("<live_appointment_data>");
  });

  it("payments and deposits always go to a person", async () => {
    const deps = { classifier: fakeClassifier(clinicCls({ intent: "service_or_price_question" })), answerer: throwingAnswerer(), pack };
    const out = await decide(input("can I send the deposit by bank transfer?"), deps);
    expect(out.decision === "escalate" && out.reason).toBe("money_request");
  });
});

describe("clinic team alerts", () => {
  it("WhatsApp sends the offer as reply buttons", () => {
    const p = whatsappMessagePayload("923001234567", "Pick a time", [{ id: "appt:x", title: "1 · Tue 8 Dec 09:00" }]);
    expect(p.type).toBe("interactive");
    expect(JSON.stringify(p)).toContain('"type":"reply"');
    expect(whatsappMessagePayload("923001234567", "hi", null).type).toBe("text");
  });

  it("the Slack parent card for a clinic shows the reason only, and an emergency notifies the channel", () => {
    const conversation = { id: "c1", channel: "whatsapp", customer_name: "Ayesha", taken_over_name: null } as never;
    const decision = { decisionId: "d1", reasonLabel: "URGENT: possible medical emergency (the patient was sent the emergency number)", summary: "Chest pain", customerWants: "Help", suggestion: null } as never;
    const card = cardFor(conversation, decision, { businessName: "Clinic", minimal: true });
    expect(JSON.stringify(handoffBlocks(card))).not.toContain("Chest pain");
    expect(handoffText(card).startsWith("<!here>")).toBe(true);
    const shop = cardFor(conversation, decision, { businessName: "Shop" });
    expect(JSON.stringify(handoffBlocks(shop))).toContain("Chest pain");
  });
});
