// Builds the deployed web app: webhooks and /health, in one Hono app (no HTML pages: clients manage
// everything in Slack). Everything
// slow happens in Trigger.dev tasks; this only verifies, stores and queues. src/server.ts is the
// entry Vercel runs.
import { Hono } from "hono";
import { tasks } from "@trigger.dev/sdk";
import { clientConfig } from "../../client/config.ts";
import { env, required } from "../config/env.ts";
import { getPool } from "../db/client.ts";
import { createApp, type Enqueuer, type WebhookConfig } from "./app.ts";
import type { handleMessageTask, handleSlackEventTask } from "../jobs/tasks.ts";
import type { SlackEnqueuer } from "./slack.ts";
import { liveSlack } from "../slack-inbox/inbox.ts";
import { integrationChecks } from "../alerts/integrations.ts";
import type { AdminConfig } from "../slack-admin/panel.ts";

// Queue one stored message. The idempotency key is the message id, so a webhook retried by the
// vendor (or a double submit) never runs the same message twice.
export const triggerEnqueuer: Enqueuer = async (messageId) => {
  await tasks.trigger<typeof handleMessageTask>("handle-message", { messageId }, { idempotencyKey: `message-${messageId}` });
};

export const triggerSlackEnqueuer: SlackEnqueuer = async (eventId) => {
  await tasks.trigger<typeof handleSlackEventTask>("handle-slack-event", { eventId }, { idempotencyKey: `slack-${eventId}` });
};

// Only the channels this client uses need their secrets. An unused channel gets a value nothing
// can match, so its webhook always refuses rather than accepting an empty secret.
const NEVER = `unset-${crypto.randomUUID()}`;

export function webhookConfigFromEnv(): WebhookConfig {
  const e = env();
  const ours = [e.EMAIL_FROM_ADDRESS, e.EMAIL_INBOUND_DOMAIN ? `${(e.EMAIL_INBOUND_LOCAL_PART ?? "support").trim()}@${e.EMAIL_INBOUND_DOMAIN}` : null]
    .filter((a): a is string => Boolean(a))
    .map((a) => a.toLowerCase());
  return {
    whatsappAppSecret: e.WHATSAPP_APP_SECRET ?? NEVER,
    whatsappVerifyToken: e.WHATSAPP_VERIFY_TOKEN ?? NEVER,
    postmarkWebhookToken: e.POSTMARK_INBOUND_WEBHOOK_TOKEN ?? NEVER,
    ourEmailAddresses: ours,
    handoff: clientConfig.handoff,
  };
}

// adminConfig: only for `npm run demo` (a stand-in client); production reads client/config.ts.
export function createServer(deps: { enqueue?: Enqueuer; enqueueSlack?: SlackEnqueuer; adminConfig?: AdminConfig } = {}): Hono {
  const db = getPool();
  // Fails loudly at startup if the queue key is missing: a webhook that cannot queue must not 2xx.
  required("TRIGGER_SECRET_KEY");
  const app = new Hono();
  app.route(
    "/",
    createApp({
      db,
      enqueue: deps.enqueue ?? triggerEnqueuer,
      config: webhookConfigFromEnv(),
      slack: { signingSecret: env().SLACK_SIGNING_SECRET ?? NEVER, enqueue: deps.enqueueSlack ?? triggerSlackEnqueuer, slack: liveSlack, config: deps.adminConfig },
      integrationChecks: integrationChecks(db),
    }),
  );
  return app;
}

