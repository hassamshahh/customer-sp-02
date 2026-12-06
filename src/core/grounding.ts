// Invariant 1: every answer is grounded in approved articles, checked here in code.
import type { ApprovedArticle, Citation, ValidatedCitation } from "./types";

export function escapeXml(text: string) {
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
