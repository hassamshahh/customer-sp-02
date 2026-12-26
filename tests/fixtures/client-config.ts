// The client configuration every test runs with, in the engine and in every client repo.
// vitest.local.config.mts points each import of client/config.ts here, so a client's real business
// name, staff, modules or industry can never change what a test expects. These are the engine's
// placeholder values (client/config.ts as the engine ships it).
import { loadClientConfig } from "../../src/config/client.ts";

// Only this file exports it: tests/client-config-fixture.test.ts uses it to prove the redirect works.
export const TEST_FIXTURE = true;

export const clientConfig = loadClientConfig({
  businessName: "Example Shop",
  languages: ["en", "roman_ur", "ur"],
  timezone: "Asia/Karachi",
  phoneCountryCode: "92",
  staff: [{ name: "Owner", whatsapp: "+920000000000", email: "owner@example.com" }],
  handoff: "alert",
  modules: [],
  slackAdminChannelId: "C0000000000",
  slackAdmins: ["U0000000000"],
});
