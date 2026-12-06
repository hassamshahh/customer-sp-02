// ─────────────────────────────────────────────────────────────────────────────────────────────
// ONE CLIENT'S CONFIGURATION. In a client repo, this folder (client/) is the only code you edit
// (see "Engine vs client repo" in CLAUDE.md). The values below are placeholders.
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
    // Placeholders: `npm run setup` refuses to run until they are replaced with the client's staff.
    { name: "Owner", whatsapp: "+920000000000", email: "owner@example.com" },
  ],
  handoff: "alert",
  modules: [],
  // Slack (required): the private admin channel's id, and the member ids of who may change settings.
  slackAdminChannelId: "C0000000000",
  slackAdmins: ["U0000000000"],
});
