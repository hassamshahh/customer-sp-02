import type { SlackBlock, SlackView } from "../core/types.ts";
import type { BusinessHours } from "../core/business-hours.ts";
import type { Mode } from "../core/policy.ts";
import type { Article } from "../db/articles.ts";
import type { CartSettings, CodSettings } from "../db/settings.ts";
import { MODULE_LABELS, type ModuleName } from "../config/client.ts";
import { clip, mrkdwnEscape } from "../slack-inbox/blocks.ts";

// Block Kit for the control panel: App Home, the settings modals, policy cards and broadcasts.
// Pure, so every view is tested without Slack. Block ids double as field names; each input's
// action_id equals its block_id.

export const ADMIN = {
  editMode: "admin_edit_mode",
  editHours: "admin_edit_hours",
  editModules: "admin_edit_modules",
  editCod: "admin_edit_cod",
  editCarts: "admin_edit_carts",
  newBroadcast: "admin_new_broadcast",
} as const;

export const ADMIN_VIEW = {
  mode: "admin_view_mode",
  hours: "admin_view_hours",
  modules: "admin_view_modules",
  cod: "admin_view_cod",
  carts: "admin_view_carts",
  broadcast: "admin_view_broadcast",
  broadcastConfirm: "admin_view_broadcast_confirm",
  article: "admin_view_article",
} as const;

export const POLICY = {
  approve: "policy_approve",
  edit: "policy_edit",
  reject: "policy_reject",
  unapprove: "policy_unapprove",
  restore: "policy_restore",
} as const;

// Slack's limits: a plain_text_input holds at most 3000 characters, a section's text 3000, a
// modal 100 blocks.
export const INPUT_MAX = 3000;
const SECTION_MAX = 3000;

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MODE_TEXT: Record<Mode, string> = {
  shadow: "Shadow: the AI drafts, your team sends",
  autopilot: "Autopilot: the AI answers policy questions it can ground",
};

const plain = (text: string) => ({ type: "plain_text", text, emoji: false });
const md = (text: string) => ({ type: "mrkdwn", text });
const section = (text: string, accessory?: SlackBlock): SlackBlock => ({ type: "section", text: md(clip(text, SECTION_MAX)), ...(accessory ? { accessory } : {}) });
const button = (text: string, actionId: string, value = actionId, style?: "primary" | "danger"): SlackBlock => ({
  type: "button",
  text: plain(text),
  action_id: actionId,
  value,
  ...(style ? { style } : {}),
});
const context = (text: string): SlackBlock => ({ type: "context", elements: [md(text)] });
const textInput = (id: string, label: string, opts: { value?: string | null; multiline?: boolean; optional?: boolean; hint?: string; placeholder?: string; max?: number } = {}): SlackBlock => ({
  type: "input",
  block_id: id,
  optional: opts.optional ?? false,
  label: plain(label),
  ...(opts.hint ? { hint: plain(opts.hint) } : {}),
  element: {
    type: "plain_text_input",
    action_id: id,
    multiline: opts.multiline ?? false,
    max_length: opts.max ?? INPUT_MAX,
    ...(opts.value ? { initial_value: opts.value.slice(0, opts.max ?? INPUT_MAX) } : {}),
    ...(opts.placeholder ? { placeholder: plain(opts.placeholder) } : {}),
  },
});
const modal = (callbackId: string, title: string, blocks: SlackBlock[], submit: string | null = "Save", privateMetadata = ""): SlackView => ({
  type: "modal",
  callback_id: callbackId,
  title: plain(title.slice(0, 24)),
  ...(submit ? { submit: plain(submit) } : {}),
  close: plain("Cancel"),
  private_metadata: privateMetadata,
  blocks,
});

export function hoursText(hours: BusinessHours | null): string {
  if (!hours) return "Always open (no business hours set)";
  const days = [...hours.days].sort().map((d) => DAY_NAMES[d] ?? String(d)).join(", ");
  return `${days || "no days"}, ${hours.open}–${hours.close} (${hours.timezone})`;
}

// ── App Home ──────────────────────────────────────────────────────────────────────────────────

