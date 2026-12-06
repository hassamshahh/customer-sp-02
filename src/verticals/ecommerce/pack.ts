// The e-commerce industry pack: an online shop with live order lookup (Shopify), COD, carts.
import { MODULES } from "../../config/client.ts";
import type { IndustryPack } from "../types.ts";
import { buildOrderBlock } from "./order-block.ts";
import { ECOMMERCE_KEYWORDS, ECOMMERCE_RULES, needsOrderFacts, orderLookupGate } from "./policy.ts";
import { ECOMMERCE_PROMPTS } from "./prompts.ts";
import { ECOMMERCE_INTENTS } from "./vocabulary.ts";

export const ecommercePack: IndustryPack = {
  industry: "ecommerce",
  intents: ECOMMERCE_INTENTS,
  ...ECOMMERCE_RULES,
  keywordChecks: ECOMMERCE_KEYWORDS,
  prompts: ECOMMERCE_PROMPTS,

  // Invariant 3: order facts are read live, now, or the message goes to a human. Invariant 4: only a
  // sender we can tie to the order gets to hear anything about it.
  async liveLookup(classification, { orders, senderHandle }) {
    if (!orders || !needsOrderFacts(classification) || !classification.orderReference) return { kind: "none" };
    const result = await orders.lookup({ reference: classification.orderReference, senderHandle });
    const gate = orderLookupGate(result);
    if (gate.escalate) {
      return { kind: "escalate", reason: gate.reason, detail: result.outcome === "unavailable" ? result.detail : null };
    }
    return result.outcome === "verified" ? { kind: "order", order: result.order } : { kind: "none" };
  },
  liveDataBlock: buildOrderBlock,

  // Every module built so far is a shop module.
  supportedModules: MODULES,
};
