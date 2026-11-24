// Invariant 4: if the sender cannot be matched to the order's customer, the AI may answer general
// policy questions only — never anything about that order.
//
// Pure functions: no SDK, no network. The matching is deliberately strict. A false positive here
// hands one customer another customer's address and order history, which is the worst thing this
// system could do; a false negative only sends the conversation to a human.

export type OrderContact = { email: string | null; phone: string | null };

export function normaliseEmail(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim().toLowerCase();
  if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return null;
  return trimmed;
}

// Phone numbers arrive in every shape: +92 300 1234567, 0300-1234567, 923001234567. Reduce to
// digits and compare the last 9, which is the part that identifies a subscriber regardless of how
// the country code or trunk prefix was written.
const SIGNIFICANT_DIGITS = 9;

export function normalisePhoneDigits(value: string | null | undefined): string | null {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length >= SIGNIFICANT_DIGITS ? digits : null;
}

export function phoneTail(value: string | null | undefined): string | null {
  const digits = normalisePhoneDigits(value);
  return digits ? digits.slice(-SIGNIFICANT_DIGITS) : null;
}

export type IdentityMatch = "email" | "phone" | null;

// `senderHandle` is whatever the channel knows about the sender: an email address on email, a
// phone number on WhatsApp. Anything else (a test chat, a missing handle) cannot be matched.
export function matchIdentity(senderHandle: string | null | undefined, contact: OrderContact): IdentityMatch {
  const handle = (senderHandle ?? "").trim();
  if (!handle) return null;

  const senderEmail = normaliseEmail(handle);
  if (senderEmail) {
    return senderEmail === normaliseEmail(contact.email) ? "email" : null;
  }

  const senderPhone = phoneTail(handle);
  if (senderPhone) {
    return senderPhone === phoneTail(contact.phone) ? "phone" : null;
  }

  return null;
}

export function isVerified(match: IdentityMatch): boolean {
  return match !== null;
}
