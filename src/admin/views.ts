import type { Article } from "../db/articles.ts";
import type { ActivityRow } from "../db/repo.ts";
import type { BusinessHours } from "../core/business-hours.ts";
import type { Consent } from "../db/contacts.ts";
import { MODULES, type ModuleName } from "../config/client.ts";
import type { CartSettings, CodSettings } from "../db/settings.ts";
import type { CartRow, OrderRow } from "../db/orders.ts";
import type { JobRun } from "../db/job-runs.ts";

// Server-rendered HTML for the settings page. Deliberately tiny and dependency-free: one small
// stylesheet, no client JS. Every value that came from a person is escaped.

export function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
:root { --red:#9F0A0A; --ink:#1a1a1a; --muted:#666; --line:#e5e5e5; --bg:#faf9f8; }
* { box-sizing: border-box; }
body { font: 15px/1.5 system-ui, sans-serif; color: var(--ink); background: var(--bg); margin: 0; }
header { background: var(--red); color: #fff; padding: 14px 20px; display:flex; justify-content:space-between; align-items:center; }
header h1 { font-size: 16px; margin: 0; font-weight: 600; }
header a, header button { color:#fff; background:none; border:1px solid rgba(255,255,255,.5); border-radius:6px; padding:4px 10px; font-size:13px; cursor:pointer; text-decoration:none; }
main { max-width: 820px; margin: 0 auto; padding: 20px 16px 60px; }
.card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:16px; margin-bottom:14px; }
.row { display:flex; justify-content:space-between; gap:12px; align-items:flex-start; }
.tag { font-size:11px; font-weight:600; text-transform:uppercase; padding:2px 8px; border-radius:20px; }
.tag.approved { background:#e6f4ea; color:#137333; }
.tag.draft { background:#fef7e0; color:#b06000; }
h2 { font-size:15px; margin:0 0 4px; }
.body { white-space:pre-wrap; color:var(--muted); font-size:14px; margin:8px 0; }
button.primary, input[type=submit] { background:var(--red); color:#fff; border:none; border-radius:6px; padding:7px 14px; font-size:14px; cursor:pointer; }
button.ghost { background:none; border:1px solid var(--line); border-radius:6px; padding:7px 12px; cursor:pointer; font-size:13px; }
form.inline { display:inline; }
label { display:block; font-size:13px; color:var(--muted); margin:10px 0 4px; }
input[type=text], textarea, select { width:100%; padding:8px; border:1px solid var(--line); border-radius:6px; font:inherit; }
textarea { min-height:120px; }
.msg { background:#e6f4ea; color:#137333; padding:8px 12px; border-radius:6px; margin-bottom:14px; font-size:14px; }
.login { max-width:340px; margin:60px auto; }
details summary { cursor:pointer; color:var(--red); font-size:13px; margin-top:8px; }
`;

const NAV = `<nav style="display:flex;gap:14px;margin-bottom:16px;font-size:14px">
<a href="/">Policies</a><a href="/settings">Settings</a><a href="/orders">Orders</a><a href="/broadcasts">Broadcasts</a><a href="/activity">Activity</a></nav>`;

export function page(businessName: string, inner: string, nav = true): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(businessName)} — Support settings</title><style>${STYLE}
nav a { color: var(--red); text-decoration: none; font-weight: 500; }</style></head>
<body><header><h1>${esc(businessName)} — Support settings</h1><form class="inline" method="post" action="/logout"><button type="submit">Sign out</button></form></header>
<main>${nav ? NAV : ""}${inner}</main></body></html>`;
}

export function loginView(error: string | null): string {
  return `<div class="login card"><h2>Sign in</h2>
${error ? `<p class="msg" style="background:#fce8e6;color:#c5221f">${esc(error)}</p>` : ""}
<form method="post" action="/login"><label>Password</label><input type="password" name="password" autofocus>
<p><input type="submit" value="Sign in"></p></form></div>`;
}

const MESSAGES: Record<string, string> = {
  approved: "Article approved — it can now be used in replies.",
  unapproved: "Article moved back to draft.",
  archived: "Article archived.",
  edited: "Saved. The article is a draft again until you approve it.",
  imported: "Imported. Review the new drafts and approve the ones you want.",
  empty: "Nothing to save.",
  import_failed: "That import didn't work. Check the link, or use the import command.",
  import_unavailable: "Importing from here isn't set up; use the kb:import command.",
};

function articleCard(a: Article, csrf: string): string {
  const csrfField = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const toggle =
    a.status === "approved"
      ? `<form class="inline" method="post" action="/policies/${esc(a.id)}/unapprove">${csrfField}<button class="ghost" type="submit">Unapprove</button></form>`
      : `<form class="inline" method="post" action="/policies/${esc(a.id)}/approve">${csrfField}<button class="primary" type="submit">Approve</button></form>`;
  return `<div class="card"><div class="row"><div><h2>${esc(a.title)}</h2>
<span class="tag ${a.status}">${a.status}</span>${a.source_url ? ` <span style="font-size:12px;color:#999">from ${esc(a.source_url)}</span>` : ""}</div>
<div style="display:flex;gap:6px">${toggle}
<form class="inline" method="post" action="/policies/${esc(a.id)}/archive">${csrfField}<button class="ghost" type="submit">Archive</button></form></div></div>
<div class="body">${esc(a.body)}</div>
<details><summary>Edit</summary><form method="post" action="/policies/${esc(a.id)}/edit">${csrfField}
<label>Title</label><input type="text" name="title" value="${esc(a.title)}">
<label>Body</label><textarea name="body">${esc(a.body)}</textarea>
<p><button class="primary" type="submit">Save (returns to draft)</button></p></form></details></div>`;
}

export function articlesView(articles: Article[], csrf: string, msg: string | null): string {
  const csrfField = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const notice = msg && MESSAGES[msg] ? `<div class="msg">${esc(MESSAGES[msg])}</div>` : "";
  const approved = articles.filter((a) => a.status === "approved").length;
  const importForm = `<div class="card"><h2>Add policies</h2>
<form method="post" action="/policies/import">${csrfField}
<label>Import from</label><select name="kind"><option value="text">Pasted text</option><option value="url">Website URL</option></select>
<label>Text or URL</label><textarea name="value" placeholder="Paste your returns/shipping/FAQ policy, or a website URL"></textarea>
<p><button class="primary" type="submit">Import as drafts</button></p>
<p style="font-size:12px;color:#999">New items arrive as drafts. For PDFs, use the kb:import command.</p></form></div>`;
  const list = articles.length
    ? articles.map((a) => articleCard(a, csrf)).join("")
    : `<div class="card"><p style="color:#666">No policies yet. Import some above.</p></div>`;
  return `${notice}<p style="color:#666">${approved} approved · ${articles.length} total. Only approved policies are used to answer customers.</p>${importForm}${list}`;
}

const MODULE_LABELS: Record<ModuleName, string> = {
  orders: "Order lookup (Shopify)",
  email: "Email channel",
  cod: "COD order confirmation",
  broadcasts: "Broadcasts (STOP/JOIN + marketing)",
  carts: "Abandoned-cart reminders",
  welcome_menu: "Welcome menu",
  weekly_report: "Weekly email report",
};

export function settingsView(
  current: { mode: "shadow" | "autopilot"; modules: ModuleName[]; hours: BusinessHours | null },
  csrf: string,
  msg: string | null,
): string {
  const csrfField = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const notice = msg === "saved" ? `<div class="msg">Saved.</div>` : "";
  const modeOpts = (["shadow", "autopilot"] as const)
    .map((m) => `<option value="${m}"${current.mode === m ? " selected" : ""}>${m === "shadow" ? "Shadow (AI suggests, staff send)" : "Autopilot (AI replies)"}</option>`)
    .join("");
  const moduleChecks = MODULES.map(
    (m) =>
      `<label style="display:flex;gap:8px;align-items:center;margin:6px 0"><input type="checkbox" name="modules" value="${m}"${current.modules.includes(m) ? " checked" : ""} style="width:auto"> ${esc(MODULE_LABELS[m])}</label>`,
  ).join("");
  const h = current.hours;
  return `${notice}<div class="card"><h2>How the assistant runs</h2>
<form method="post" action="/settings">${csrfField}
<label>Mode</label><select name="mode">${modeOpts}</select>
<h2 style="margin-top:18px">Features switched on</h2>${moduleChecks}
<h2 style="margin-top:18px">Business hours (optional)</h2>
<p style="font-size:13px;color:#999">Leave blank to be always open. Days: 0=Sun … 6=Sat, comma-separated.</p>
<label>Time zone</label><input type="text" name="tz" value="${esc(h?.timezone ?? "")}" placeholder="Asia/Karachi">
<label>Working days</label><input type="text" name="days" value="${esc(h?.days.join(",") ?? "")}" placeholder="1,2,3,4,5,6">
<label>Open</label><input type="text" name="open" value="${esc(h?.open ?? "")}" placeholder="10:00">
<label>Close</label><input type="text" name="close" value="${esc(h?.close ?? "")}" placeholder="18:00">
<p><button class="primary" type="submit">Save settings</button></p></form></div>`;
}

export function broadcastsView(
  counts: Record<Consent, number>,
  csrf: string,
  msg: string | null,
): string {
  const csrfField = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const notice = msg ? `<div class="msg">${esc(msg)}</div>` : "";
  return `${notice}<div class="card"><h2>Audience</h2>
<p>${counts.opted_in} opted in · ${counts.opted_out} opted out · ${counts.unknown} unknown. Only opted-in contacts receive a broadcast.</p></div>
<div class="card"><h2>Send a broadcast</h2>
<form method="post" action="/broadcasts/send">${csrfField}
<label>Approved template name</label><input type="text" name="template" placeholder="maton_eid_sale">
<label>Template language</label><input type="text" name="language" value="en">
<p style="font-size:13px;color:#999">The template must already be approved on your WhatsApp Business Account. System templates can't be sent here.</p>
<p><button class="primary" type="submit">Send to all opted-in contacts</button></p></form></div>
<div class="card"><h2>Import contacts</h2>
<form method="post" action="/broadcasts/import">${csrfField}
<label>One per line: phone, name — you confirm these people agreed to receive offers</label>
<textarea name="contacts" placeholder="+923001234567, Ayesha"></textarea>
<p><button class="ghost" type="submit">Import as opted-in</button></p></form></div>`;
}

export function activityView(rows: ActivityRow[]): string {
  if (!rows.length) return `<div class="card"><p style="color:#666">No activity yet.</p></div>`;
  const items = rows
    .map((r) => {
      const when = new Date(r.created_at).toISOString().replace("T", " ").slice(0, 16);
      const what =
        r.decision === "escalate"
          ? `handed to a person — ${esc(r.escalation_reason ?? "")}`
          : r.decision === "draft"
            ? "draft for staff"
            : "auto-replied";
      const snippet = r.reply_text ? ` · ${esc(r.reply_text.slice(0, 80))}` : "";
      return `<div class="card" style="padding:10px 14px"><div class="row"><div><strong>${esc(r.channel)}</strong> · ${what}${snippet}</div><span style="font-size:12px;color:#999">${when}</span></div></div>`;
    })
    .join("");
  return `<p style="color:#666">Most recent ${rows.length} decisions. The customer's own message is not shown here.</p>${items}`;
}

const COD_STATUS: Record<string, string> = {
  awaiting: "Waiting for the customer",
  confirmed: "Confirmed by the customer",
  cancel_requested: "Customer asked to cancel — handle in your store",
  no_reply: "No reply",
  not_sent: "Not sent",
  not_cod: "Not cash on delivery",
};

const CART_STATUS: Record<string, string> = {
  waiting: "Waiting",
  reminded: "Reminded",
  recovered: "Became an order",
  skipped: "Skipped",
};

function when(d: Date): string {
  return new Date(d).toISOString().replace("T", " ").slice(0, 16);
}

export function ordersView(
  data: {
    codOn: boolean;
    cartsOn: boolean;
    cod: CodSettings;
    carts: CartSettings;
    orders: OrderRow[];
    cartRows: CartRow[];
    jobs: JobRun[];
  },
  csrf: string,
  msg: string | null,
): string {
  const csrfField = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  const notice = msg ? `<div class="msg">${esc(msg)}</div>` : "";
  const job = (name: string) => data.jobs.find((j) => j.name === name);
  const status = (name: string, on: boolean) => {
    if (!on) return `<p style="color:#999;font-size:13px">Switched off. Turn it on under Settings → Features.</p>`;
    const j = job(name);
    if (!j?.last_finished_at) return `<p style="color:#999;font-size:13px">On. It has not run yet.</p>`;
    const problem = j.last_error ? `<p class="msg" style="background:#fce8e6;color:#c5221f">${esc(j.last_error)}</p>` : "";
    return `<p style="color:#999;font-size:13px">On. Last checked ${when(j.last_finished_at)} UTC.</p>${problem}`;
  };

  const orderItems = data.orders.length
    ? data.orders
        .map(
          (o) =>
            `<div class="card" style="padding:10px 14px"><div class="row"><div><strong>${esc(o.order_number)}</strong> · ${esc(o.customer_name ?? "")} · ${esc(o.items_summary)}<br><span style="font-size:13px">${esc(COD_STATUS[o.cod_status] ?? o.cod_status)}${o.cod_detail ? ` — ${esc(o.cod_detail)}` : ""}</span></div><span style="font-size:12px;color:#999">${when(o.placed_at)}</span></div></div>`,
        )
        .join("")
    : `<p style="color:#666">No cash-on-delivery orders yet.</p>`;

  const cartItems = data.cartRows.length
    ? data.cartRows
        .map(
          (c) =>
            `<div class="card" style="padding:10px 14px"><div class="row"><div>${esc(c.customer_name ?? "Someone")} · ${esc(c.items_summary)}<br><span style="font-size:13px">${esc(CART_STATUS[c.status] ?? c.status)}${c.detail ? ` — ${esc(c.detail)}` : ""}</span></div><span style="font-size:12px;color:#999">${when(c.abandoned_at)}</span></div></div>`,
        )
        .join("")
    : `<p style="color:#666">No abandoned carts yet.</p>`;

  return `${notice}<div class="card"><h2>Cash-on-delivery confirmation</h2>${status("sync-orders", data.codOn)}
<p style="font-size:13px;color:#666">New COD orders get a WhatsApp message with Confirm / Cancel / Talk to us buttons. A cancel request comes to you; nothing is ever cancelled automatically.</p>
<form method="post" action="/orders/cod">${csrfField}
<label>Reminder after (hours; 0 = no reminder)</label><input type="text" name="reminderHours" value="${data.cod.reminderHours}">
<label>Give up after (hours)</label><input type="text" name="giveUpHours" value="${data.cod.giveUpHours}">
<label>How your store names cash on delivery (comma-separated)</label><input type="text" name="gateways" value="${esc(data.cod.gateways.join(", "))}">
<p><button class="primary" type="submit">Save</button></p></form></div>
${orderItems}
<div class="card" style="margin-top:20px"><h2>Abandoned-cart reminders (Shopify)</h2>${status("sync-carts", data.cartsOn)}
<p style="font-size:13px;color:#666">One WhatsApp reminder with the link back to the cart, only to customers on your opted-in list.</p>
<form method="post" action="/orders/carts">${csrfField}
<label>Remind after (hours)</label><input type="text" name="delayHours" value="${data.carts.delayHours}">
<label>Approved marketing template name</label><input type="text" name="templateName" value="${esc(data.carts.templateName ?? "")}" placeholder="cart_reminder">
<label>Template language</label><input type="text" name="templateLanguage" value="${esc(data.carts.templateLanguage)}">
<label>One value per placeholder, one per line. {name}, {link} and {total} are filled per cart.</label>
<textarea name="variables" placeholder="{name}&#10;{link}">${esc(data.carts.variables.join("\n"))}</textarea>
<p><button class="primary" type="submit">Save</button></p></form></div>
${cartItems}`;
}
