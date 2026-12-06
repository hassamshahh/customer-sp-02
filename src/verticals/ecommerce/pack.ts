// The e-commerce industry pack: an online shop with live order lookup (Shopify), COD, carts.
import { z } from "zod";
import type { ModuleName } from "../../config/client.ts";
import { INDUSTRY_MODULES } from "../industries.ts";
import type { IndustryPack } from "../types.ts";
import { buildOrderBlock } from "./order-block.ts";
import { ECOMMERCE_KEYWORDS, ECOMMERCE_RULES, needsOrderFacts, orderLookupGate } from "./policy.ts";
import { ECOMMERCE_PROMPTS } from "./prompts.ts";
import { ECOMMERCE_INTENTS } from "./vocabulary.ts";

export const ecommercePack: IndustryPack = {
  industry: "ecommerce",
  intents: ECOMMERCE_INTENTS,
  ...ECOMMERCE_RULES,
  classifierFlags: [],
  classifierFields: {
    order_specific: z.boolean(),
    // Copied from the customer's message, never invented. Used only as a lookup key.
    order_reference: z.string().nullable(),
  },
  readClassifierFields: (out) => ({
    orderSpecific: out.order_specific === true,
    orderReference: typeof out.order_reference === "string" ? out.order_reference.trim() || null : null,
  }),
  keywordChecks: ECOMMERCE_KEYWORDS,
  prompts: ECOMMERCE_PROMPTS,

  liveDataConnected: ({ orders }) => Boolean(orders),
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
  liveDataBlock: (input) => (input.order ? buildOrderBlock(input.order) : null),

  supportedModules: INDUSTRY_MODULES.ecommerce as readonly ModuleName[],
};
