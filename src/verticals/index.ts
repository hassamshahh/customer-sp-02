// The industry packs, by name. `industry` in client/config.ts picks one per deployment.
import type { Industry } from "./industries.ts";
import { ecommercePack } from "./ecommerce/pack.ts";
import type { IndustryPack } from "./types.ts";

const PACKS: Record<Industry, IndustryPack> = {
  ecommerce: ecommercePack,
};

export function packFor(industry: Industry): IndustryPack {
  return PACKS[industry];
}

// What a pipeline without an explicit pack uses: the v1.0 behaviour.
export const DEFAULT_PACK: IndustryPack = ecommercePack;

export type { IndustryPack } from "./types.ts";
export { INDUSTRIES, type Industry } from "./industries.ts";
