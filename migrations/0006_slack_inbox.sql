-- Slack inbox (module slack_inbox): each handed-off conversation gets one thread in the team's
-- channel, and (with slackInbox.mirrorAll) every conversation gets one in a feed channel.

-- The escalation thread, and who took the conversation over from Slack.
alter table conversations add column slack_channel_id text;
alter table conversations add column slack_thread_ts text;
-- The handoff the thread's parent card shows (re-rendered when someone takes over or resolves).
alter table conversations add column slack_thread_decision_id uuid references decisions (id) on delete set null;
alter table conversations add column slack_feed_channel_id text;
alter table conversations add column slack_feed_ts text;
alter table conversations add column taken_over_by text;
alter table conversations add column taken_over_name text;
create unique index conversations_slack_thread on conversations (slack_channel_id, slack_thread_ts) where slack_thread_ts is not null;
create unique index conversations_slack_feed on conversations (slack_feed_channel_id, slack_feed_ts) where slack_feed_ts is not null;

-- Every Slack event and interaction, stored before it is acknowledged (the same pattern as the
-- WhatsApp webhook). event_id dedupes Slack's redeliveries.
create table slack_events (
  id            uuid primary key default gen_random_uuid(),
  event_id      text not null unique,
  kind          text not null,
  payload       jsonb not null,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz,
  error         text
);

-- Which message was posted to which Slack thread, so a retried job never posts it twice.
create table slack_posts (
  message_id  uuid not null references messages (id) on delete cascade,
  channel_id  text not null,
  ts          text,
  posted_at   timestamptz not null default now(),
  primary key (message_id, channel_id)
);

-- Invariant 6 for people: every action staff take from Slack (take over, send a suggestion, reply,
-- resolve, change a setting, a refused attempt), with the Slack user.
create table staff_actions (
  id               uuid primary key default gen_random_uuid(),
  conversation_id  uuid references conversations (id) on delete cascade,
  slack_user_id    text not null,
  slack_user_name  text,
  action           text not null,
  detail           jsonb not null default '{}',
  at               timestamptz not null default now()
);
create index staff_actions_conversation on staff_actions (conversation_id, at);

-- A staff reply relayed from Slack is a human message; remember which Slack message it came from
-- (dedupes the relay as well as the event).
alter table messages add column slack_source_ts text;
create unique index messages_slack_source on messages (slack_source_ts) where slack_source_ts is not null;