export type StatusLine = { label: string; state: "ok" | "failing" | "not set up" | "unknown"; detail?: string };

export type HomeState = {
  businessName: string;
  isAdmin: boolean;
  mode: Mode;
  hours: BusinessHours | null;
  modules: { name: ModuleName; on: boolean }[]; // the modules this deployment is built with
  menu: { enabled: boolean; options: number } | null;
  cod: CodSettings | null; // null when the cod module is not built in
  carts: CartSettings | null;
  broadcasts: boolean;
  status: StatusLine[];
  notice?: string | null;
};

const STATE_ICON: Record<StatusLine["state"], string> = { ok: "✅", failing: "❌", "not set up": "➖", unknown: "❔" };

export function homeView(s: HomeState): SlackView {
  const edit = (actionId: string) => (s.isAdmin ? button("Change", actionId) : undefined);
  const blocks: SlackBlock[] = [{ type: "header", text: plain(`${s.businessName}: support assistant`.slice(0, 150)) }];
  if (s.notice) blocks.push(section(`:warning: ${mrkdwnEscape(s.notice)}`));
  if (!s.isAdmin) blocks.push(context("You can handle conversations in the inbox. Only admins can change these settings."));
  blocks.push({ type: "divider" });
  blocks.push(section(`*Mode*\n${MODE_TEXT[s.mode]}`, edit(ADMIN.editMode)));
  blocks.push(section(`*Business hours*\n${mrkdwnEscape(hoursText(s.hours))}`, edit(ADMIN.editHours)));
  const modules = s.modules.length
    ? s.modules.map((m) => `${m.on ? "🟢" : "⚪"} ${MODULE_LABELS[m.name]}`).join("\n")
    : "No modules are built into this deployment.";
  blocks.push(section(`*Modules*\n${modules}`, s.modules.length ? edit(ADMIN.editModules) : undefined));
  if (s.menu) blocks.push(section(`*Welcome menu*\n${s.menu.enabled ? `On, ${s.menu.options} option(s)` : "Off"}`));
  if (s.cod) {
    blocks.push(
      section(
        `*Cash on delivery*\nReminder after ${s.cod.reminderHours ? `${s.cod.reminderHours}h` : "none"}, give up after ${s.cod.giveUpHours}h; payment methods: ${mrkdwnEscape(s.cod.gateways.join(", "))}`,
        edit(ADMIN.editCod),
      ),
    );
  }
  if (s.carts) {
    blocks.push(
      section(
        `*Abandoned carts*\nRemind after ${s.carts.delayHours}h with ${s.carts.templateName ? `\`${mrkdwnEscape(s.carts.templateName)}\` (${mrkdwnEscape(s.carts.templateLanguage)})` : "no template yet"}`,
        edit(ADMIN.editCarts),
      ),
    );
  }
  if (s.broadcasts && s.isAdmin) blocks.push({ type: "actions", elements: [button("New broadcast", ADMIN.newBroadcast)] });
  blocks.push({ type: "divider" });
  blocks.push({
    type: "section",
    text: md("*Status*"),
    fields: s.status.slice(0, 10).map((l) => md(`${STATE_ICON[l.state]} *${l.label}*: ${l.state}${l.detail ? `\n${mrkdwnEscape(clip(l.detail, 200))}` : ""}`)),
  });
  blocks.push(context("Commands: `/support status` · `/support activity` · `/support order <number>` · `/support policies` · `/support import <url>` · `/support help`"));
  return { type: "home", blocks };
}

// ── Settings modals ───────────────────────────────────────────────────────────────────────────

export function modeModal(current: Mode): SlackView {
  const options = (["shadow", "autopilot"] as const).map((m) => ({ text: plain(MODE_TEXT[m]), value: m }));
  return modal(ADMIN_VIEW.mode, "Mode", [
    {
      type: "input",
      block_id: "mode",
      label: plain("How the assistant answers"),
      element: { type: "radio_buttons", action_id: "mode", options, initial_option: options.find((o) => o.value === current) },
    },
    context("Shadow is the safe start: every reply is a draft your team approves. Money, complaints and anything uncertain always go to a person in both modes."),
  ]);
}

export function hoursModal(hours: BusinessHours | null, defaultTimezone: string): SlackView {
  const dayOptions = DAY_NAMES.map((d, i) => ({ text: plain(d), value: String(i) }));
  const selected = dayOptions.filter((o) => hours?.days.includes(Number(o.value)));
  return modal(ADMIN_VIEW.hours, "Business hours", [
    context("Outside these hours the assistant tells customers when the team is back. Leave the timezone empty for always open."),
    textInput("tz", "Timezone (IANA)", { value: hours?.timezone ?? defaultTimezone, optional: true, placeholder: "Asia/Karachi", max: 64 }),
    {
      type: "input",
      block_id: "days",
      optional: true,
      label: plain("Open on"),
      element: { type: "checkboxes", action_id: "days", options: dayOptions, ...(selected.length ? { initial_options: selected } : {}) },
    },
    textInput("open", "Opens (HH:MM)", { value: hours?.open ?? "09:00", optional: true, max: 5 }),
    textInput("close", "Closes (HH:MM)", { value: hours?.close ?? "18:00", optional: true, max: 5 }),
  ]);
}

export function modulesModal(built: ModuleName[], enabled: ModuleName[]): SlackView {
  const options = built.map((m) => ({ text: plain(MODULE_LABELS[m]), value: m }));
  const initial = options.filter((o) => enabled.includes(o.value));
  return modal(ADMIN_VIEW.modules, "Modules", [
    {
      type: "input",
      block_id: "modules",
      optional: true,
      label: plain("Switched on"),
      element: { type: "checkboxes", action_id: "modules", options, ...(initial.length ? { initial_options: initial } : {}) },
    },
    context("Switching COD or cart reminders on only acts on orders and checkouts from now on, never on older ones."),
  ]);
}

export function codModal(cod: CodSettings): SlackView {
  return modal(ADMIN_VIEW.cod, "Cash on delivery", [
    textInput("reminderHours", "Reminder after (hours, 0 = none)", { value: String(cod.reminderHours), max: 3 }),
    textInput("giveUpHours", "Give up after (hours)", { value: String(cod.giveUpHours), max: 3 }),
    textInput("gateways", "Payment method names, comma separated", { value: cod.gateways.join(", "), max: 300, hint: "How your store names cash on delivery." }),
  ]);
}

export function cartsModal(carts: CartSettings): SlackView {
  return modal(ADMIN_VIEW.carts, "Abandoned carts", [
    textInput("delayHours", "Remind after (hours, 1–48)", { value: String(carts.delayHours), max: 2 }),
    textInput("templateName", "Your approved marketing template", { value: carts.templateName, optional: true, max: 512, placeholder: "cart_reminder" }),
    textInput("templateLanguage", "Template language", { value: carts.templateLanguage, max: 10 }),
    textInput("variables", "One value per template placeholder, one per line", {
      value: carts.variables.join("\n"),
      multiline: true,
      optional: true,
      max: 1000,
      hint: "{name}, {link} and {total} are filled in per cart.",
    }),
  ]);
}

// ── Broadcasts ────────────────────────────────────────────────────────────────────────────────

export function broadcastModal(counts: { opted_in: number; opted_out: number }): SlackView {
  return modal(
    ADMIN_VIEW.broadcast,
    "New broadcast",
    [
      context(`Goes only to contacts who opted in (${counts.opted_in} now; ${counts.opted_out} opted out and are never messaged).`),
      textInput("template", "Approved WhatsApp template name", { max: 512, placeholder: "spring_sale" }),
      textInput("language", "Template language", { value: "en", max: 10 }),
    ],
    "Next",
  );
}

export type BroadcastDraft = { template: string; language: string; audience: number };

export function broadcastConfirmModal(d: BroadcastDraft): SlackView {
  return modal(
    ADMIN_VIEW.broadcastConfirm,
    "Confirm broadcast",
    [section(`Send the template \`${mrkdwnEscape(d.template)}\` (${mrkdwnEscape(d.language)}) to *${d.audience}* opted-in contact(s)?\n\nThis cannot be undone.`)],
    `Send to ${d.audience}`,
    JSON.stringify({ template: d.template, language: d.language }),
  );
}

