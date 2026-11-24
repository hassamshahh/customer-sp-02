import { KNOWLEDGE_LIMITS } from "../config/limits.ts";
import { PermanentImportError } from "../core/types.ts";
import type { PageText } from "./batching.ts";
import { choosePages, extractLinks, extractSitemapUrls, isSameSite, normalizeSiteUrl } from "./crawl-plan.ts";
import { htmlToText } from "./html-text.ts";
import { isAllowedByRobots, parseRobots, type RobotsRules } from "./robots.ts";
import { BlockedUrlError, USER_AGENT, type Fetcher } from "./safe-fetch.ts";

const MAX_SITEMAPS = 5;

function isHtml(contentType: string) {
  return /text\/html|application\/xhtml\+xml/i.test(contentType) || contentType === "";
}

async function tryFetch(fetcher: Fetcher, url: URL) {
  try {
    const page = await fetcher(url);
    return page.status >= 200 && page.status < 300 ? page : null;
  } catch (error) {
    // A blocked address is a hard stop even for optional URLs (e.g. a sitemap pointing inward).
    if (error instanceof BlockedUrlError) throw error;
    return null;
  }
}

async function loadRobots(fetcher: Fetcher, site: URL): Promise<RobotsRules> {
  const page = await tryFetch(fetcher, new URL("/robots.txt", site));
  return page ? parseRobots(page.body, USER_AGENT) : { allows: [], disallows: [], sitemaps: [] };
}

async function sitemapUrls(fetcher: Fetcher, site: URL, declared: string[]): Promise<URL[]> {
  const queue = (declared.length ? declared : [new URL("/sitemap.xml", site).href]).slice(0, MAX_SITEMAPS);
  const seen = new Set<string>();
  const pages: URL[] = [];

  while (queue.length && seen.size < MAX_SITEMAPS) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    let url: URL;
    try {
      url = new URL(next);
    } catch {
      continue;
    }
    if (!isSameSite(url, site)) continue;
    const page = await tryFetch(fetcher, url);
    if (!page) continue;
    for (const loc of extractSitemapUrls(page.body)) {
      // Sitemap indexes (e.g. Shopify's) list further sitemaps rather than pages.
      if (/\.xml(\?|$)/i.test(loc)) queue.push(loc);
      else {
        try {
          pages.push(new URL(loc));
        } catch {
          // Ignore malformed entries.
        }
      }
    }
  }
  return pages;
}

export type CrawlPlan = { site: string; pages: string[] };

// Decides which pages to import. Fetches only robots.txt, the start page and sitemaps.
export async function planCrawl(input: string, fetcher: Fetcher): Promise<CrawlPlan> {
  const requested = normalizeSiteUrl(input);
  if (!requested) throw new PermanentImportError("That doesn't look like a website address.");

  const startPage = await tryFetch(fetcher, requested);
  if (!startPage) throw new PermanentImportError("We couldn't open that website. Check the address and try again.");
  if (!isHtml(startPage.contentType)) throw new PermanentImportError("That link isn't a web page.");

  // Follow the site to where it actually lives (e.g. http -> https, bare -> www).
  const start = startPage.url;
  const robots = await loadRobots(fetcher, start);
  if (!isAllowedByRobots(robots, start)) {
    throw new PermanentImportError("This website asks automated tools not to read that page.");
  }

  const candidates = [...extractLinks(startPage.body, start), ...(await sitemapUrls(fetcher, start, robots.sitemaps))];
  const pages = choosePages(start, candidates, KNOWLEDGE_LIMITS.crawl.maxPages, (url) =>
    isAllowedByRobots(robots, url),
  );
  return { site: start.origin, pages: pages.map((p) => p.href) };
}

// Fetches one planned page. Returns null for pages that fail or aren't HTML; one bad page
// shouldn't fail the whole import.
export async function fetchPageText(pageUrl: string, fetcher: Fetcher): Promise<PageText | null> {
  const page = await tryFetch(fetcher, new URL(pageUrl));
  if (!page || !isHtml(page.contentType)) return null;
  const { title, text } = htmlToText(page.body, page.url.href, KNOWLEDGE_LIMITS.crawl.maxCharsPerPage);
  return text.trim() ? { url: page.url.href, title, text } : null;
}
