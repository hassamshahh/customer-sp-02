import type pg from "pg";
import type { SlackApi } from "../core/types.ts";
import { clientConfig } from "../../client/config.ts";
import type { ClientConfig, ModuleName } from "../config/client.ts";
import { env } from "../config/env.ts";
import { shopifyEnvConfigured } from "../integrations/shopify/auth.ts";
import { isSystemTemplate } from "../config/notifications.ts";
import { getBusinessHours, getCartSettings, getCodSettings, getEnabledModules, getMenuSettings, getMode } from "../db/settings.ts";
import { consentCounts } from "../db/contacts.ts";
import { jobRuns } from "../db/job-runs.ts";
import { runHealthChecks } from "../alerts/health.ts";
import { crmStatus } from "../crm/sync.ts";
import { recordStaffAction } from "../slack-inbox/store.ts";
import type { BlockActions, ViewSubmission } from "../slack-inbox/actions.ts";
import {
  ADMIN,
  ADMIN_VIEW,
  POLICY,
  broadcastConfirmModal,
  broadcastModal,
  cartsModal,
  codModal,
  homeView,
  hoursModal,
  modeModal,
  modulesModal,
  optionValue,
  optionValues,
  textValue,
  type HomeState,
  type StatusLine,
  type ViewState,
} from "./views.ts";
import { saveCarts, saveCod, saveHours, saveMode, saveModules, type FieldErrors } from "./settings.ts";
import { openArticleEditor, saveArticleEdit } from "./policies.ts";

// The Slack control panel (there is no website): App Home shows the state, buttons open modals, and
// modal submissions write the same `settings` table the jobs read. Only slackAdmins may change
// anything; everyone else gets "only admins can do this", and the attempt is audited. Every change
// is audited with the Slack user in staff_actions (invariant 6).

export type AdminConfig = Pick<ClientConfig, "businessName" | "modules" | "timezone" | "slackAdmins" | "slackAdminChannelId">;
export type PanelDeps = { db: pg.Pool; slack: SlackApi; config?: AdminConfig; status?: (db: pg.Pool) => Promise<StatusLine[]> };

export const ONLY_ADMINS = "Only admins can do this. Ask one of your workspace's support admins.";

const cfg = (deps: PanelDeps): AdminConfig => deps.config ?? clientConfig;

export function isAdmin(userId: string, config: Pick<AdminConfig, "slackAdmins"> = clientConfig): boolean {
  return config.slackAdmins.includes(userId);
}

export async function auditAdmin(deps: PanelDeps, userId: string, action: string, detail: Record<string, unknown> = {}): Promise<void> {
  await recordStaffAction(deps.db, { conversationId: null, userId, userName: await deps.slack.userName(userId), action, detail });
}

// Refuse a non-admin where they clicked: in App Home by re-publishing it with a notice, in a channel
// with an ephemeral message. Audited either way.
export async function denyNonAdmin(deps: PanelDeps, input: { userId: string; attempted: string; channel?: string | null; home?: boolean }): Promise<void> {
  await auditAdmin(deps, input.userId, "denied", { attempted: input.attempted });
  if (input.home) await publishHome(deps, input.userId, ONLY_ADMINS);
  else if (input.channel) await deps.slack.postEphemeral({ channel: input.channel, user: input.userId, text: ONLY_ADMINS });
}

// ── App Home ──────────────────────────────────────────────────────────────────────────────────

const has = (config: AdminConfig, m: ModuleName) => config.modules.includes(m);

export async function homeStatus(db: pg.Pool): Promise<StatusLine[]> {
  const e = env();
  const health = await runHealthChecks(db);
  const runs = await jobRuns(db).catch(() => []);
  const lastError = (name: string) => runs.find((r) => r.name === name)?.last_error ?? undefined;
  const whatsapp = Boolean(e.WHATSAPP_PHONE_NUMBER_ID && e.WHATSAPP_ACCESS_TOKEN);
  const emailOn = clientConfig.modules.includes("email");
  const email = Boolean(e.POSTMARK_INBOUND_WEBHOOK_TOKEN && (e.RESEND_API_KEY || e.POSTMARK_SERVER_TOKEN));
  const store = shopifyEnvConfigured(e) || Boolean(e.WOOCOMMERCE_SITE_URL);
  const storeError = lastError("sync-orders") ?? lastError("sync-carts");
  const tri = (v: boolean | null): StatusLine["state"] => (v === null ? "unknown" : v ? "ok" : "failing");
  return [
    { label: "WhatsApp", state: whatsapp ? "ok" : "not set up" },
    { label: "Email", state: emailOn ? (email ? "ok" : "failing") : "not set up" },
    { label: "Store", state: store ? (storeError ? "failing" : "ok") : "not set up", detail: store ? storeError : undefined },
    { label: "Background jobs", state: tri(health.background) },
    { label: "Replies", state: tri(health.processing) },
    ...(clientConfig.modules.includes("crm_sync") ? [await crmLine(db)] : []),
  ];
}

