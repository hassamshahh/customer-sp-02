// The industry packs. `industry` in client/config.ts picks one per deployment.
import type { ClientConfig } from "../config/client.ts";
import { clinicPack } from "./clinic/pack.ts";
import { ecommercePack } from "./ecommerce/pack.ts";
import type { IndustryPack } from "./types.ts";

export function packFor(config: Pick<ClientConfig, "industry" | "clinic" | "timezone">): IndustryPack {
  if (config.industry === "clinic") {
    // The config schema guarantees the clinic settings for this industry; checked again here.
    if (!config.clinic) throw new Error('industry "clinic" needs the clinic settings in client/config.ts');
    return clinicPack(config.clinic, config.timezone);
  }
  return ecommercePack;
}

// What a pipeline without an explicit pack uses: the v1.0 behaviour.
export const DEFAULT_PACK: IndustryPack = ecommercePack;

export type { IndustryPack } from "./types.ts";
export { INDUSTRIES, type Industry } from "./industries.ts";
