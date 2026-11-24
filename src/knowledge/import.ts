// Turn a source (a website, a PDF, or pasted text) into DRAFT articles the client then approves.
// Ported from the old import-knowledge job, minus the workspace/queue machinery: the kit runs it
// from the CLI (and later the settings page). Permanent failures surface as PermanentImportError.
import type { Queryable } from "../db/client.ts";
import { insertDraft } from "../db/articles.ts";
import { KNOWLEDGE_LIMITS } from "../config/limits.ts";
import { PermanentImportError, type DraftArticle, type KnowledgeStructurer } from "../core/types.ts";
import { toArticleRecords } from "./articles.ts";
import { batchPages, pagesToDocumentText, type PageText } from "./batching.ts";
import { fetchPageText, planCrawl } from "./crawl.ts";
import { safeFetch } from "./safe-fetch.ts";

export type ImportResult = {
  articlesCreated: number;
  pagesImported: number | null;
  usage: { inputTokens: number; outputTokens: number };
};

async function saveDrafts(
  db: Queryable,
  drafts: DraftArticle[],
  sourceUrl: string | null,
): Promise<number> {
  const records = toArticleRecords(drafts);
  for (const r of records) await insertDraft(db, { title: r.title, body: r.body, sourceUrl });
  return records.length;
}

export async function importFromText(
  db: Queryable,
  structurer: KnowledgeStructurer,
  input: { origin: string; text: string },
): Promise<ImportResult> {
  const result = await structurer.structure({ kind: "text", origin: input.origin, text: input.text });
  const created = await saveDrafts(db, result.articles, null);
  return { articlesCreated: created, pagesImported: null, usage: result.usage };
}

export async function importFromPdf(
  db: Queryable,
  structurer: KnowledgeStructurer,
  input: { origin: string; pdfBase64: string; byteLength: number },
): Promise<ImportResult> {
  if (input.byteLength > KNOWLEDGE_LIMITS.pdfMaxBytes) throw new PermanentImportError("This PDF is too large.");
  const result = await structurer.structure({ kind: "pdf", origin: input.origin, pdfBase64: input.pdfBase64 });
  const created = await saveDrafts(db, result.articles, null);
  return { articlesCreated: created, pagesImported: null, usage: result.usage };
}

export async function importFromUrl(
  db: Queryable,
  structurer: KnowledgeStructurer,
  url: string,
  onProgress?: (message: string) => void,
): Promise<ImportResult> {
  const plan = await planCrawl(url, safeFetch);
  onProgress?.(`Found ${plan.pages.length} page(s) to read on ${plan.site}.`);

  const pages: PageText[] = [];
  for (const pageUrl of plan.pages) {
    const page = await fetchPageText(pageUrl, safeFetch);
    if (page) pages.push(page);
  }
  if (!pages.length) throw new PermanentImportError("We couldn't read any pages on that website.");

  const drafts: DraftArticle[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const batches = batchPages(pages, KNOWLEDGE_LIMITS.maxCharsPerStructuringCall);
  for (const [i, batch] of batches.entries()) {
    onProgress?.(`Structuring batch ${i + 1} of ${batches.length}…`);
    const result = await structurer.structure({ kind: "text", origin: plan.site, text: pagesToDocumentText(batch) });
    drafts.push(...result.articles);
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
  }
  const created = await saveDrafts(db, drafts, plan.site);
  return { articlesCreated: created, pagesImported: pages.length, usage };
}
