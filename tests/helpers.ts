import { inject } from "vitest";
import pg from "pg";
import type { Answerer, Classifier, Classification, AnswerDraft } from "../src/core/types.ts";

export function testPool(): pg.Pool {
  return new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 3 });
}

// Empty every data table between tests.
export async function reset(db: pg.Pool): Promise<void> {
  await db.query(
    "truncate decisions, messages, conversations, articles, settings, contacts, store_orders, abandoned_carts," +
      " job_runs, owner_alerts, slack_events, slack_posts, staff_actions, crm_syncs, appointments, appointment_actions restart identity cascade",
  );
}

export async function addApprovedArticle(db: pg.Pool, title: string, body: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into articles (title, body, status) values ($1, $2, 'approved') returning id",
    [title, body],
  );
  return rows[0]!.id;
}

// A classifier/answerer pair that returns fixed values, so the pipeline runs with no network.
export function fakeClassifier(classification: Classification): Classifier {
  return {
    async classify() {
      return { classification, usage: { model: "fake", inputTokens: 1, outputTokens: 1 } };
    },
  };
}

export function fakeAnswerer(draft: AnswerDraft): Answerer {
  return {
    async answer() {
      return { draft, usage: { model: "fake", inputTokens: 1, outputTokens: 1 } };
    },
  };
}

export function classification(over: Partial<Classification> = {}): Classification {
  return {
    language: "en",
    intent: "policy_question",
    flags: [],
    orderSpecific: false,
    orderReference: null,
    summaryForStaff: "A question.",
    customerWants: "An answer.",
    ...over,
  };
}
