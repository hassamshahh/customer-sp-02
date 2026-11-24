import type { Queryable } from "./client.ts";

// Knowledge articles — the client approves each one before it is ever served (invariant 1).
// Editing an approved article drops it back to draft so a human re-approves before customers see
// the change.

export type ArticleStatus = "draft" | "approved" | "archived";

export type Article = {
  id: string;
  title: string;
  body: string;
  status: ArticleStatus;
  source_url: string | null;
  updated_at: Date;
};

export async function listArticles(db: Queryable): Promise<Article[]> {
  const { rows } = await db.query<Article>(
    "select id, title, body, status, source_url, updated_at from articles where status <> 'archived' order by status, updated_at desc",
  );
  return rows;
}

export async function getArticle(db: Queryable, id: string): Promise<Article | null> {
  const { rows } = await db.query<Article>(
    "select id, title, body, status, source_url, updated_at from articles where id = $1",
    [id],
  );
  return rows[0] ?? null;
}

export async function insertDraft(
  db: Queryable,
  input: { title: string; body: string; sourceUrl?: string | null },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into articles (title, body, status, source_url) values ($1, $2, 'draft', $3) returning id",
    [input.title, input.body, input.sourceUrl ?? null],
  );
  return rows[0]!.id;
}

// Editing always returns an article to draft: the edited text must be re-approved before serving.
export async function updateArticle(db: Queryable, id: string, input: { title: string; body: string }): Promise<void> {
  await db.query(
    "update articles set title = $2, body = $3, status = 'draft', updated_at = now() where id = $1",
    [id, input.title, input.body],
  );
}

export async function setStatus(db: Queryable, id: string, status: ArticleStatus): Promise<void> {
  await db.query("update articles set status = $2, updated_at = now() where id = $1", [id, status]);
}
