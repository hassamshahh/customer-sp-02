// ─────────────────────────────────────────────────────────────────────────────────────────────
// ONE CLIENT'S CONFIGURATION. Copy this repo per client and edit this file (plus the .env).
// Secrets never go here — they live in environment variables. See src/config/client.ts for what
// each field means and docs/new-client.md for the full handover checklist.
// ─────────────────────────────────────────────────────────────────────────────────────────────
import { loadClientConfig } from "../src/config/client.ts";

export const clientConfig = loadClientConfig({
  businessName: "Example Shop",
  languages: ["en", "roman_ur", "ur"],
  timezone: "Asia/Karachi",
  phoneCountryCode: "92",
  staff: [
    { name: "Hassam", whatsapp: "+923130778862", email: "hassamalisyed35@gmail.com" },
  ],
  handoff: "alert",
  modules: [],
});
