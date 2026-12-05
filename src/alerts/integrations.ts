import type pg from "pg";
import type { IntegrationChecks } from "./health.ts";
import { activeInbox } from "../slack-inbox/inbox.ts";

// The /health checks for connections a deployment depends on. Each returns null when the module is
// off, so a deployment without it reports exactly what it did before.
export function integrationChecks(db: pg.Pool): IntegrationChecks {
  return async () => ({ slack: await slackHealthy(db) });
}

async function slackHealthy(db: pg.Pool): Promise<boolean | null> {
  const inbox = await activeInbox(db, undefined);
  if (!inbox) return null;
  try {
    await inbox.slack.authTest();
    return true;
  } catch {
    return false;
  }
}
