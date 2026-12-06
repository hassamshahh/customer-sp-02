// E-commerce vocabulary: the intents and escalation reasons only an online shop has. Plain data
// with no imports, so core types and labels can include it without an import cycle.

// The order is the classifier's enum order; keep it stable (it is part of the cached schema).
export const ECOMMERCE_INTENTS = [
  "policy_question",
  "product_question",
  "order_status",
  "order_change",
  "refund_or_money",
  "complaint",
  "greeting_or_thanks",
  "other",
] as const;
export type EcommerceIntent =
  | "policy_question"
  | "product_question"
  | "order_status"
  | "order_change"
  | "refund_or_money"
  | "complaint";

export type EcommerceReason =
  | "order_lookup_unavailable"
  | "order_not_found"
  | "identity_unverified"
  | "order_change_unsupported";

export const ECOMMERCE_REASON_LABEL: Record<EcommerceReason, string> = {
  order_lookup_unavailable: "Needs order details, and the order lookup could not be reached",
  order_not_found: "Customer asked about an order we could not find",
  identity_unverified: "Customer asked about an order we could not confirm is theirs",
  order_change_unsupported: "Customer wants to change or cancel an order (always handled by a person)",
};

export const ECOMMERCE_NEXT_STEP: Record<EcommerceReason, string> = {
  order_lookup_unavailable: "Look up the order in your store admin and reply with its status.",
  order_not_found: "Ask the customer to confirm their order number, or find the order in your store admin.",
  identity_unverified: "Check that this person is the customer on the order before sharing any of its details.",
  order_change_unsupported: "Decide whether the change or cancellation is possible, make it in your store admin, then reply.",
};
