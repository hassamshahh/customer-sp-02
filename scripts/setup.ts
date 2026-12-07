// `npm run setup` — make one client's deployment ready, safely re-runnable:
//   1. check the environment against client/config.ts (which modules, which channels),
//   2. apply database migrations,
//   3. check the store connection(s),
//   4. subscribe the Meta app to the WhatsApp Business Account and create the WhatsApp templates
//      this deployment sends (Meta then reviews them; approval can take minutes to a day),
//   5. check, read-only, that Trigger.dev holds the values the jobs need, that the Meta IDs and
//      token are the right ones, and that the deployed site answers with the same webhook secrets,
//   6. print the addresses to paste into Meta, Postmark and the uptime monitor.
// `npm run setup -- --check` only checks: no migrations, no calls that change anything.
import { existsSync } from "node:fs";
import { clientConfig } from "../client/config.ts";
import { env, type Env } from "../src/config/env.ts";
import { applyMigrations } from "../src/db/migrate.ts";
import { envChecks, placeholderProblems, templatesNeeded, usesWhatsApp, webhookAddresses, type Check } from "../src/setup/checks.ts";
import { checkCalendars, checkHubSpot, checkLiveSite, checkSlackApp, checkTriggerEnv, checkWhatsAppAccount } from "../src/setup/preflight.ts";
import { normaliseShopDomain } from "../src/integrations/shopify/client.ts";
import { shopifyCredentials } from "../src/integrations/shopify/auth.ts";
import { fetchRecentShopifyOrders } from "../src/integrations/shopify/orders.ts";
import { fetchRecentWooOrders, wooCredentials } from "../src/integrations/woocommerce/client.ts";
import { createTemplate, isDuplicateTemplateError, listTemplateStatuses, subscribeAppToWaba } from "../src/channels/whatsapp/templates.ts";

const checkOnly = process.argv.includes("--check");
let failed = false;
const ok = (m: string) => console.log(`  ✓ ${m}`);
const warn = (m: string) => console.log(`  ! ${m}`);
const fail = (m: string) => {
  failed = true;
  console.log(`  ✗ ${m}`);
};

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const e = env();
  console.log(`Setting up ${clientConfig.businessName} (modules: ${clientConfig.modules.join(", ") || "none"})${checkOnly ? " — check only" : ""}\n`);

  const placeholders = placeholderProblems(clientConfig);
  if (placeholders.length) {
    console.log("client/config.ts still has placeholders:");
    for (const p of placeholders) fail(p);
    console.log("\nReplace them with this client's details, then run setup again.");
    process.exit(1);
  }

  console.log("Environment");
  const checks = envChecks(e, clientConfig);
  for (const c of checks) (c.level === "error" ? fail : warn)(c.message);
  if (!checks.some((c) => c.level === "error")) ok("everything this configuration needs is set");
  if (failed) {
    console.log("\nFix the environment first (.env locally, and the same values in Vercel and Trigger.dev).");
    process.exit(1);
  }

  console.log("\nDatabase");
  if (checkOnly) ok("skipped (check only)");
  else {
    await applyMigrations(e.DATABASE_URL!, { log: (m) => ok(m) });
    ok("migrations up to date");
  }

  console.log("\nStore");
  const since = new Date(Date.now() - 3_600_000);
  const domain = normaliseShopDomain(e.SHOPIFY_SHOP_DOMAIN ?? "");
  if (e.SHOPIFY_SHOP_DOMAIN && !domain) fail("SHOPIFY_SHOP_DOMAIN is not a *.myshopify.com domain.");
  const shopify = shopifyCredentials(e);
  if (shopify) {
    const r = await fetchRecentShopifyOrders(shopify, since, fetch, 1);
    if (r.ok) ok(`Shopify ${domain} answers (read_orders works)`);
    else fail(`Shopify: ${r.error}`);
  }
  try {
    const woo = wooCredentials();
    if (woo) {
      const r = await fetchRecentWooOrders(woo, since, undefined, 1);
      if (r.ok) ok(`WooCommerce ${woo.siteUrl} answers`);
      else fail(`WooCommerce: ${r.error}`);
    }
  } catch (error) {
    fail((error as Error).message);
  }
  if (!domain && !e.WOOCOMMERCE_SITE_URL) ok("no store connected (not needed by this configuration)");

  console.log("\nBackground jobs (Trigger.dev)");
  report(await checkTriggerEnv(e));

  if (usesWhatsApp(e, clientConfig)) {
    console.log("\nWhatsApp");
    const creds = { wabaId: e.WHATSAPP_WABA_ID!, accessToken: e.WHATSAPP_ACCESS_TOKEN! };
    // The IDs and token first: with one of them wrong, every call below fails confusingly.
    const account = await checkWhatsAppAccount(e);
    report(account);
    if (!account.some((c) => c.level === "error")) await whatsappTemplates(creds, e);
  }

  console.log("\nSlack");
  report(await checkSlackApp(e));

  if (clientConfig.modules.includes("crm_sync")) {
    console.log("\nCRM (HubSpot)");
    report(await checkHubSpot(e));
  }

  if (clientConfig.industry === "clinic") {
    console.log("\nClinic calendars (Google)");
    report(await checkCalendars(e, clientConfig));
  }

  console.log("\nDeployment");
  report(await checkLiveSite(e));

  console.log("\nPoint these at the deployment");
  for (const line of webhookAddresses(e.SITE_URL!, e, clientConfig)) console.log(`  ${line}`);

  console.log(failed ? "\nSetup finished with problems (✗ above)." : "\nSetup complete.");
  process.exit(failed ? 1 : 0);
}

function report(checks: Check[]) {
  for (const c of checks) (c.level === "error" ? fail : c.level === "warning" ? warn : ok)(c.message);
}

// Subscribe the app, submit only the templates the account does not have yet (re-submitting an
// approved one is refused by Meta with a misleading "Invalid parameter"), then report each status.
async function whatsappTemplates(creds: { wabaId: string; accessToken: string }, e: Env) {
  const needed = templatesNeeded(clientConfig, e);
  if (!checkOnly) {
    const sub = await subscribeAppToWaba(creds);
    if (sub.ok) ok("app subscribed to the WhatsApp Business Account's webhooks");
    else fail(sub.error);
    const before = await listTemplateStatuses(creds);
    const existing = before.ok ? before.templates : [];
    for (const t of needed) {
      if (existing.some((x) => x.name === t.name && x.language === t.language)) continue;
      const r = await createTemplate(creds, {
        name: t.name,
        language: t.language,
        category: t.category,
        body: t.body,
        examples: [...t.examples],
        buttons: [...t.buttons],
      });
      if (r.ok) ok(`template ${t.name} submitted to Meta (${r.status})`);
      else if (isDuplicateTemplateError(r.error)) ok(`template ${t.name} already exists`);
      else fail(`template ${t.name}: ${r.error}`);
    }
  }
  const listed = await listTemplateStatuses(creds);
  if (!listed.ok) return fail(listed.error);
  for (const t of needed) {
    const found = listed.templates.find((x) => x.name === t.name && x.language === t.language);
    if (!found) fail(`template ${t.name} is not on the account${checkOnly ? " (run npm run setup)" : ""}`);
    else if (found.status === "approved") ok(`template ${t.name} is approved`);
    else warn(`template ${t.name} is ${found.status}${found.rejectedReason ? ` (${found.rejectedReason})` : ""}; it is used once Meta approves it`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
