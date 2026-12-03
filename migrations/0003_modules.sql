-- Modules (COD confirmation, abandoned carts), the self-healing sweep and owner alerts.

-- What the webhook learns before the pipeline runs, kept on the message so the job reads it from
-- the database rather than from the queue payload:
--   button_payload  the hidden payload of a tapped WhatsApp button (a COD "Confirm"/"Cancel").
--   human_reason    set when we cannot read what was sent (photo, voice note): never an AI answer.
--   subject, rfc_message_id  an inbound email's subject and Message-ID, so a reply threads.
alter table messages add column button_payload text;
alter table messages add column human_reason text check (human_reason in ('unreadable_message'));
alter table messages add column subject text;
alter table messages add column rfc_message_id text;

-- Sending is claimed first ('sending'), so two workers never send the same reply, and a worker
-- that dies mid-send leaves a row the sweep can find. delivery_error says why a send failed.
alter table messages drop constraint messages_delivery_status_check;
alter table messages add constraint messages_delivery_status_check
  check (delivery_status in ('pending', 'sending', 'delivered', 'failed'));
alter table messages add column claimed_at timestamptz;
alter table messages add column delivery_error text;
create index messages_outbound_unsent on messages (created_at)
  where direction = 'outbound' and delivery_status in ('pending', 'sending');

-- Orders read from the client's store (read-only: nothing is ever written back), kept so a
-- cash-on-delivery order can be confirmed on WhatsApp. "Cancel" only marks the order; staff
-- cancel it in their store (invariant 2).
create table store_orders (
  id                   uuid primary key default gen_random_uuid(),
  source               text not null check (source in ('shopify', 'woocommerce')),
  external_id          text not null check (char_length(external_id) between 1 and 200),
  order_number         text not null check (char_length(order_number) between 1 and 100),
  customer_name        text,
  -- Digits only, international format: the WhatsApp number a confirmation goes to.
  phone                text check (phone is null or phone ~ '^[0-9]{6,20}$'),
  email                text,
  total_cents          bigint,
  currency             text,
  payment_method       text,
  is_cod               boolean not null default false,
  items_summary        text not null default '' check (char_length(items_summary) <= 300),
  placed_at            timestamptz not null,
  cod_status           text not null default 'not_cod'
                         check (cod_status in ('not_cod', 'awaiting', 'confirmed', 'cancel_requested', 'no_reply', 'not_sent')),
  -- Why a COD order was not messaged, or what went wrong sending.
  cod_detail           text,
  confirmation_sent_at timestamptz,
  reminder_sent_at     timestamptz,
  responded_at         timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (source, external_id)
);
create index store_orders_cod on store_orders (cod_status, placed_at desc);
create index store_orders_phone on store_orders (phone, placed_at);

-- Abandoned Shopify checkouts. One reminder after a delay, only to opted-in contacts (marketing).
create table abandoned_carts (
  id            uuid primary key default gen_random_uuid(),
  external_id   text not null unique check (char_length(external_id) between 1 and 200),
  phone         text check (phone is null or phone ~ '^[0-9]{6,20}$'),
  customer_name text,
  total_cents   bigint,
  currency      text,
  recovery_url  text check (recovery_url is null or recovery_url ~ '^https://'),
  items_summary text not null default '' check (char_length(items_summary) <= 300),
  abandoned_at  timestamptz not null,
  status        text not null default 'waiting' check (status in ('waiting', 'reminded', 'recovered', 'skipped')),
  detail        text,
  reminded_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index abandoned_carts_status on abandoned_carts (status, abandoned_at desc);

-- Last run of each scheduled job, so /health can tell the job runner has stopped and owner alerts
-- can report a job that keeps failing.
create table job_runs (
  name             text primary key,
  last_started_at  timestamptz,
  last_finished_at timestamptz,
  last_ok_at       timestamptz,
  last_error       text,
  last_result      jsonb
);

-- Owner (operator) alerts, deduplicated: one row per (kind, dedupe_key), so a condition that
-- persists is reported once a day, not every sweep.
create table owner_alerts (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null,
  dedupe_key text not null,
  subject    text not null,
  detail     text not null,
  sent_at    timestamptz,
  error      text,
  created_at timestamptz not null default now(),
  unique (kind, dedupe_key)
);
