// Turning whatever a customer typed into something Shopify can be asked about.
//
// Customers write "order 1234", "#1234", "ZT1234", "my order number is 1234-A". Shopify stores the
// human-facing value in `Order.name`, usually "#1234" but any prefix/suffix a shop configured.

const MAX_LENGTH = 40;

// Keeps letters, digits and the separators Shopify allows in an order name.
export function normaliseOrderReference(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  // Strip a leading "order" / "order no" / "#" the customer typed as a label rather than part of
  // the id. The longer forms are inside one optional group, because an alternation starting with
  // "order" would match first and leave "number:" behind. "ord" is never stripped: "ORD-1234" is a
  // real Shopify order name prefix.
  const withoutLabel = trimmed
    .replace(/^\s*order\s*(?:no\.?|number|id)?\b[\s:.#-]*/i, "")
    .replace(/^#+/, "")
    .trim();

  const cleaned = withoutLabel.replace(/[^\p{L}\p{N}\-_/]/gu, "");
  if (!cleaned) return null;
  if (cleaned.length > MAX_LENGTH) return null;
  // At least one digit: a word alone is never an order number and would match far too much.
  if (!/\p{N}/u.test(cleaned)) return null;

  return cleaned;
}

// Escapes a value for Shopify's search syntax, where a quoted phrase is the only safe way to pass
// something that may contain "-" or "/". Without this, a reference could alter the query.
export function quoteForSearch(value: string): string {
  return `"${value.replace(/["\\]/g, "")}"`;
}

// Shopify matches `name` with and without the "#", so both are offered, most specific first.
export function orderSearchQuery(reference: string): string {
  return `name:${quoteForSearch(`#${reference}`)} OR name:${quoteForSearch(reference)}`;
}