// ── Policies ──────────────────────────────────────────────────────────────────────────────────

// Split an article into pieces that each fit one Slack input, at section boundaries (headings or
// blank lines) where possible, so a long article can still be edited in Slack.
export function splitForSlack(text: string, max = INPUT_MAX): string[] {
  const paragraphs = text.split(/\n{2,}/);
  const parts: string[] = [];
  let current = "";
  const flush = () => {
    if (current) parts.push(current);
    current = "";
  };
  for (const p of paragraphs) {
    if (p.length > max) {
      flush();
      for (let i = 0; i < p.length; i += max) parts.push(p.slice(i, i + max));
      continue;
    }
    const joined = current ? `${current}\n\n${p}` : p;
    if (joined.length > max) {
      flush();
      current = p;
    } else current = joined;
  }
  flush();
  return parts.length ? parts : [""];
}

export function joinParts(parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join("\n\n");
}

export const ARTICLE_MAX_PARTS = 40;

export function articleEditModal(article: Pick<Article, "id" | "title" | "body">): SlackView {
  const parts = splitForSlack(article.body).slice(0, ARTICLE_MAX_PARTS);
  return modal(
    ADMIN_VIEW.article,
    "Edit policy",
    [
      textInput("title", "Title", { value: article.title, max: 200 }),
      ...parts.map((p, i) =>
        textInput(`body_${i}`, parts.length > 1 ? `Text (part ${i + 1} of ${parts.length})` : "Text", { value: p, multiline: true, optional: i > 0 }),
      ),
      context("Saving puts the policy back to draft: approve it again before customers are answered from it."),
    ],
    "Save",
    JSON.stringify({ id: article.id, parts: parts.length }),
  );
}

