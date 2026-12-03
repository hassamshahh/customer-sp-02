import { formatMoney } from "./cod.ts";

// Abandoned-cart reminders: the rules, without I/O. Tested.

export type CartState = {
  status: string;
  abandonedAt: string;
  phone: string | null;
  recoveryUrl: string | null;
};

// What to do with a waiting cart now. A reminder is marketing, so it needs the contact's consent;
// a cart the customer since turned into an order is recovered and left alone; a cart too old to
// remind sensibly (more than a day past the delay) is skipped rather than nagged about late.
export function cartStep(
  c: CartState,
  s: { delayHours: number; now: Date; optedIn: boolean; orderedSince: boolean },
): { action: "wait" } | { action: "remind" } | { action: "recovered" } | { action: "skip"; reason: string } {
  if (c.status !== "waiting") return { action: "wait" };
  if (s.orderedSince) return { action: "recovered" };
  const hours = (s.now.getTime() - new Date(c.abandonedAt).getTime()) / 3_600_000;
  if (hours < s.delayHours) return { action: "wait" };
  if (!c.phone) return { action: "skip", reason: "No phone number on the checkout" };
  if (!c.recoveryUrl) return { action: "skip", reason: "Shopify gave no link back to the cart" };
  if (!s.optedIn) return { action: "skip", reason: "Has not agreed to receive messages (not on your opted-in list)" };
  if (hours > s.delayHours + 24) return { action: "skip", reason: "Too old to remind" };
  return { action: "remind" };
}

// {name}, {link} and {total} in the owner's values, filled per cart.
export function cartValues(values: string[], cart: { customerName: string | null; recoveryUrl: string | null; totalCents: number | null; currency: string | null }): string[] {
  const first = (cart.customerName ?? "").trim().split(/\s+/)[0] || "there";
  return values.map((v) =>
    v
      .replace(/\{name\}/gi, first)
      .replace(/\{link\}/gi, cart.recoveryUrl ?? "")
      .replace(/\{total\}/gi, formatMoney(cart.totalCents, cart.currency)),
  );
}
