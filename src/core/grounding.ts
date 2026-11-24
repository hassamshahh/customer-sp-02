// Invariant 1: every answer is grounded in approved articles, checked here in code.
import type { ApprovedArticle, Citation, OrderFacts, ValidatedCitation } from "./types";

function escapeXml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Deterministic order so the cached prompt prefix is byte-identical across messages.
export function buildKnowledgeBlock(articles: ApprovedArticle[]): string {
  const sorted = [...articles].sort((a, b) => a.id.localeCompare(b.id));
  const body = sorted
    .map((a) => `<article id="${escapeXml(a.id)}" title="${escapeXml(a.title)}">\n${escapeXml(a.body)}\n</article>`)
    .join("\n\n");
  return `<knowledge_base>\n${body}\n</knowledge_base>`;
}

// Live order facts, for a sender whose identity has been verified. Kept in its own block, clearly
// separate from the transcript, because this is trusted data we fetched ourselves while the
// transcript is not (invariants 3 and 9).
export function buildOrderBlock(order: OrderFacts): string {
  const lines = [
    `<reference>${escapeXml(order.reference)}</reference>`,
    `<placed_at>${escapeXml(order.placedAt)}</placed_at>`,
    `<payment_status>${escapeXml(order.financialStatus)}</payment_status>`,
    `<fulfillment_status>${escapeXml(order.fulfillmentStatus)}</fulfillment_status>`,
  ];
  if (order.cancelledAt) lines.push(`<cancelled_at>${escapeXml(order.cancelledAt)}</cancelled_at>`);
  if (order.destination) lines.push(`<destination>${escapeXml(order.destination)}</destination>`);

  if (order.items.length > 0) {
    const items = order.items
      .map((i) => `  <item quantity="${i.quantity}">${escapeXml(i.title)}</item>`)
      .join("\n");
    lines.push(`<items>
${items}
</items>`);
  }

  if (order.shipments.length > 0) {
    const shipments = order.shipments
      .map((s) => {
        const parts = [
          s.carrier ? `carrier="${escapeXml(s.carrier)}"` : null,
          s.status ? `status="${escapeXml(s.status)}"` : null,
        ]
          .filter(Boolean)
          .join(" ");
        const inner = [
          s.trackingNumber ? `<tracking_number>${escapeXml(s.trackingNumber)}</tracking_number>` : null,
          s.trackingUrl ? `<tracking_url>${escapeXml(s.trackingUrl)}</tracking_url>` : null,
        ]
          .filter(Boolean)
          .join(" ");
        return `  <shipment${parts ? ` ${parts}` : ""}>${inner}</shipment>`;
      })
      .join("\n");
    lines.push(`<shipments>
${shipments}
</shipments>`);
  }

  return `<live_order_data>
${lines.join("\n")}
</live_order_data>`;
}

// Makes quote matching robust to whitespace, case, markdown markers, Unicode forms, Arabic
// diacritics/tatweel and the different digit systems used in Urdu and Arabic text.
export function normalizeForQuote(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .normalize("NFKC")
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[*_`#>]/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const MIN_QUOTE_CHARS = 8;

export type CitationCheck =
  | { ok: true; citations: ValidatedCitation[] }
  | { ok: false; reason: "no_citations" | "unknown_article" | "quote_not_found"; detail: string };

export function validateCitations(citations: Citation[], articles: ApprovedArticle[]): CitationCheck {
  if (!citations.length) return { ok: false, reason: "no_citations", detail: "The answer cited no approved article." };

  const byId = new Map(articles.map((a) => [a.id, a]));
  const validated: ValidatedCitation[] = [];

  for (const citation of citations) {
    const article = byId.get(citation.articleId);
    if (!article) {
      return { ok: false, reason: "unknown_article", detail: `Cited article ${citation.articleId} is not approved.` };
    }
    const quote = normalizeForQuote(citation.quote);
    const haystack = normalizeForQuote(`${article.title}\n${article.body}`);
    if (quote.length < MIN_QUOTE_CHARS || !haystack.includes(quote)) {
      return {
        ok: false,
        reason: "quote_not_found",
        detail: `The supporting quote was not found in "${article.title}".`,
      };
    }
    validated.push({ articleId: article.id, version: article.version, quote: citation.quote });
  }

  // One article cited twice is still one source.
  const unique = new Map(validated.map((c) => [`${c.articleId}:${c.quote}`, c]));
  return { ok: true, citations: [...unique.values()] };
}