export type ArticleCardInput = Pick<Article, "id" | "title" | "body" | "status" | "source_url"> & { lastAction?: string | null };

export function articleCard(a: ArticleCardInput): { text: string; blocks: SlackBlock[] } {
  const label = a.status === "approved" ? "✅ Approved" : a.status === "archived" ? "🗑️ Rejected" : "📝 Draft";
  const body = splitForSlack(a.body, SECTION_MAX - 10).slice(0, 20);
  const buttons =
    a.status === "draft"
      ? [button("Approve", POLICY.approve, a.id, "primary"), button("Edit", POLICY.edit, a.id), button("Reject", POLICY.reject, a.id, "danger")]
      : a.status === "approved"
        ? [button("Edit", POLICY.edit, a.id), button("Back to draft", POLICY.unapprove, a.id)]
        : [button("Restore as draft", POLICY.restore, a.id)];
  const blocks: SlackBlock[] = [
    { type: "header", text: plain(clip(a.title, 150)) },
    context(`${label}${a.source_url ? ` · from ${mrkdwnEscape(a.source_url)}` : ""}${a.lastAction ? ` · ${mrkdwnEscape(a.lastAction)}` : ""}`),
    ...body.map((p) => ({ type: "section", text: plain(p || " ") })),
    { type: "actions", elements: buttons },
  ];
  return { text: `${label}: ${a.title}`.slice(0, 3000), blocks };
}

// ── View state ────────────────────────────────────────────────────────────────────────────────

type StateValue = { value?: string | null; selected_option?: { value: string } | null; selected_options?: { value: string }[] };
export type ViewState = { values: Record<string, Record<string, StateValue>> };

export function textValue(state: ViewState, id: string): string {
  return (state.values[id]?.[id]?.value ?? "").trim();
}
export function rawTextValue(state: ViewState, id: string): string {
  return state.values[id]?.[id]?.value ?? "";
}
export function optionValue(state: ViewState, id: string): string | null {
  return state.values[id]?.[id]?.selected_option?.value ?? null;
}
export function optionValues(state: ViewState, id: string): string[] {
  return (state.values[id]?.[id]?.selected_options ?? []).map((o) => o.value);
}
