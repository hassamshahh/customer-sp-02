// Appointment writes (invariant 10): each one runs once per idempotency key, is recorded in
// appointment_actions (the audit), and staff are told. The calendar call carries the same key, so a
// job retried after the calendar wrote but before we recorded it still never double-books.
import type pg from "pg";
import {
  PermanentAppointmentError,
  type Appointment,
  type AppointmentProvider,
  type Slot,
} from "../core/types.ts";
import { normalisePhone } from "../db/contacts.ts";

// How a patient is matched to appointments (invariant 4): a phone number by its digits, an email
// address in lower case.
export function patientKey(handle: string): string {
  const h = handle.trim();
  return h.includes("@") ? h.toLowerCase() : normalisePhone(h);
}

export type ActionKind = "book" | "reschedule" | "cancel" | "confirm";

export type ActionResult =
  // done: written now. already: the same key was written before (a retry or a second tap).
  | { status: "done" | "already"; appointment: StoredAppointment }
  | { status: "failed"; code: string; error: string };

export type StoredAppointment = Appointment & { localId: string; status: "booked" | "cancelled" };

export type ActionDeps = {
  db: pg.Pool;
  calendar: AppointmentProvider;
  // Tells staff (the Slack admin channel). Failures are logged, never block the patient's reply.
  notifyStaff: (text: string) => Promise<unknown>;
};

type ActionRow = { id: string; status: "pending" | "done" | "failed"; error: string | null; appointment_id: string | null };

type AppointmentRow = {
  id: string;
  provider_id: string;
  doctor_id: string;
  starts_at: Date;
  ends_at: Date;
  patient_handle: string;
  patient_name: string | null;
  status: "booked" | "cancelled";
};

function toStored(r: AppointmentRow): StoredAppointment {
  return {
    localId: r.id,
    id: r.provider_id,
    doctorId: r.doctor_id,
    start: new Date(r.starts_at).toISOString(),
    end: new Date(r.ends_at).toISOString(),
    patientHandle: r.patient_handle,
    patientName: r.patient_name,
    status: r.status,
  };
}

async function storedById(db: pg.Pool, localId: string | null): Promise<StoredAppointment | null> {
  if (!localId) return null;
  const { rows } = await db.query<AppointmentRow>("select * from appointments where id = $1", [localId]);
  return rows[0] ? toStored(rows[0]) : null;
}

// The local copy of a calendar appointment (created for one booked elsewhere, e.g. by reception).
async function upsertAppointment(
  db: pg.Pool,
  a: Appointment,
  conversationId: string | null,
  status: "booked" | "cancelled" = "booked",
): Promise<StoredAppointment> {
  const { rows } = await db.query<AppointmentRow>(
    `insert into appointments (provider_id, doctor_id, starts_at, ends_at, patient_handle, patient_name, conversation_id, status)
     values ($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict (provider_id) do update set doctor_id = excluded.doctor_id, starts_at = excluded.starts_at,
       ends_at = excluded.ends_at, status = excluded.status, updated_at = now(),
       conversation_id = coalesce(appointments.conversation_id, excluded.conversation_id),
       -- A moved appointment is reminded again at its new time.
       reminder_24h_at = case when appointments.starts_at = excluded.starts_at then appointments.reminder_24h_at end,
       reminder_2h_at = case when appointments.starts_at = excluded.starts_at then appointments.reminder_2h_at end
     returning *`,
    [a.id, a.doctorId, a.start, a.end, patientKey(a.patientHandle), a.patientName, conversationId, status],
  );
  return toStored(rows[0]!);
}

// Claims the key: a fresh row (pending) or the row a previous attempt left.
async function claim(
  db: pg.Pool,
  key: string,
  fields: { action: ActionKind; conversationId: string | null; providerId?: string | null; slot?: Slot | null },
): Promise<ActionRow> {
  const inserted = await db.query<ActionRow>(
    `insert into appointment_actions (idempotency_key, action, actor, conversation_id, provider_id, doctor_id, starts_at)
     values ($1,$2,'patient',$3,$4,$5,$6) on conflict (idempotency_key) do nothing
     returning id, status, error, appointment_id`,
    [key, fields.action, fields.conversationId, fields.providerId ?? null, fields.slot?.doctorId ?? null, fields.slot?.start ?? null],
  );
  if (inserted.rows[0]) return inserted.rows[0];
  const { rows } = await db.query<ActionRow>(
    "select id, status, error, appointment_id from appointment_actions where idempotency_key = $1",
    [key],
  );
  return rows[0]!;
}

async function settle(db: pg.Pool, id: string, appointment: StoredAppointment): Promise<void> {
  await db.query(
    "update appointment_actions set status = 'done', appointment_id = $2, provider_id = $3, error = null, done_at = now() where id = $1",
    [id, appointment.localId, appointment.id],
  );
}

