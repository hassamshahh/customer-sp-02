import { z } from "zod";
import type { SlackApi, SlackBlock, SlackView } from "../../core/types.ts";

// Slack's Web API over fetch (no Bolt: it wants its own server, which does not fit Hono on Vercel).
// Every response is validated. Slack answers HTTP 200 with { ok: false, error } for most failures:
// rate limits and Slack-side outages are transient (retry), everything else (bad token, unknown
// channel, missing scope) is permanent and retrying only delays the handoff.

export class TransientSlackError extends Error {
  constructor(message: string, readonly retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "TransientSlackError";
  }
}
export class PermanentSlackError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "PermanentSlackError";
  }
}

const TRANSIENT_CODES = new Set(["ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout", "team_added_to_org"]);
const TIMEOUT_MS = 10_000;

const Base = z.object({ ok: z.boolean(), error: z.string().optional() }).loose();
const PostMessageResponse = Base.extend({ channel: z.string(), ts: z.string() });
const UserInfoResponse = Base.extend({
  user: z
    .object({ name: z.string().optional(), real_name: z.string().optional(), profile: z.object({ display_name: z.string().optional(), real_name: z.string().optional() }).loose().optional() })
    .loose(),
});
const AuthTestResponse = Base.extend({ team: z.string().optional(), user_id: z.string().optional() });
const PermalinkResponse = Base.extend({ permalink: z.string() });
// A permalink goes into WhatsApp and email alerts: only ever a link into the client's own Slack.
const SLACK_LINK = /^https:\/\/[a-z0-9-]+(\.enterprise)?\.slack\.com\//i;

export class SlackWebApi implements SlackApi {
  private readonly names = new Map<string, string>();
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = "https://slack.com/api",
  ) {}

  // Most methods take JSON; a few read methods (chat.getPermalink) accept only a form body.
  private async call<T extends z.ZodTypeAny>(method: string, body: Record<string, unknown>, schema: T, encoding: "json" | "form" = "json"): Promise<z.infer<T>> {
    let res: Response;
    const form = encoding === "form";
    try {
      res = await this.fetchImpl(`${this.baseUrl}/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
        },
        body: form ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString() : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new TransientSlackError(`Slack ${method} could not be reached: ${(error as Error).message}`);
    }
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new TransientSlackError(`Slack ${method} is rate limited`, Number.isFinite(after) ? after : null);
    }
    if (res.status >= 500) throw new TransientSlackError(`Slack ${method} answered HTTP ${res.status}`);
    const json: unknown = await res.json().catch(() => null);
    const base = Base.safeParse(json);
    if (!base.success) throw new TransientSlackError(`Slack ${method} returned an unreadable response (HTTP ${res.status})`);
    if (!base.data.ok) {
      const code = base.data.error ?? "unknown_error";
      if (TRANSIENT_CODES.has(code)) throw new TransientSlackError(`Slack ${method}: ${code}`);
      throw new PermanentSlackError(`Slack ${method}: ${code}`, code);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new PermanentSlackError(`Slack ${method} returned an unexpected shape`, "bad_response");
    return parsed.data;
  }

  async postMessage(m: { channel: string; text: string; blocks?: SlackBlock[]; threadTs?: string }) {
    const r = await this.call(
      "chat.postMessage",
      { channel: m.channel, text: m.text, blocks: m.blocks, thread_ts: m.threadTs, unfurl_links: false, unfurl_media: false },
      PostMessageResponse,
    );
    return { channel: r.channel, ts: r.ts };
  }

  async updateMessage(m: { channel: string; ts: string; text: string; blocks?: SlackBlock[] }) {
    await this.call("chat.update", { channel: m.channel, ts: m.ts, text: m.text, blocks: m.blocks }, Base);
  }

  async postEphemeral(m: { channel: string; user: string; text: string; blocks?: SlackBlock[] }) {
    await this.call("chat.postEphemeral", { channel: m.channel, user: m.user, text: m.text, blocks: m.blocks }, Base);
  }

  async userName(userId: string): Promise<string> {
    const cached = this.names.get(userId);
    if (cached) return cached;
    try {
      const r = await this.call("users.info", { user: userId }, UserInfoResponse);
      const name = r.user.profile?.display_name || r.user.real_name || r.user.profile?.real_name || r.user.name || userId;
      this.names.set(userId, name);
      return name;
    } catch {
      // A name is a nicety; the user id is always recorded too.
      return userId;
    }
  }

  async openView(triggerId: string, view: SlackView) {
    await this.call("views.open", { trigger_id: triggerId, view }, Base);
  }

  async publishHome(userId: string, view: SlackView) {
    await this.call("views.publish", { user_id: userId, view }, Base);
  }

  // A link that opens one message (or one thread reply) in Slack, on desktop or phone.
  async permalink(channel: string, ts: string) {
    const r = await this.call("chat.getPermalink", { channel, message_ts: ts }, PermalinkResponse, "form");
    if (!SLACK_LINK.test(r.permalink)) throw new PermanentSlackError("Slack chat.getPermalink returned a link outside slack.com", "bad_response");
    return r.permalink;
  }

  async authTest() {
    const r = await this.call("auth.test", {}, AuthTestResponse);
    return { team: r.team ?? null, botUserId: r.user_id ?? null };
  }

  // response_url comes from Slack in a signed request; still, only ever post to Slack's own host.
  async respond(responseUrl: string, m: { text: string; blocks?: SlackBlock[] }) {
    if (!RESPONSE_URL.test(responseUrl)) throw new PermanentSlackError("not a Slack response_url", "bad_response_url");
    let res: Response;
    try {
      res = await this.fetchImpl(responseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text: m.text, blocks: m.blocks }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new TransientSlackError(`Slack response_url could not be reached: ${(error as Error).message}`);
    }
    if (res.status === 429 || res.status >= 500) throw new TransientSlackError(`Slack response_url answered HTTP ${res.status}`);
    // An expired response_url (30 minutes, 5 uses) is permanent.
    if (!res.ok) throw new PermanentSlackError(`Slack response_url answered HTTP ${res.status}`, "response_url_refused");
  }
}

export const RESPONSE_URL = /^https:\/\/hooks\.slack\.com\/(commands|actions)\/\S+$/;
