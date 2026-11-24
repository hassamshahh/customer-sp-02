-- Welcome menu: remember when the numbered menu was last shown on a conversation, so a bare number
-- reply within the choice window is read as a menu choice.
alter table conversations add column menu_shown_at timestamptz;

-- Contacts and marketing consent (broadcasts, cart reminders). Only opted-in contacts ever receive
-- a business-started marketing message; STOP/JOIN is handled before anything else.
create table contacts (
  id             uuid primary key default gen_random_uuid(),
  phone          text not null unique,  -- digits only, international format
  name           text,
  consent        text not null default 'unknown' check (consent in ('unknown', 'opted_in', 'opted_out')),
  consent_source text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index contacts_consent on contacts (consent);
