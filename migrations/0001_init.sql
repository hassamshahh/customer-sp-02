-- Initial schema for the per-client kit. One deployment serves exactly one business, so there is
-- no workspace_id and no row-level security: isolation between clients is that each has its own
-- database (kit invariant 5). Forward-only; never edit an applied migration.

create extension if not exists pgcrypto;

-- Knowledge the AI is allowed to answer from. Only 'approved' articles are ever cited (invariant 1).
-- Editing an approved article drops it back to 'draft' so a human re-approves before it is served.
create table articles (
  id         uuid primary key default gen_random_uuid(),
  title      text not null check (char_length(btrim(title)) between 1 and 200),
  body       text not null check (char_length(btrim(body)) between 1 and 20000),
  status     text not null default 'draft' check (status in ('draft', 'approved', 'archived')),
  source_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index articles_approved on articles (id) where status = 'approved';

create table conversations (
  id              uuid primary key default gen_random_uuid(),
  channel         text not null check (channel in ('test_chat', 'email', 'whatsapp')),
  customer_name   text not null check (char_length(btrim(customer_name)) between 1 and 200),
  customer_handle text,
  status          text not null default 'open' check (status in ('open', 'needs_human', 'resolved')),
  -- When a human takes over (coexistence echo or manual), the bot stays quiet until this time.
  paused_until    timestamptz,
  created_at      timestamptz not null default now(),
  last_message_at timestamptz not null default now()
);
create index conversations_handle on conversations (channel, customer_handle);

create table messages (
  id                  uuid primary key default gen_random_uuid(),
  conversation_id     uuid not null references conversations (id) on delete cascade,
  channel             text not null check (channel in ('test_chat', 'email', 'whatsapp')),
  direction           text not null check (direction in ('inbound', 'outbound')),
  author              text not null check (author in ('customer', 'ai', 'human')),
  body                text not null check (char_length(body) between 1 and 20000),
  provider_message_id text,
  delivery_status     text check (delivery_status in ('pending', 'delivered', 'failed')),
  created_at          timestamptz not null default now(),
  constraint messages_author_direction check (
    (direction = 'inbound' and author = 'customer')
    or (direction = 'outbound' and author in ('ai', 'human'))
  )
);
create index messages_conversation on messages (conversation_id, created_at);
-- Vendors retry webhooks; dedupe inbound messages by provider message id (carried-over lesson).
create unique index messages_provider_id on messages (provider_message_id)
  where provider_message_id is not null;

-- Append-only audit of every AI decision (invariant 6).
create table decisions (
  id                   uuid primary key default gen_random_uuid(),
  conversation_id      uuid not null references conversations (id) on delete cascade,
  message_id           uuid not null unique references messages (id) on delete cascade,
  mode                 text not null check (mode in ('shadow', 'autopilot')),
  language             text,
  intent               text,
  risk_flags           text[] not null default '{}',
  confidence           text,
  decision             text not null check (decision in ('auto_reply', 'draft', 'escalate')),
  escalation_reason    text,
  escalation_detail    text,
  reply_text           text,
  citations            jsonb not null default '[]',
  suggestion_text      text,
  suggestion_citations jsonb not null default '[]',
  suggestion_warnings  text[] not null default '{}',
  summary              jsonb,
  model                text,
  input_tokens         integer,
  output_tokens        integer,
  error                text,
  created_at           timestamptz not null default now(),
  constraint decisions_escalation_reason check ((decision = 'escalate') = (escalation_reason is not null))
);
create index decisions_conversation on decisions (conversation_id, created_at);

-- Client-editable settings (mode, business hours, welcome menu, which modules are on). One row
-- per key; the settings page and the CLI both read and write here.
create table settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
