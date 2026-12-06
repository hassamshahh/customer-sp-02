// The real calendar and clinic settings for this deployment, when it is a clinic.
import { clientConfig } from "../../client/config.ts";
import type { ClientConfig, ClinicConfig } from "../config/client.ts";
import { env } from "../config/env.ts";
import type { AppointmentProvider } from "../core/types.ts";
import { GoogleCalendar, serviceAccountFromEnv } from "../integrations/google-calendar/client.ts";

export type ClinicSettings = { config: ClinicConfig; timezone: string };

export function clinicSettings(config: Pick<ClientConfig, "industry" | "clinic" | "timezone"> = clientConfig): ClinicSettings | null {
  return config.industry === "clinic" && config.clinic ? { config: config.clinic, timezone: config.timezone } : null;
}

// Null when this is not a clinic or the service account is not configured: then every appointment
// request goes to a person (calendar_unavailable), never a guess.
export function liveCalendar(config: Pick<ClientConfig, "industry" | "clinic" | "timezone"> = clientConfig): AppointmentProvider | null {
  const clinic = clinicSettings(config);
  if (!clinic) return null;
  const account = serviceAccountFromEnv(env().GOOGLE_SERVICE_ACCOUNT_EMAIL, env().GOOGLE_SERVICE_ACCOUNT_KEY);
  return account ? new GoogleCalendar(clinic.config, clinic.timezone, account) : null;
}