async function fail(db: pg.Pool, id: string, error: PermanentAppointmentError): Promise<ActionResult> {
  await db.query("update appointment_actions set status = 'failed', error = $2 where id = $1", [id, `${error.code}: ${error.message}`.slice(0, 500)]);
  return { status: "failed", code: error.code, error: error.message };
}

async function tellStaff(deps: ActionDeps, actionId: string, text: string): Promise<void> {
  try {
    await deps.notifyStaff(text);
    await deps.db.query("update appointment_actions set staff_notified = true where id = $1", [actionId]);
  } catch (error) {
    console.error("[appointments] staff notification failed:", (error as Error).message);
  }
}

// Runs one write under its key. TransientAppointmentError propagates (the job retries with the same
// key); a permanent error is recorded and returned.
async function run(
  deps: ActionDeps,
  key: string,
  fields: Parameters<typeof claim>[2],
  write: () => Promise<StoredAppointment>,
  staffText: (a: StoredAppointment) => string,
): Promise<ActionResult> {
  const row = await claim(deps.db, key, fields);
  if (row.status === "done") {
    const appointment = await storedById(deps.db, row.appointment_id);
    if (appointment) return { status: "already", appointment };
  }
  if (row.status === "failed") {
    const [code, ...rest] = (row.error ?? "failed: ").split(": ");
    return { status: "failed", code: code ?? "failed", error: rest.join(": ") };
  }
  try {
    const appointment = await write();
    await settle(deps.db, row.id, appointment);
    await tellStaff(deps, row.id, staffText(appointment));
    return { status: "done", appointment };
  } catch (error) {
    if (error instanceof PermanentAppointmentError) return fail(deps.db, row.id, error);
    throw error;
  }
}

export type Describe = (a: Pick<Appointment, "doctorId" | "start">) => string;

export function bookAppointment(
  deps: ActionDeps,
  input: { key: string; conversationId: string | null; slot: Slot; patientHandle: string; patientName: string | null; channel: string; describe: Describe },
): Promise<ActionResult> {
  return run(
    deps,
    input.key,
    { action: "book", conversationId: input.conversationId, slot: input.slot },
    async () => {
      const booked = await deps.calendar.book({
        slot: input.slot,
        patientHandle: patientKey(input.patientHandle),
        patientName: input.patientName,
        idempotencyKey: input.key,
      });
      return upsertAppointment(deps.db, booked, input.conversationId);
    },
    (a) => `📅 New appointment booked by a patient (${input.channel}): ${input.describe(a)}, ${a.patientHandle}.`,
  );
}

export function rescheduleAppointment(
  deps: ActionDeps,
  input: { key: string; conversationId: string | null; appointment: Appointment; slot: Slot; describe: Describe },
): Promise<ActionResult> {
  return run(
    deps,
    input.key,
    { action: "reschedule", conversationId: input.conversationId, providerId: input.appointment.id, slot: input.slot },
    async () => {
      const moved = await deps.calendar.reschedule({ appointment: input.appointment, slot: input.slot, idempotencyKey: input.key });
      return upsertAppointment(deps.db, moved, input.conversationId);
    },
    (a) => `📅 Appointment moved by the patient: was ${input.describe(input.appointment)}, now ${input.describe(a)}, ${a.patientHandle}.`,
  );
}

export function cancelAppointment(
  deps: ActionDeps,
  input: { key: string; conversationId: string | null; appointment: Appointment; describe: Describe },
): Promise<ActionResult> {
  return run(
    deps,
    input.key,
    { action: "cancel", conversationId: input.conversationId, providerId: input.appointment.id },
    async () => {
      await deps.calendar.cancel({ appointment: input.appointment, idempotencyKey: input.key });
      return upsertAppointment(deps.db, input.appointment, input.conversationId, "cancelled");
    },
    (a) => `📅 Appointment cancelled by the patient: ${input.describe(a)}, ${a.patientHandle}.`,
  );
}

// The patient confirmed they will come (a reminder's Confirm button). Only our own record changes.
export function confirmAttendance(
  deps: ActionDeps,
  input: { key: string; conversationId: string | null; appointment: Appointment; describe: Describe },
): Promise<ActionResult> {
  return run(
    deps,
    input.key,
    { action: "confirm", conversationId: input.conversationId, providerId: input.appointment.id },
    async () => {
      const stored = await upsertAppointment(deps.db, input.appointment, input.conversationId);
      await deps.db.query("update appointments set confirmed_at = now(), updated_at = now() where id = $1", [stored.localId]);
      return stored;
    },
    (a) => `✅ Patient confirmed their appointment: ${input.describe(a)}, ${a.patientHandle}.`,
  );
}
