// Pure helpers for deciding which pages of a site to import.

const POLICY_KEYWORDS: [string, number][] = [
  ["faq", 10],
  ["frequently-asked", 10],
  ["shipping", 9],
  ["delivery", 9],
  ["return", 9],
  ["refund", 9],
  ["exchange", 8],
  ["polic", 8],
  ["warranty", 7],
  ["terms", 6],
  ["payment", 6],
  ["track", 5],
  ["order", 4],
  ["help", 5],
  ["support", 5],
  ["contact", 5],
  ["about", 3],
  ["size", 3],
  ["care", 2],
];

// Paths that are never support knowledge and would waste the page budget.
const SKIP_PATTERNS = [
  /\/(cart|checkout|account|login|signin|register|search)(\/|$)/i,
  /\/(products?|collections?|shop|category|tag)\//i,
  /\/(blogs?|news)\//i,
  /\.(jpe?g|png|gif|webp|svg|pdf|zip|mp4|css|js|xml|json)$/i,
];

export function normalizeSiteUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (!url.hostname.includes(".")) return null;
  url.hash = "";
  return url;
}

function bareHost(host: string) {
  return host.toLowerCase().replace(/^www\./, "");
}

export function isSameSite(candidate: URL, site: URL): boolean {
  return bareHost(candidate.hostname) === bareHost(site.hostname);
}

// Canonical key so /faq, /faq/ and /faq?utm=x count as one page.
export function pageKey(url: URL): string {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return `${bareHost(url.hostname)}${path.toLowerCase()}`;
}

export function scorePath(url: URL): number {
  const path = decodeURIComponent(url.pathname).toLowerCase();
  if (SKIP_PATTERNS.some((p) => p.test(path))) return -1;
  let score = 0;
  for (const [keyword, weight] of POLICY_KEYWORDS) {
    if (path.includes(keyword)) score += weight;
  }
  // Shopify stores publish their legal policies under /policies/.
  if (path.startsWith("/policies/")) score += 5;
  // Prefer shallow pages: deep paths are rarely policy pages.
  score -= Math.max(0, path.split("/").filter(Boolean).length - 2);
  return score;
}

export function extractLinks(html: string, baseUrl: URL): URL[] {
  const links: URL[] = [];
  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"'#]+)["']/gi)) {
    const href = match[1];
    if (!href || /^(mailto|tel|javascript):/i.test(href)) continue;
    try {
      links.push(new URL(href, baseUrl));
    } catch {
      // Ignore malformed hrefs.
    }
  }
  return links;
}

export function extractSitemapUrls(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].flatMap((m) => (m[1] ? [m[1]] : []));
}

// Picks the start page plus the most policy-like same-site pages, up to maxPages in total.
export function choosePages(start: URL, candidates: URL[], maxPages: number, isAllowed: (url: URL) => boolean): URL[] {
  const chosen = new Map<string, URL>([[pageKey(start), start]]);
  const scored = new Map<string, { url: URL; score: number }>();

  for (const raw of candidates) {
    if (raw.protocol !== "https:" && raw.protocol !== "http:") continue;
    if (!isSameSite(raw, start) || !isAllowed(raw)) continue;
    const url = new URL(raw.href);
    url.hash = "";
    url.search = "";
    const key = pageKey(url);
    if (chosen.has(key) || scored.has(key)) continue;
    const score = scorePath(url);
    if (score > 0) scored.set(key, { url, score });
  }

  const ranked = [...scored.values()].sort((a, b) => b.score - a.score || a.url.href.localeCompare(b.url.href));
  for (const { url } of ranked) {
    if (chosen.size >= maxPages) break;
    chosen.set(pageKey(url), url);
  }
  return [...chosen.values()];
}
