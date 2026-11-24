export type PageText = { url: string; title: string; text: string };

// Groups crawled pages into as few structuring calls as fit under the per-call character budget.
// Pages are never split, so an article's context stays together.
export function batchPages(pages: PageText[], maxChars: number): PageText[][] {
  const batches: PageText[][] = [];
  let current: PageText[] = [];
  let size = 0;

  for (const page of pages) {
    const pageSize = page.text.length + page.url.length + page.title.length;
    if (current.length && size + pageSize > maxChars) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(page);
    size += pageSize;
  }
  if (current.length) batches.push(current);
  return batches;
}

export function pagesToDocumentText(pages: PageText[]): string {
  return pages
    // Page text is untrusted: stop it from closing its own wrapper and posing as outside content.
    .map(
      (p) =>
        `<page url="${escapeAttr(p.url)}" title="${escapeAttr(p.title)}">\n${p.text.replace(/<\/?page\b/gi, "&lt;page")}\n</page>`,
    )
    .join("\n\n");
}

function escapeAttr(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}
