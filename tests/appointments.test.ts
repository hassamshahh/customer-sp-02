import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createVerify, generateKeyPairSync } from "node:crypto";
import type pg from "pg";
import { ensureConversation, insertInboundMessage } from "../src/db/repo.ts";
import { processInboundMessage, type ProcessDeps } from "../src/pipeline/process-message.ts";
import { setSetting } from "../src/db/settings.ts";
import { FakeCalendar } from "../src/integrations/google-calendar/fake.ts";
import { slotRules } from "../src/integrations/google-calendar/rules.ts";
import { GoogleCalendar, eventIdFor, serviceAccountAssertion } from "../src/integrations/google-calendar/client.ts";
import { bookAppointment } from "../src/appointments/actions.ts";
import { appointmentPayload, parseAppointmentPayload } from "../src/appointments/payload.ts";
import { sendAppointmentReminders } from "../src/appointments/reminders.ts";
import { TransientSendError } from "../src/channels/types.ts";
import { PermanentAppointmentError, TransientAppointmentError, type Classification } from "../src/core/types.ts";
import { clinicPack } from "../src/verticals/clinic/pack.ts";
import { classification, fakeClassifier, reset, testPool } from "./helpers.ts";
import { CLINIC } from "./fixtures/clinic.ts";

const TZ = "Asia/Karachi";
const NOW = new Date("2026-12-07T05:00:00Z");
const PHONE = "923001234567";

const db: pg.Pool = testPool();
afterAll(async () => {
  await db.end();
});

let calendar: FakeCalendar;
let staff: string[];
beforeEach(async () => {
  await reset(db);
  await setSetting(db, "mode", "autopilot");
  calendar = new FakeCalendar(slotRules(CLINIC, TZ));
  staff = [];
});

const neverAnswer = {
  async answer(): Promise<never> {
    throw new Error("the answerer must not run");
  },
};

function deps(c: Partial<Classification> = {}): ProcessDeps {
  return {
    classifier: fakeClassifier(classification({ intent: "appointment_booking", ...c })),
    answerer: neverAnswer,
    pack: clinicPack(CLINIC, TZ),
    appointments: calendar,
    clinic: { config: CLINIC, timezone: TZ },
    notifyStaff: async (text) => void staff.push(text),
  };
}

async function conversation(channel: "whatsapp" | "email" = "whatsapp", handle = PHONE) {
  return ensureConversation(db, { channel, customerName: "Ayesha Khan", customerHandle: handle });
}

async function inbound(conversationId: string, body: string, buttonPayload: string | null = null, channel: "whatsapp" | "email" = "whatsapp") {
  const { messageId } = await insertInboundMessage(db, { conversationId, channel, body, buttonPayload });
  return messageId;
}

async function offerButtons(conversationId: string) {
  const { rows } = await db.query<{ id: string; buttons: { id: string; title: string }[] }>(
    "select id, buttons from messages where conversation_id = $1 and buttons is not null order by created_at desc limit 1",
    [conversationId],
  );
  return rows[0]!;
}

async function lastReply(conversationId: string) {
  const { rows } = await db.query<{ body: string }>(
    "select body from messages where conversation_id = $1 and direction = 'outbound' order by created_at desc limit 1",
    [conversationId],
  );
  return rows[0]?.body ?? "";
}