// The CRM: when it last synced, and the most recent error (cleared by a later success).
export async function crmLine(db: pg.Pool): Promise<StatusLine> {
  const s = await crmStatus(db);
  const when = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")} UTC` : "never");
  const failing = Boolean(s.lastError && (!s.lastSyncAt || (s.lastErrorAt && s.lastErrorAt > s.lastSyncAt)));
  const configured = Boolean(env().HUBSPOT_ACCESS_TOKEN);
  return {
    label: "CRM (HubSpot)",
    state: !configured ? "not set up" : failing ? "failing" : s.lastSyncAt ? "ok" : "unknown",
    detail: `Last sync: ${when(s.lastSyncAt)}${s.lastError ? `. Last error: ${s.lastError}` : ""}`,
  };
}

export async function homeState(deps: PanelDeps, userId: string, notice?: string | null): Promise<HomeState> {
  const { db } = deps;
  const config = cfg(deps);
  const [mode, hours, enabled, menu, cod, carts, status] = await Promise.all([
    getMode(db),
    getBusinessHours(db),
    getEnabledModules(db),
    getMenuSettings(db),
    getCodSettings(db),
    getCartSettings(db),
    (deps.status ?? homeStatus)(db),
  ]);
  return {
    businessName: config.businessName,
    isAdmin: isAdmin(userId, config),
    mode,
    hours,
    modules: config.modules.map((name) => ({ name, on: enabled.includes(name) })),
    menu: has(config, "welcome_menu") ? (menu ? { enabled: menu.enabled, options: menu.options.length } : { enabled: false, options: 0 }) : null,
    cod: has(config, "cod") ? cod : null,
    carts: has(config, "carts") ? carts : null,
    broadcasts: has(config, "broadcasts"),
    status,
    notice: notice ?? null,
  };
}

export async function publishHome(deps: PanelDeps, userId: string, notice?: string | null): Promise<void> {
  await deps.slack.publishHome(userId, homeView(await homeState(deps, userId, notice)));
}

// ── Buttons that open a modal (inline: Slack's trigger_id expires after 3 seconds) ─────────────

const OPENERS = new Set<string>([...Object.values(ADMIN), POLICY.edit]);

export function opensAdminModal(actionId: string): boolean {
  return OPENERS.has(actionId);
}

export async function openAdminModal(deps: PanelDeps, p: BlockActions): Promise<"opened" | "denied" | "ignored"> {
  const action = p.actions[0]!;
  const userId = p.user.id;
  const home = (p.container as { type?: string } | undefined)?.type === "view";
  if (!isAdmin(userId, cfg(deps))) {
    await denyNonAdmin(deps, { userId, attempted: action.action_id, channel: p.channel?.id ?? p.container?.channel_id, home });
    return "denied";
  }
  if (!p.trigger_id) return "ignored";
  const { db } = deps;
  const config = cfg(deps);
  let view;
  switch (action.action_id) {
    case ADMIN.editMode:
      view = modeModal(await getMode(db));
      break;
    case ADMIN.editHours:
      view = hoursModal(await getBusinessHours(db), config.timezone);
      break;
    case ADMIN.editModules:
      view = modulesModal([...config.modules], await getEnabledModules(db));
      break;
    case ADMIN.editCod:
      view = codModal(await getCodSettings(db));
      break;
    case ADMIN.editCarts:
      view = cartsModal(await getCartSettings(db));
      break;
    case ADMIN.newBroadcast:
      view = broadcastModal(await consentCounts(db));
      break;
    case POLICY.edit:
      return (await openArticleEditor(deps, p.trigger_id, action.value ?? "")) ? "opened" : "ignored";
    default:
      return "ignored";
  }
  await deps.slack.openView(p.trigger_id, view);
  return "opened";
}

