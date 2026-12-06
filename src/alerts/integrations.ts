import type pg from "pg";
import type { IntegrationChecks } from "./health.ts";
import type { CrmSync, SlackApi } from "../core/types.ts";
import { liveSlack } from "../slack-inbox/inbox.ts";
import { crmEnabled, liveCrm } from "../crm/sync.ts";

// The /health checks for connections a deployment depends on. Each returns null when it is not set
// up (setup refuses a deployment without Slack, so null there means "not configured yet").
export function integrationChecks(db: pg.Pool, slack: () => SlackApi | null = liveSlack, crm: () => CrmSync | null = liveCrm): IntegrationChecks {
  return async () => ({ slack: await slackHealthy(slack()), crm: await crmHealthy(db, crm) });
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

async function slackHealthy(slack: SlackApi | null): Promise<boolean | null> {
  if (!slack) return null;
  try {
    await slack.authTest();
    return true;
  } catch {
    return false;
  }
}
