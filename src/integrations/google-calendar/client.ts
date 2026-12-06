// Google Calendar over fetch, as a service account (no SDK). Each doctor's calendar, or the clinic's
// shared one, is shared with the service account's email ("Make changes to events").
//   - Free slots: the clinic's slot rules minus the calendar's busy events.
//   - Writes are idempotent: an event id is derived from the idempotency key, so a retried insert
//     answers 409 and we return the event that is already there.
//   - Patients are found by a private extended property holding their phone digits or email.
// 401/403/404 and other 4xx are permanent; 429, 5xx and network faults are transient.
import { createHash, createSign } from "node:crypto";
import { z } from "zod";
import type { ClinicConfig } from "../../config/client.ts";
import { freeSlots, type Busy } from "../../appointments/slots.ts";
import { patientKey } from "../../appointments/actions.ts";
import {
  PermanentAppointmentError,
  TransientAppointmentError,
  type Appointment,
  type AppointmentProvider,
  type Slot,
} from "../../core/types.ts";
import { slotRules } from "./rules.ts";

const API = "https://www.googleapis.com/calendar/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/calendar.events";
const TIMEOUT_MS = 15_000;

export type ServiceAccount = { email: string; privateKey: string };

const TokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().optional() });
const When = z.object({ dateTime: z.string().optional(), date: z.string().optional() });
const EventSchema = z.object({
  id: z.string(),
  status: z.string().optional(),
  transparency: z.string().optional(),
  summary: z.string().optional(),
  start: When.optional(),
  end: When.optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).optional(),
});
type CalendarEvent = z.infer<typeof EventSchema>;
const ListSchema = z.object({ items: z.array(EventSchema).default([]), nextPageToken: z.string().optional() });

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

