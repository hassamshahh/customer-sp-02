import type { Article } from "../db/articles.ts";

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

export function page(businessName: string, inner: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(businessName)} — Support settings</title><style>${STYLE}</style></head>
<body><header><h1>${esc(businessName)} — Support settings</h1><form class="inline" method="post" action="/logout"><button type="submit">Sign out</button></form></header>
<main>${inner}</main></body></html>`;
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
