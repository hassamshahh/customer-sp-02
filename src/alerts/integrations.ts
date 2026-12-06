import type pg from "pg";
import type { IntegrationChecks } from "./health.ts";
import type { SlackApi } from "../core/types.ts";
import { liveSlack } from "../slack-inbox/inbox.ts";

// The /health checks for connections a deployment depends on. Each returns null when it is not set
// up (setup refuses a deployment without Slack, so null there means "not configured yet").
export function integrationChecks(db: pg.Pool, slack: () => SlackApi | null = liveSlack): IntegrationChecks {
  void db;
  return async () => ({ slack: await slackHealthy(slack()) });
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
