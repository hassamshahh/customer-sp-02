import { KNOWLEDGE_LIMITS } from "../config/limits.ts";
import type { DraftArticle } from "../core/types.ts";

export type ArticleRecord = { title: string; body: string };

export function sectionsToMarkdown(article: DraftArticle): string {
  return article.sections
    .map((s) => ({ heading: s.heading.trim(), body: s.body.trim() }))
    .filter((s) => s.body.length > 0)
    .map((s) => (s.heading ? `## ${s.heading}\n\n${s.body}` : s.body))
    .join("\n\n");
}

// Drops empty output and trims to column limits so one oversized article can't fail the import.
export function toArticleRecords(articles: DraftArticle[]): ArticleRecord[] {
  const { articleTitleMaxChars, articleBodyMaxChars } = KNOWLEDGE_LIMITS;
  return articles
    .map((a) => ({
      title: a.title.trim().slice(0, articleTitleMaxChars),
      body: sectionsToMarkdown(a).slice(0, articleBodyMaxChars),
    }))
    .filter((a) => a.title.length > 0 && a.body.length > 0);
}

export type ArticleEdit = { title: string; body: string } | { error: string };

export function validateArticleEdit(title: string, body: string): ArticleEdit {
  const t = title.trim();
  const b = body.trim();
  if (!t) return { error: "Title can't be empty." };
  if (t.length > KNOWLEDGE_LIMITS.articleTitleMaxChars) {
    return { error: `Title must be at most ${KNOWLEDGE_LIMITS.articleTitleMaxChars} characters.` };
  }
  if (!b) return { error: "Article can't be empty." };
  if (b.length > KNOWLEDGE_LIMITS.articleBodyMaxChars) {
    return { error: `Article must be at most ${KNOWLEDGE_LIMITS.articleBodyMaxChars} characters.` };
  }
  return { title: t, body: b };
}
