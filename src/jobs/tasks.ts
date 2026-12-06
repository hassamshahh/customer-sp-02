// Every Trigger.dev task of this deployment. Thin wrappers: the work lives in plain functions that
// take a database pool (tested without Trigger.dev); this file only says when each runs. Schedules
// are declared in code, so `npx trigger.dev deploy` creates them; nothing to click in a dashboard.
import { schedules, task } from "@trigger.dev/sdk";
import { clientConfig } from "../../client/config.ts";
import { getPool } from "../db/client.ts";
import { recordJobRun } from "../db/job-runs.ts";
import { runOwnerAlerts } from "../alerts/owner.ts";
import { syncCodOrders } from "../orders/cod-sync.ts";
import { syncCarts } from "../orders/cart-sync.ts";
import { handleInboundMessage } from "./handle-message.ts";
import { handleSlackEvent } from "./handle-slack-event.ts";
import { runSweep } from "./sweep.ts";
import { sendWeeklyReport } from "./weekly-report.ts";
import { runCrmSync } from "../crm/sync.ts";
import { runAppointmentReminders } from "./appointment-reminders.ts";

// One customer message: pipeline, send, staff alert. Queued by the webhook after the message is
// stored. Retries are safe: a message already decided is skipped, and the audit row and its
// outbound reply are written in one transaction.
export const handleMessageTask = task({
  id: "handle-message",
  retry: { maxAttempts: 3, minTimeoutInMs: 2_000, maxTimeoutInMs: 30_000 },
  run: async (payload: { messageId: string }) => handleInboundMessage(getPool(), payload.messageId),
});

// One Slack event or interaction (staff reply in a thread, a button, a modal), queued by the Slack
// webhook after it was stored. Retries are safe (see handle-slack-event).
export const handleSlackEventTask = task({
  id: "handle-slack-event",
  retry: { maxAttempts: 3, minTimeoutInMs: 2_000, maxTimeoutInMs: 30_000 },
  run: async (payload: { eventId: string }) => handleSlackEvent(getPool(), payload.eventId),
});

// One audited decision copied to the CRM (module crm_sync). Started after the decision is stored,
// never inside the reply. Transient CRM errors throw (retried); a permanent one is stored for owner
// alerts and App Home and does not retry. Idempotent (see crm/sync.ts).
export const crmSyncTask = task({
  id: "crm-sync",
  retry: { maxAttempts: 5, minTimeoutInMs: 5_000, maxTimeoutInMs: 300_000 },
  run: async (payload: { decisionId: string }) => runCrmSync(getPool(), payload.decisionId),
});

export const sweepTask = schedules.task({
  id: "sweep",
  cron: "*/10 * * * *",
  run: () => recordJobRun(getPool(), "sweep", () => runSweep(getPool())),
});

export const syncOrdersTask = schedules.task({
  id: "sync-orders",
  cron: "*/10 * * * *",
  run: () => recordJobRun(getPool(), "sync-orders", () => syncCodOrders(getPool())),
});

export const syncCartsTask = schedules.task({
  id: "sync-carts",
  cron: "*/15 * * * *",
  run: () => recordJobRun(getPool(), "sync-carts", () => syncCarts(getPool())),
});

export const ownerAlertsTask = schedules.task({
  id: "owner-alerts",
  cron: "*/15 * * * *",
  run: () => recordJobRun(getPool(), "owner-alerts", () => runOwnerAlerts(getPool())),
});

// Appointment reminders (clinic, module appointment_reminders), 24 h and 2 h before.
export const appointmentRemindersTask = schedules.task({
  id: "appointment-reminders",
  cron: "*/10 * * * *",
  run: () => recordJobRun(getPool(), "appointment-reminders", () => runAppointmentReminders(getPool())),
});

// Monday morning in the business's own timezone.
export const weeklyReportTask = schedules.task({
  id: "weekly-report",
  cron: { pattern: "0 9 * * 1", timezone: clientConfig.timezone },
  run: () => recordJobRun(getPool(), "weekly-report", () => sendWeeklyReport(getPool())),
});