describe("booking through an offer (invariant 10)", () => {
  it("offer → tap → booked once, audited, staff told; a second tap or a retried job books nothing more", async () => {
    const c = await conversation();
    await processInboundMessage(db, await inbound(c, "I'd like an appointment"), deps(), NOW);
    const offer = await offerButtons(c);
    expect(offer.buttons).toHaveLength(3);
    expect(calendar.events.size).toBe(0); // nothing booked by the offer itself

    const tap = await inbound(c, offer.buttons[1]!.title, offer.buttons[1]!.id);
    const r = await processInboundMessage(db, tap, deps(), NOW);
    expect(r.status === "processed" && r.outcome.decision).toBe("auto_reply");
    expect(await lastReply(c)).toMatch(/^Booked: Mon 7 Dec 12:20 with Dr Sana Malik/);
    expect(calendar.events.size).toBe(1);

    const { rows: actions } = await db.query("select idempotency_key, action, actor, status, staff_notified from appointment_actions");
    expect(actions).toEqual([{ idempotency_key: `book:${offer.id}`, action: "book", actor: "patient", status: "done", staff_notified: true }]);
    expect(staff).toHaveLength(1);
    expect(staff[0]).toContain("Dr Sana Malik");
    const { rows: appts } = await db.query("select patient_handle, doctor_id, status from appointments");
    expect(appts).toEqual([{ patient_handle: PHONE, doctor_id: "dr-sana", status: "booked" }]);

    // The same job retried: already decided, nothing happens.
    expect((await processInboundMessage(db, tap, deps(), NOW)).status).toBe("skipped");
    // Another button on the same offer: the offer already booked; the patient is told what is booked.
    await processInboundMessage(db, await inbound(c, offer.buttons[0]!.title, offer.buttons[0]!.id), deps(), NOW);
    expect(await lastReply(c)).toMatch(/^Booked: Mon 7 Dec 12:20/);
    expect(calendar.events.size).toBe(1);
    expect(calendar.calls.filter((x) => x.op === "book")).toHaveLength(1);
    expect(staff).toHaveLength(1);
  });

  it("the calendar call carries the key: a write retried after a crash returns the same appointment", async () => {
    const slot = { doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z", end: "2026-12-08T04:20:00.000Z" };
    const a = await calendar.book({ slot, patientHandle: PHONE, patientName: null, idempotencyKey: "book:k1" });
    const b = await calendar.book({ slot, patientHandle: PHONE, patientName: null, idempotencyKey: "book:k1" });
    expect(b.id).toBe(a.id);
    await expect(calendar.book({ slot, patientHandle: "923339999999", patientName: null, idempotencyKey: "book:k2" })).rejects.toBeInstanceOf(
      PermanentAppointmentError,
    );
  });

  it("a calendar outage throws (the job retries with the same key); nothing is recorded as done", async () => {
    const c = await conversation();
    calendar.down = true;
    const slot = { doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z", end: "2026-12-08T04:20:00.000Z" };
    const run = () =>
      bookAppointment(
        { db, calendar, notifyStaff: async () => {} },
        { key: "book:x", conversationId: c, slot, patientHandle: PHONE, patientName: null, channel: "whatsapp", describe: () => "t" },
      );
    await expect(run()).rejects.toBeInstanceOf(TransientAppointmentError);
    calendar.down = false;
    expect((await run()).status).toBe("done");
    expect(calendar.events.size).toBe(1);
  });

  it("a slot taken meanwhile, an expired offer, or a button from an older offer books nothing", async () => {
    const c = await conversation();
    await processInboundMessage(db, await inbound(c, "appointment please"), deps(), NOW);
    const offer = await offerButtons(c);
    const first = parseAppointmentPayload(offer.buttons[0]!.id)!;
    if (first.action !== "book") throw new Error("expected a booking button");
    calendar.add({ doctorId: first.doctorId, start: first.start, end: new Date(Date.parse(first.start) + 20 * 60_000).toISOString(), patientHandle: "923339999999", patientName: null });
    await processInboundMessage(db, await inbound(c, "1", offer.buttons[0]!.id), deps(), NOW);
    expect(await lastReply(c)).toMatch(/no longer free/);

    // The offer's created_at comes from the database clock, so count from whichever is later.
    const later = new Date(Math.max(NOW.getTime(), Date.now()) + 25 * 3_600_000);
    await processInboundMessage(db, await inbound(c, "2", offer.buttons[1]!.id), deps(), later);
    expect(await lastReply(c)).toMatch(/expired/);

    // A made-up button (not in the latest offer).
    const forged = appointmentPayload({ action: "book", language: "en", doctorId: "dr-sana", start: "2026-12-09T04:00:00.000Z" });
    await processInboundMessage(db, await inbound(c, "x", forged), deps(), NOW);
    expect(await lastReply(c)).toMatch(/expired/);
    expect([...calendar.events.values()].filter((e) => e.patientHandle === PHONE)).toHaveLength(0);
  });

  it("on email, a reply with an option's number books it; any other text is an ordinary message", async () => {
    const c = await conversation("email", "ayesha@example.com");
    await processInboundMessage(db, await inbound(c, "Can I book an appointment?", null, "email"), deps(), NOW);
    const offer = await offerButtons(c);
    expect(offer.buttons).toHaveLength(3);
    await processInboundMessage(db, await inbound(c, "2\n\nThanks, Ayesha", null, "email"), deps(), NOW);
    expect(await lastReply(c)).toMatch(/^Booked: Mon 7 Dec 12:20/);
    expect([...calendar.events.values()][0]!.patientHandle).toBe("ayesha@example.com");
  });
});

describe("reminder taps and changes", () => {
  const appt = () =>
    calendar.add({ doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z", end: "2026-12-08T04:20:00.000Z", patientHandle: PHONE, patientName: "Ayesha" });

  it("Cancel cancels the sender's own appointment once; Confirm records attendance", async () => {
    const a = appt();
    const c = await conversation();
    await processInboundMessage(db, await inbound(c, "Confirm", appointmentPayload({ action: "confirm", language: "en", appointmentId: a.id })), deps(), NOW);
    expect(await lastReply(c)).toMatch(/see you on Tue 8 Dec 09:00/);
    expect((await db.query("select confirmed_at from appointments")).rows[0].confirmed_at).not.toBeNull();

    const cancel = appointmentPayload({ action: "cancel", language: "en", appointmentId: a.id });
    await processInboundMessage(db, await inbound(c, "Cancel", cancel), deps(), NOW);
    expect(await lastReply(c)).toMatch(/cancelled/);
    expect(calendar.events.size).toBe(0);
    expect((await db.query("select status from appointments")).rows[0].status).toBe("cancelled");
    expect(staff.some((s) => s.includes("cancelled"))).toBe(true);
  });

  it("a forged email (sender not authenticated) cannot see, move or cancel the patient's appointment", async () => {
    calendar.add({ doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z", end: "2026-12-08T04:20:00.000Z", patientHandle: "ayesha@example.com", patientName: "Ayesha" });
    const c = await conversation("email", "ayesha@example.com");
    const forged = async (body: string) =>
      (await insertInboundMessage(db, { conversationId: c, channel: "email", body, senderUnverified: true })).messageId;

    const ask = await processInboundMessage(db, await forged("Please cancel my appointment"), deps({ intent: "appointment_change" }), NOW);
    expect(ask.status === "processed" && ask.outcome.decision).toBe("escalate");
    expect((await db.query("select count(*)::int as n from messages where buttons is not null")).rows[0].n).toBe(0);

    // A blind "3" (Cancel is the last option of a change offer) changes nothing either.
    await processInboundMessage(db, await forged("3"), deps({ intent: "appointment_change" }), NOW);
    expect(calendar.events.size).toBe(1);
    expect((await db.query("select count(*)::int as n from appointment_actions")).rows[0].n).toBe(0);
  });

  it("nobody can act on someone else's appointment (invariant 4)", async () => {
    const a = appt();
    const c = await conversation("whatsapp", "923339999999");
    const r = await processInboundMessage(db, await inbound(c, "Cancel", appointmentPayload({ action: "cancel", language: "en", appointmentId: a.id })), deps(), NOW);
    expect(r.status === "processed" && r.outcome.decision === "escalate" && r.outcome.reason).toBe("appointment_not_found");
    expect(calendar.events.size).toBe(1);
  });

  it("Reschedule offers new times; tapping one moves the appointment", async () => {
    const a = appt();
    const c = await conversation();
    await processInboundMessage(db, await inbound(c, "Reschedule", appointmentPayload({ action: "reschedule", language: "en", appointmentId: a.id })), deps(), NOW);
    const offer = await offerButtons(c);
    expect(offer.buttons.map((b) => parseAppointmentPayload(b.id)?.action)).toEqual(["move", "move", "cancel"]);
    await processInboundMessage(db, await inbound(c, offer.buttons[0]!.title, offer.buttons[0]!.id), deps(), NOW);
    expect(await lastReply(c)).toMatch(/^Done: your appointment is now Mon 7 Dec 12:00/);
    expect(calendar.events.get(a.id)!.start).toBe("2026-12-07T07:00:00.000Z");
  });
});

describe("appointment reminders", () => {
  const clinic = { config: CLINIC, timezone: TZ };
  let sends: { to: string; name: string; bodyParams: string[]; buttonPayloads?: string[] }[];
  const ready = async () => ({ ready: true as const });

  async function stored(startsAt: string, createdAt = "2026-12-01T00:00:00Z") {
    const a = calendar.add({ doctorId: "dr-sana", start: startsAt, end: new Date(Date.parse(startsAt) + 20 * 60_000).toISOString(), patientHandle: PHONE, patientName: "Ayesha" });
    await db.query(
      "insert into appointments (provider_id, doctor_id, starts_at, ends_at, patient_handle, patient_name, created_at) values ($1,'dr-sana',$2,$3,$4,'Ayesha',$5)",
      [a.id, a.start, a.end, PHONE, createdAt],
    );
    return a;
  }
  const run = (now: Date, send = async (s: (typeof sends)[number]) => (sends.push(s), { providerMessageId: `wamid.${sends.length}` })) =>
    sendAppointmentReminders(db, clinic, "Example Clinic", { calendar, sendTemplate: send, templateReady: ready, now });

  beforeEach(() => {
    sends = [];
  });

  it("sends the 24-hour and the 2-hour reminder once each, with Confirm / Reschedule / Cancel", async () => {
    await stored("2026-12-08T04:00:00.000Z");
    expect((await run(NOW)).sent).toBe(1);
    expect(sends[0]!.name).toBe("maton_appt_reminder_24h");
    expect(sends[0]!.bodyParams).toEqual(["Ayesha", "Example Clinic", "Dr Sana Malik", "Tue 8 Dec 09:00"]);
    expect(sends[0]!.buttonPayloads!.map((p) => parseAppointmentPayload(p)?.action)).toEqual(["confirm", "reschedule", "cancel"]);
    expect((await run(NOW)).sent).toBe(0);
    const twoHoursBefore = new Date("2026-12-08T02:30:00Z");
    expect((await run(twoHoursBefore)).sent).toBe(1);
    expect(sends[1]!.name).toBe("maton_appt_reminder_2h");
    expect((await run(twoHoursBefore)).sent).toBe(0);
  });

  it("does not remind an appointment cancelled or moved in the calendar, or one booked too late for the 24-hour one", async () => {
    const a = await stored("2026-12-08T04:00:00.000Z");
    calendar.events.delete(a.id);
    expect((await run(NOW)).skipped).toBe(1);
    expect((await db.query("select status from appointments")).rows[0].status).toBe("cancelled");
    await reset(db);
    await stored("2026-12-08T04:00:00.000Z", "2026-12-07T05:00:00Z");
    expect((await run(NOW)).sent).toBe(0);
  });

  it("a passing send failure releases the claim so the next run tries again", async () => {
    await stored("2026-12-08T04:00:00.000Z");
    const failing = async () => {
      throw new TransientSendError("Meta is down", "unavailable");
    };
    const r = await run(NOW, failing);
    expect(r.failed).toBe(1);
    expect(r.problem).toContain("Meta is down");
    expect((await run(NOW)).sent).toBe(1);
  });
});

describe("Google Calendar adapter (fetch, service account)", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = { email: "bot@clinic.iam.gserviceaccount.com", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };

  type Call = { url: string; method: string; body: string | null };
  function fakeGoogle(handler: (call: Call) => { status: number; json?: unknown }) {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const call = { url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null };
      calls.push(call);
      if (call.url.startsWith("https://oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }));
      const r = handler(call);
      return new Response(r.json === undefined ? "" : JSON.stringify(r.json), { status: r.status });
    }) as typeof fetch;
    return { calls, client: new GoogleCalendar(CLINIC, TZ, account, fetchImpl, () => NOW) };
  }

  it("signs an RS256 assertion for the calendar scope", () => {
    const jwt = serviceAccountAssertion(account, NOW);
    const [h, p, s] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(claims).toMatchObject({ iss: account.email, aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/calendar.events" });
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${p}`);
    expect(v.verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });

  it("free slots are the hours minus busy events", async () => {
    const { client, calls } = fakeGoogle((call) => {
      expect(call.url).toContain("singleEvents=true");
      return { status: 200, json: { items: [{ id: "e1", start: { dateTime: "2026-12-07T07:00:00Z" }, end: { dateTime: "2026-12-07T07:20:00Z" } }] } };
    });
    const slots = await client.listSlots({ from: new Date("2026-12-07T07:00:00Z"), to: new Date("2026-12-07T08:00:00Z"), doctorId: "dr-sana" });
    expect(slots.map((s) => s.start)).toEqual(["2026-12-07T07:20:00.000Z", "2026-12-07T07:40:00.000Z"]);
    expect(calls.filter((c) => c.url.includes("/calendars/sana%40example.com/events"))).toHaveLength(1);
  });

  it("booking is idempotent: the event id comes from the key, and a 409 returns the event already there", async () => {
    const event = {
      id: eventIdFor("book:k"),
      start: { dateTime: "2026-12-08T04:00:00Z" },
      end: { dateTime: "2026-12-08T04:20:00Z" },
      extendedProperties: { private: { patient: PHONE, doctorId: "dr-sana" } },
    };
    const { client, calls } = fakeGoogle((call) => (call.method === "POST" ? { status: 409, json: { error: "duplicate" } } : { status: 200, json: event }));
    const booked = await client.book({ slot: { doctorId: "dr-sana", start: "2026-12-08T04:00:00.000Z", end: "2026-12-08T04:20:00.000Z" }, patientHandle: "+92 300 1234567", patientName: null, idempotencyKey: "book:k" });
    expect(booked.id).toBe(eventIdFor("book:k"));
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/events"))!;
    expect(JSON.parse(post.body!)).toMatchObject({ id: eventIdFor("book:k"), extendedProperties: { private: { patient: PHONE } } });
    expect(eventIdFor("book:k")).toMatch(/^[0-9a-v]{5,1024}$/);
  });

  it("finds a patient by the private property; permanent and transient errors are told apart", async () => {
    const { client, calls } = fakeGoogle(() => ({ status: 200, json: { items: [] } }));
    await client.findByPatient({ patientHandle: "+923001234567", from: NOW });
    expect(calls.some((c) => decodeURIComponent(c.url).includes(`privateExtendedProperty=patient=${PHONE}`))).toBe(true);

    await expect(fakeGoogle(() => ({ status: 403 })).client.ping()).rejects.toMatchObject({ code: "no_access" });
    await expect(fakeGoogle(() => ({ status: 503 })).client.ping()).rejects.toBeInstanceOf(TransientAppointmentError);
    // Cancelling an event that is already gone is fine.
    await expect(
      fakeGoogle(() => ({ status: 410 })).client.cancel({
        appointment: { id: "e1", doctorId: "dr-sana", start: "", end: "", patientHandle: PHONE, patientName: null },
        idempotencyKey: "cancel:e1",
      }),
    ).resolves.toBeUndefined();
  });
});
