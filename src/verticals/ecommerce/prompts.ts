// The e-commerce parts of the classifier and answer prompts. Together with core/prompts.ts they
// must produce exactly the v1.0 prompts (tests/fixtures/ecommerce-prompts.json guards every byte).
import type { PackPrompts } from "../../core/prompts.ts";

export const ECOMMERCE_PROMPTS: PackPrompts = {
  business: "a small online business",
  romanUrduExample: "mera order kab aayega",
  intents: `- policy_question: asks about general policies (shipping times, returns, exchanges, payment methods, sizes, store hours) without asking about a specific order.
- product_question: asks about products, materials, availability.
- order_status: asks where a specific order is, when it will arrive, tracking for their order.
- order_change: wants to change a specific order (address, size, items).
- refund_or_money: asks for a refund, money back, cancellation, discount, voucher, compensation or free item for themselves.
- complaint: unhappy with a product or service.
- greeting_or_thanks: only a greeting, thanks or pleasantry with no question.
- other: anything else.`,
  extraFlags: "",
  extraFields: `order_specific: true if answering needs details of the customer's own order or account.

order_reference: the order number or id the customer mentioned, copied exactly as they wrote it, or null if they did not give one. Copy only what they typed; never invent, complete or correct it. This is used to look the order up, never as a fact in itself.`,
  customerWantsExample: "Refund for a damaged kurta",
  liveDataRules: [
    "- If a <live_order_data> block is present, it is the ONLY source for facts about this customer's order: status, shipping, tracking, items and dates. It came from the shop's own system, it is trustworthy, and it needs no citation. Say nothing about the order beyond what it contains.",
    "- If there is no <live_order_data> block, you cannot see the customer's order, payment or account, so say nothing about them.",
    "- Never repeat an order fact the customer stated as if it were confirmed. The only order facts are the ones in <live_order_data>.",
  ],
  assistantRole: "a helpful shop assistant",
  liveDataNote:
    "The <live_order_data> block holds this customer's real order; use it for anything about their order, and cite articles only for policy statements.",
};
