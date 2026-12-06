import type { SlackApi, SlackBlock, SlackView } from "../../core/types.ts";

// A stand-in Slack for tests and `npm run demo`: records every call, hands out increasing ts values.
export type SlackPost = { channel: string; ts: string; threadTs?: string; text: string; blocks?: SlackBlock[] };

export class FakeSlack implements SlackApi {
  posts: SlackPost[] = [];
  updates: { channel: string; ts: string; text: string; blocks?: SlackBlock[] }[] = [];
  ephemerals: { channel: string; user: string; text: string }[] = [];
  views: { triggerId: string; view: SlackView }[] = [];
  homes: { userId: string; view: SlackView }[] = [];
  responses: { url: string; text: string; blocks?: SlackBlock[] }[] = [];
  failNext: Error | null = null;
  private seq = 1_700_000_000;

  constructor(private readonly names: Record<string, string> = {}) {}

  private maybeFail() {
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
  }

  async postMessage(m: { channel: string; text: string; blocks?: SlackBlock[]; threadTs?: string }) {
    this.maybeFail();
    const ts = `${this.seq++}.000100`;
    this.posts.push({ channel: m.channel, ts, threadTs: m.threadTs, text: m.text, blocks: m.blocks });
    return { channel: m.channel, ts };
  }
  async updateMessage(m: { channel: string; ts: string; text: string; blocks?: SlackBlock[] }) {
    this.maybeFail();
    this.updates.push(m);
  }
  async postEphemeral(m: { channel: string; user: string; text: string }) {
    this.ephemerals.push(m);
  }
  async userName(userId: string) {
    return this.names[userId] ?? userId;
  }
  async openView(triggerId: string, view: SlackView) {
    this.maybeFail();
    this.views.push({ triggerId, view });
  }
  async publishHome(userId: string, view: SlackView) {
    this.homes.push({ userId, view });
  }
  async permalink(channel: string, ts: string) {
    this.maybeFail();
    return `https://demo.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
  }
  async authTest() {
    this.maybeFail();
    return { team: "Demo", botUserId: "UBOT" };
  }
  async respond(url: string, m: { text: string; blocks?: SlackBlock[] }) {
    this.maybeFail();
    this.responses.push({ url, ...m });
  }

  // Everything posted in one thread, oldest first.
  thread(channel: string, ts: string): SlackPost[] {
    return this.posts.filter((p) => p.channel === channel && p.threadTs === ts);
  }
}
