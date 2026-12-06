import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import type { IntegrationChecks } from "./health.ts";
import type { AppointmentProvider, CrmSync, SlackApi } from "../core/types.ts";
import { liveSlack } from "../slack-inbox/inbox.ts";
import { crmEnabled, liveCrm } from "../crm/sync.ts";
import { liveCalendar } from "../appointments/live.ts";

// The /health checks for connections a deployment depends on. Each returns null when it is not set
// up (setup refuses a deployment without Slack, so null there means "not configured yet").
// calendar: left out when this is not a clinic, so /health is unchanged elsewhere; false when a
// clinic has no working calendar (every appointment request would go to a person).
export function integrationChecks(
  db: pg.Pool,
  slack: () => SlackApi | null = liveSlack,
  crm: () => CrmSync | null = liveCrm,
  calendar: () => AppointmentProvider | null | undefined = () => (clientConfig.industry === "clinic" ? liveCalendar() : undefined),
): IntegrationChecks {
  return async () => {
    const checks: Record<string, boolean | null> = { slack: await slackHealthy(slack()), crm: await crmHealthy(db, crm) };
    const cal = calendar();
    if (cal !== undefined) checks.calendar = await calendarHealthy(cal);
    return checks;
  };
}

// The CRM only when the module is on (null otherwise, so /health is unchanged without it).
async function crmHealthy(db: pg.Pool, crm: () => CrmSync | null): Promise<boolean | null> {
  if (!(await crmEnabled(db).catch(() => false))) return null;
  const api = crm();
  if (!api) return false;
  try {
    await api.ping();
    return true;
  } catch {
    return false;
  }
}

async function calendarHealthy(calendar: AppointmentProvider | null): Promise<boolean> {
  if (!calendar) return false;
  try {
    await calendar.ping();
    return true;
  } catch {
    return false;
  }
}

async function slackHealthy(slack: SlackApi | null): Promise<boolean | null> {
  if (!slack) return null;
  try {
    await slack.authTest();
    return true;
  } catch {
    return false;
  }
}