// A signed JWT the token endpoint swaps for an access token (RFC 7523).
export function serviceAccountAssertion(account: ServiceAccount, now: Date): string {
  const iat = Math.floor(now.getTime() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: account.email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(account.privateKey))}`;
}

// Google event ids allow 0-9 and a-v; a sha256 in hex fits, and the same key always gives the same id.
export function eventIdFor(idempotencyKey: string): string {
  return createHash("sha256").update(idempotencyKey).digest("hex");
}

function failure(status: number, text: string, what: string): Error {
  const detail = `${what}: HTTP ${status} ${text.slice(0, 200)}`;
  if (status === 429 || status >= 500) return new TransientAppointmentError(`Google Calendar is unavailable (${detail})`);
  if (status === 401) return new PermanentAppointmentError(`Google rejected the service account (${detail})`, "credentials");
  if (status === 403) return new PermanentAppointmentError(`The service account has no access to this calendar (${detail})`, "no_access");
  if (status === 404) return new PermanentAppointmentError(`Calendar or event not found (${detail})`, "not_found");
  return new PermanentAppointmentError(`Google Calendar refused the request (${detail})`, "rejected");
}

export class GoogleCalendar implements AppointmentProvider {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly clinic: ClinicConfig,
    private readonly timezone: string,
    private readonly account: ServiceAccount,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private calendarFor(doctorId: string): string {
    const doctor = this.clinic.doctors.find((d) => d.id === doctorId);
    const id = doctor?.calendarId ?? this.clinic.sharedCalendarId;
    if (!id) throw new PermanentAppointmentError(`No calendar for doctor ${doctorId}`, "no_calendar");
    return id;
  }

  private shared(doctorId: string): boolean {
    return !this.clinic.doctors.find((d) => d.id === doctorId)?.calendarId;
  }

  private async send(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw new TransientAppointmentError(`Google Calendar request failed (${what}): ${(error as Error).message}`);
    }
  }

  private async accessToken(): Promise<string> {
    const now = this.clock();
    if (this.token && this.token.expiresAt - 60_000 > now.getTime()) return this.token.value;
    const res = await this.send(
      TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: serviceAccountAssertion(this.account, now),
        }).toString(),
      },
      "token",
    );
    const text = await res.text();
    if (!res.ok) throw failure(res.status === 400 ? 401 : res.status, text, "token");
    const parsed = TokenSchema.safeParse(JSON.parse(text || "{}"));
    if (!parsed.success) throw new TransientAppointmentError("Google returned an unexpected token response");
    this.token = { value: parsed.data.access_token, expiresAt: now.getTime() + (parsed.data.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }

  // One API call; returns the parsed JSON, or null for 409 (already exists) and, when allowed, 404/410.
  private async call(
    method: string,
    path: string,
    what: string,
    options: { query?: Record<string, string>; body?: unknown; okMissing?: boolean } = {},
  ): Promise<unknown> {
    const url = new URL(`${API}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
    const res = await this.send(
      url.toString(),
      {
        method,
        headers: { Authorization: `Bearer ${await this.accessToken()}`, ...(options.body ? { "Content-Type": "application/json" } : {}) },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      },
      what,
    );
    if (res.status === 409) return null;
    if (options.okMissing && (res.status === 404 || res.status === 410)) return null;
    const text = await res.text();
    if (!res.ok) throw failure(res.status, text, what);
    return text ? JSON.parse(text) : {};
  }

  private async list(calendarId: string, query: Record<string, string>): Promise<CalendarEvent[]> {
    const events: CalendarEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const raw = await this.call("GET", `/calendars/${encodeURIComponent(calendarId)}/events`, "list events", {
        query: { singleEvents: "true", orderBy: "startTime", maxResults: "2500", ...query, ...(pageToken ? { pageToken } : {}) },
      });
      const parsed = ListSchema.safeParse(raw);
      if (!parsed.success) throw new TransientAppointmentError("Google returned an unexpected event list");
      events.push(...parsed.data.items);
      pageToken = parsed.data.nextPageToken;
      if (!pageToken) break;
    }
    return events;
  }

  private toAppointment(e: CalendarEvent, fallbackDoctor?: string): Appointment | null {
    const start = e.start?.dateTime;
    const end = e.end?.dateTime;
    const props = e.extendedProperties?.private ?? {};
    const doctorId = props.doctorId ?? fallbackDoctor;
    if (!start || !end || !doctorId || !props.patient || e.status === "cancelled") return null;
    return {
      id: e.id,
      doctorId,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      patientHandle: props.patient,
      patientName: props.patientName ?? null,
    };
  }

  async listSlots(input: { from: Date; to: Date; doctorId?: string | null }): Promise<Slot[]> {
    const rules = slotRules(this.clinic, this.timezone);
    const busy = new Map<string, Busy[]>();
    // Look back one slot so an event that started before `from` still blocks.
    const timeMin = new Date(input.from.getTime() - (rules.slotMinutes + rules.bufferMinutes) * 60_000).toISOString();
    for (const doctor of this.clinic.doctors) {
      if (input.doctorId && doctor.id !== input.doctorId) continue;
      const events = await this.list(this.calendarFor(doctor.id), { timeMin, timeMax: input.to.toISOString() });
      const shared = this.shared(doctor.id);
      busy.set(
        doctor.id,
        events
          .filter((e) => e.status !== "cancelled" && e.transparency !== "transparent")
          // On a shared calendar an event blocks its own doctor, or everyone when it names no doctor.
          .filter((e) => !shared || !e.extendedProperties?.private?.doctorId || e.extendedProperties.private.doctorId === doctor.id)
          .map((e) => ({
            start: e.start?.dateTime ?? `${e.start?.date}T00:00:00Z`,
            end: e.end?.dateTime ?? `${e.end?.date}T00:00:00Z`,
          })),
      );
    }
    return freeSlots(rules, busy, input.from, input.to, input.doctorId);
  }

  async book(input: { slot: Slot; patientHandle: string; patientName: string | null; idempotencyKey: string }): Promise<Appointment> {
    const calendarId = this.calendarFor(input.slot.doctorId);
    const id = eventIdFor(input.idempotencyKey);
    const handle = patientKey(input.patientHandle);
    const created = await this.call("POST", `/calendars/${encodeURIComponent(calendarId)}/events`, "book", {
      body: {
        id,
        summary: `Appointment: ${input.patientName ?? handle}`,
        description: `Booked by the patient through the support assistant. Contact: ${handle}`,
        start: { dateTime: input.slot.start },
        end: { dateTime: input.slot.end },
        extendedProperties: {
          private: { patient: handle, doctorId: input.slot.doctorId, bookedBy: "support-assistant", ...(input.patientName ? { patientName: input.patientName } : {}) },
        },
      },
    });
    // 409: this key already booked (a retried job). Return the event that is there.
    const raw = created ?? (await this.call("GET", `/calendars/${encodeURIComponent(calendarId)}/events/${id}`, "read booking"));
    const parsed = EventSchema.safeParse(raw);
    const appointment = parsed.success ? this.toAppointment(parsed.data, input.slot.doctorId) : null;
    if (!appointment) throw new TransientAppointmentError("Google returned an unexpected event after booking");
    return appointment;
  }

  async reschedule(input: { appointment: Appointment; slot: Slot; idempotencyKey: string }): Promise<Appointment> {
    if (input.slot.doctorId !== input.appointment.doctorId && !this.shared(input.slot.doctorId)) {
      throw new PermanentAppointmentError("Moving an appointment to another doctor's calendar is not supported", "different_doctor");
    }
    const raw = await this.call(
      "PATCH",
      `/calendars/${encodeURIComponent(this.calendarFor(input.appointment.doctorId))}/events/${encodeURIComponent(input.appointment.id)}`,
      "reschedule",
      { body: { start: { dateTime: input.slot.start }, end: { dateTime: input.slot.end }, extendedProperties: { private: { doctorId: input.slot.doctorId } } } },
    );
    const parsed = EventSchema.safeParse(raw);
    const moved = parsed.success ? this.toAppointment(parsed.data, input.slot.doctorId) : null;
    // PATCH answers with the whole event; fall back to what we asked for if properties are trimmed.
    return moved ?? { ...input.appointment, ...input.slot };
  }

  async cancel(input: { appointment: Appointment; idempotencyKey: string }): Promise<void> {
    await this.call(
      "DELETE",
      `/calendars/${encodeURIComponent(this.calendarFor(input.appointment.doctorId))}/events/${encodeURIComponent(input.appointment.id)}`,
      "cancel",
      { okMissing: true },
    );
  }

  async findByPatient(input: { patientHandle: string; from: Date }): Promise<Appointment[]> {
    const handle = patientKey(input.patientHandle);
    const calendars = new Map<string, string | undefined>();
    for (const d of this.clinic.doctors) calendars.set(this.calendarFor(d.id), d.calendarId ? d.id : undefined);
    const found = new Map<string, Appointment>();
    for (const [calendarId, doctorId] of calendars) {
      const events = await this.list(calendarId, { timeMin: input.from.toISOString(), privateExtendedProperty: `patient=${handle}` });
      for (const e of events) {
        const a = this.toAppointment(e, doctorId);
        if (a && a.patientHandle === handle) found.set(a.id, a);
      }
    }
    return [...found.values()].sort((a, b) => a.start.localeCompare(b.start));
  }

  async ping(): Promise<void> {
    const first = this.clinic.doctors[0];
    if (!first) throw new PermanentAppointmentError("No doctors configured", "no_calendar");
    await this.call("GET", `/calendars/${encodeURIComponent(this.calendarFor(first.id))}/events`, "ping", { query: { maxResults: "1" } });
  }
}

// The service account from the environment. The key may come with "\n" escapes (as in the JSON file).
export function serviceAccountFromEnv(email: string | undefined, key: string | undefined): ServiceAccount | null {
  if (!email || !key) return null;
  return { email, privateKey: key.replace(/\\n/g, "\n") };
}
