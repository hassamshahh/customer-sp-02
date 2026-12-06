// The industries this engine has a pack for. `industry` in client/config.ts picks one; it defaults
// to "ecommerce" so a config written before industry packs keeps working unchanged.
export const INDUSTRIES = ["ecommerce"] as const;
export type Industry = (typeof INDUSTRIES)[number];