// ── Modal submissions (inline, so a mistake is shown next to the field) ─────────────────────────

// response: what Slack gets back (field errors, or the next step), null to close the modal.
// queue: true when the rest (a broadcast send) must run in the background task.
export type SubmitResult = { status: string; response: Record<string, unknown> | null; queue?: boolean };

const errors = (e: FieldErrors): Record<string, unknown> => ({ response_action: "errors", errors: e });

export function isAdminView(callbackId: string): boolean {
  return (Object.values(ADMIN_VIEW) as string[]).includes(callbackId);
}

export async function submitAdminView(deps: PanelDeps, p: ViewSubmission): Promise<SubmitResult> {
  const userId = p.user.id;
  const callback = p.view.callback_id;
  if (!isAdmin(userId, cfg(deps))) {
    await auditAdmin(deps, userId, "denied", { attempted: callback });
    const block = firstBlockId(p);
    return { status: "denied", response: block ? errors({ [block]: ONLY_ADMINS }) : null };
  }
  const state = ((p.view as { state?: ViewState }).state ?? { values: {} }) as ViewState;
  const { db } = deps;
  const config = cfg(deps);
  const saved = async (key: string, detail: Record<string, unknown>): Promise<SubmitResult> => {
    await auditAdmin(deps, userId, "setting", { key, ...detail });
    await publishHome(deps, userId).catch((error) => console.error("[slack-admin] home refresh failed:", (error as Error).message));
    return { status: "saved", response: null };
  };

  switch (callback) {
    case ADMIN_VIEW.mode: {
      const mode = optionValue(state, "mode");
      const problem = await saveMode(db, mode);
      return problem ? { status: "invalid", response: errors(problem) } : saved("mode", { value: mode });
    }
    case ADMIN_VIEW.hours: {
      const input = { tz: textValue(state, "tz"), days: optionValues(state, "days"), open: textValue(state, "open"), close: textValue(state, "close") };
      const problem = await saveHours(db, input);
      return problem ? { status: "invalid", response: errors(problem) } : saved("business_hours", { value: input.tz ? input : null });
    }
    case ADMIN_VIEW.modules: {
      const r = await saveModules(db, optionValues(state, "modules"), config.modules);
      return saved("modules", { before: r.before, after: r.after });
    }
    case ADMIN_VIEW.cod: {
      const input = { reminderHours: textValue(state, "reminderHours"), giveUpHours: textValue(state, "giveUpHours"), gateways: textValue(state, "gateways") };
      const problem = await saveCod(db, input);
      return problem ? { status: "invalid", response: errors(problem) } : saved("cod", { value: input });
    }
    case ADMIN_VIEW.carts: {
      const input = {
        delayHours: textValue(state, "delayHours"),
        templateName: textValue(state, "templateName"),
        templateLanguage: textValue(state, "templateLanguage"),
        variables: textValue(state, "variables"),
      };
      const problem = await saveCarts(db, input);
      return problem ? { status: "invalid", response: errors(problem) } : saved("carts", { value: input });
    }
    case ADMIN_VIEW.broadcast: {
      const template = textValue(state, "template");
      const language = textValue(state, "language") || "en";
      if (!/^[a-z0-9_]{1,512}$/.test(template)) return { status: "invalid", response: errors({ template: "Give the exact name of an approved template (lowercase, digits, _)." }) };
      if (isSystemTemplate(template)) return { status: "invalid", response: errors({ template: "That template is used by the system and cannot be broadcast." }) };
      const audience = (await consentCounts(db)).opted_in;
      // Second step: the count, then an explicit confirm.
      return { status: "confirm", response: { response_action: "update", view: broadcastConfirmModal({ template, language, audience }) } };
    }
    case ADMIN_VIEW.broadcastConfirm:
      // Sending takes a while: the background task sends, audits and reports to the admin channel.
      return { status: "queued", response: null, queue: true };
    case ADMIN_VIEW.article:
      return saveArticleEdit(deps, userId, p.view.private_metadata, state);
    default:
      return { status: "ignored", response: null };
  }
}

function firstBlockId(p: ViewSubmission): string | null {
  const blocks = (p.view as { blocks?: { type?: string; block_id?: string }[] }).blocks ?? [];
  return blocks.find((b) => b.type === "input")?.block_id ?? null;
}
