import type pg from "pg";
import type { SlackApi } from "../core/types.ts";
import { clientConfig } from "../../client/config.ts";
import { getArticle, setStatus, updateArticle, type ArticleStatus } from "../db/articles.ts";
import type { BlockActions } from "../slack-inbox/actions.ts";
import { ARTICLE_MAX_PARTS, POLICY, articleCard, articleEditModal, joinParts, rawTextValue, textValue, type ViewState } from "./views.ts";
import { auditAdmin, denyNonAdmin, isAdmin, type PanelDeps, type SubmitResult } from "./panel.ts";

// Policies (knowledge articles) are reviewed in the Slack admin channel: every draft is posted once
// with Approve / Edit / Reject, and its card is updated in place. Approving writes the same
// 'approved' status grounding checks (invariant 1 is unchanged): an article is never served until a
// person approves it, and editing puts it back to draft.

type CardRow = { id: string; title: string; body: string; status: ArticleStatus; source_url: string | null; slack_channel_id: string | null; slack_ts: string | null };

async function cardRow(db: pg.Pool, id: string): Promise<CardRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows } = await db.query<CardRow>(
    "select id, title, body, status, source_url, slack_channel_id, slack_ts from articles where id = $1",
    [id],
  );
  return rows[0] ?? null;
}

// Post every draft that has no card yet. Safe to repeat: a draft is claimed (slack_ts) before posting
// is confirmed, and released if the post fails.
export async function postDraftsForReview(db: pg.Pool, slack: SlackApi, channel: string | null | undefined = clientConfig.slackAdminChannelId): Promise<number> {
  if (!channel) throw new Error("slackAdminChannelId is not set in client/config.ts");
  const { rows } = await db.query<CardRow>(
    "update articles set slack_channel_id = $1, slack_ts = 'posting' where id in (" +
      " select id from articles where status = 'draft' and slack_ts is null order by created_at limit 200 for update skip locked)" +
      " returning id, title, body, status, source_url, slack_channel_id, slack_ts",
    [channel],
  );
  let posted = 0;
  for (const a of rows) {
    try {
      const card = articleCard(a);
      const r = await slack.postMessage({ channel, text: card.text, blocks: card.blocks });
      await db.query("update articles set slack_channel_id = $2, slack_ts = $3 where id = $1", [a.id, r.channel, r.ts]);
      posted += 1;
    } catch (error) {
      await db.query("update articles set slack_channel_id = null, slack_ts = null where id = $1", [a.id]);
      throw error;
    }
  }
  return posted;
}

// Bring an article's card up to date (or post one if it never had a card).
export async function refreshArticleCard(db: pg.Pool, slack: SlackApi, id: string, lastAction: string | null): Promise<void> {
  const a = await cardRow(db, id);
  if (!a) return;
  const card = articleCard({ ...a, lastAction });
  if (a.slack_channel_id && a.slack_ts && a.slack_ts !== "posting") {
    await slack.updateMessage({ channel: a.slack_channel_id, ts: a.slack_ts, text: card.text, blocks: card.blocks });
  } else if (clientConfig.slackAdminChannelId) {
    const r = await slack.postMessage({ channel: clientConfig.slackAdminChannelId, text: card.text, blocks: card.blocks });
    await db.query("update articles set slack_channel_id = $2, slack_ts = $3 where id = $1", [id, r.channel, r.ts]);
  }
}

const STATUS_FOR: Record<string, { status: ArticleStatus; verb: string }> = {
  [POLICY.approve]: { status: "approved", verb: "Approved" },
  [POLICY.reject]: { status: "archived", verb: "Rejected" },
  [POLICY.unapprove]: { status: "draft", verb: "Moved back to draft" },
  [POLICY.restore]: { status: "draft", verb: "Restored as draft" },
};

export function isPolicyStatusAction(actionId: string): boolean {
  return actionId in STATUS_FOR;
}

// Approve / Reject / Back to draft / Restore (from the background task).
export async function handlePolicyAction(deps: PanelDeps, p: BlockActions): Promise<string> {
  const action = p.actions[0]!;
  const change = STATUS_FOR[action.action_id];
  if (!change) return "ignored";
  const userId = p.user.id;
  if (!isAdmin(userId, deps.config ?? clientConfig)) {
    await denyNonAdmin(deps, { userId, attempted: action.action_id, channel: p.channel?.id ?? p.container?.channel_id });
    return "denied";
  }
  const article = await getArticle(deps.db, action.value ?? "").catch(() => null);
  if (!article) return "not_found";
  await setStatus(deps.db, article.id, change.status);
  await auditAdmin(deps, userId, `policy_${change.status === "approved" ? "approve" : change.status === "archived" ? "reject" : "draft"}`, {
    articleId: article.id,
    title: article.title,
    from: article.status,
    to: change.status,
  });
  const name = await deps.slack.userName(userId);
  await refreshArticleCard(deps.db, deps.slack, article.id, `${change.verb} by ${name}`);
  return change.status;
}

export async function openArticleEditor(deps: PanelDeps, triggerId: string, id: string): Promise<boolean> {
  const a = await cardRow(deps.db, id);
  if (!a) return false;
  await deps.slack.openView(triggerId, articleEditModal(a));
  return true;
}

export async function saveArticleEdit(deps: PanelDeps, userId: string, metadata: string, state: ViewState): Promise<SubmitResult> {
  let meta: { id?: string; parts?: number };
  try {
    meta = JSON.parse(metadata) as typeof meta;
  } catch {
    return { status: "ignored", response: null };
  }
  const id = meta.id ?? "";
  const parts = Math.min(Math.max(meta.parts ?? 1, 1), ARTICLE_MAX_PARTS);
  const title = textValue(state, "title");
  const body = joinParts(Array.from({ length: parts }, (_, i) => rawTextValue(state, `body_${i}`)));
  if (!title) return { status: "invalid", response: { response_action: "errors", errors: { title: "Give the policy a title." } } };
  if (!body) return { status: "invalid", response: { response_action: "errors", errors: { body_0: "The policy needs some text." } } };
  const before = await getArticle(deps.db, id).catch(() => null);
  if (!before) return { status: "not_found", response: null };
  await updateArticle(deps.db, id, { title, body });
  await auditAdmin(deps, userId, "policy_edit", { articleId: id, title, from: before.status, to: "draft" });
  const name = await deps.slack.userName(userId);
  await refreshArticleCard(deps.db, deps.slack, id, `Edited by ${name}: approve again to use it`).catch((error) =>
    console.error("[slack-admin] policy card refresh failed:", (error as Error).message),
  );
  return { status: "edited", response: null };
}
