// Appointment reminders (module appointment_reminders): a utility template 24 hours and 2 hours
// before each appointment booked or changed through the assistant, with Confirm / Reschedule /
// Cancel buttons (answered by appointments/tap.ts). Each reminder is claimed before it is sent, so
// a retried run never sends it twice. Before sending, the calendar is checked again: an
// appointment cancelled or moved there (e.g. by reception) is not reminded at its old time.
import type pg from "pg";
import {
  APPOINTMENT_REMINDER_24H_TEMPLATE,
  APPOINTMENT_REMINDER_2H_TEMPLATE,
} from "../config/notifications.ts";
import type { AppointmentProvider } from "../core/types.ts";
import { templateReady } from "../channels/whatsapp/template-status.ts";
import { sendWhatsAppTemplate, type TemplateSend } from "../channels/whatsapp/template-send.ts";
import { PermanentSendError, TransientSendError } from "../channels/types.ts";
import { recordTemplateMessage, renderTemplate } from "../db/repo.ts";
import { accountLevel } from "../orders/cod-sync.ts";
import { doctorName } from "../verticals/clinic/offers.ts";
import type { ClinicSettings } from "./live.ts";
import { appointmentPayload } from "./payload.ts";
import { formatSlotTime } from "./slots.ts";

export type ReminderDeps = {
  calendar: AppointmentProvider | null;
  sendTemplate?: (send: TemplateSend) => Promise<{ providerMessageId: string }>;
  templateReady?: (name: string, language: string) => Promise<{ ready: true } | { ready: false; reason: string }>;
  now?: Date;
};

export type ReminderResult = { sent: number; skipped: number; failed: number; problem: string | null };

const KINDS = [
  { column: "reminder_24h_at", hours: 24, template: APPOINTMENT_REMINDER_24H_TEMPLATE },
  { column: "reminder_2h_at", hours: 2, template: APPOINTMENT_REMINDER_2H_TEMPLATE },
] as const;

type Row = { id: string; provider_id: string; doctor_id: string; starts_at: Date; patient_handle: string; patient_name: string | null };

export async function sendAppointmentReminders(
  db: pg.Pool,
  clinic: ClinicSettings,
  businessName: string,
  deps: ReminderDeps,
): Promise<ReminderResult> {
  const result: ReminderResult = { sent: 0, skipped: 0, failed: 0, problem: null };
  if (!deps.calendar) return { ...result, problem: "The appointment calendar is not configured (GOOGLE_SERVICE_ACCOUNT_*)." };
  const now = deps.now ?? new Date();
  const send = deps.sendTemplate ?? ((s: TemplateSend) => sendWhatsAppTemplate(s));
  const ready = deps.templateReady ?? ((name: string, language: string) => templateReady(db, name, language));

  for (const kind of KINDS) {
    // Due: inside the window (the 24-hour one stops where the 2-hour one starts), and booked early
    // enough that this reminder makes sense. Email patients have no WhatsApp number to remind.
    const nextWindow = kind.hours === 24 ? 2 : 0;
    const { rows } = await db.query<Row>(
      `select id, provider_id, doctor_id, starts_at, patient_handle, patient_name from appointments
       where status = 'booked' and ${kind.column} is null and patient_handle not like '%@%'
         and starts_at > $1::timestamptz + make_interval(hours => $2) and starts_at <= $1::timestamptz + make_interval(hours => $3)
         and created_at <= starts_at - make_interval(hours => $3)
       order by starts_at limit 100`,
      [now, nextWindow, kind.hours],
    );
    if (!rows.length) continue;

    const readiness = await ready(kind.template.name, kind.template.language);
    if (!readiness.ready) {
      result.problem ??= readiness.reason;
      continue;
    }

    for (const r of rows) {
      // Still in the calendar at the same time? If not, update our copy and do not remind.
      const current = (await deps.calendar.findByPatient({ patientHandle: r.patient_handle, from: now })).find((a) => a.id === r.provider_id);
      if (!current) {
        await db.query("update appointments set status = 'cancelled', updated_at = now() where id = $1", [r.id]);
        result.skipped += 1;
        continue;
      }
      if (current.start !== new Date(r.starts_at).toISOString()) {
        await db.query(
          "update appointments set starts_at = $2, ends_at = $3, reminder_24h_at = null, reminder_2h_at = null, updated_at = now() where id = $1",
          [r.id, current.start, current.end],
        );
        result.skipped += 1;
        continue;
      }

      // Claim first: at most one reminder of each kind, whatever happens next.
      const claimed = await db.query(`update appointments set ${kind.column} = now() where id = $1 and ${kind.column} is null`, [r.id]);
      if (claimed.rowCount !== 1) continue;

      const values = [
        (r.patient_name ?? "").trim() || "there",
        businessName,
        doctorName(clinic.config, r.doctor_id),
        formatSlotTime(new Date(r.starts_at).toISOString(), clinic.timezone),
      ];
      try {
        const { providerMessageId } = await send({
          to: r.patient_handle,
          name: kind.template.name,
          language: kind.template.language,
          bodyParams: values,
          buttonPayloads: (["confirm", "reschedule", "cancel"] as const).map((action) =>
            appointmentPayload({ action, language: "en", appointmentId: r.provider_id }),
          ),
        });
        await recordTemplateMessage(db, {
          phone: r.patient_handle,
          customerName: r.patient_name,
          body: renderTemplate(kind.template.body, values),
          providerMessageId,
        });
        result.sent += 1;
      } catch (error) {
        result.failed += 1;
        result.problem ??= (error as Error).message;
        // A passing fault: release the claim so the next run tries again.
        if (error instanceof TransientSendError) {
          await db.query(`update appointments set ${kind.column} = null where id = $1`, [r.id]);
        }
        // The template or the account is the problem: stop this run, every reminder waits.
        if (error instanceof PermanentSendError && accountLevel(error.code)) {
          await db.query(`update appointments set ${kind.column} = null where id = $1`, [r.id]);
          return result;
        }
      }
    }
  }
  return result;
}
