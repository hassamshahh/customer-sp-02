-- v1.1 Phase 3: CRM sync (module crm_sync).

-- The CRM's id for this conversation's customer, so a re-sync updates the same contact.
alter table conversations add column crm_contact_id text;

-- One sync per audited decision (idempotent): the note is written once (note_id), and a permanent
-- failure stays visible to owner alerts and App Home.
create table crm_syncs (
  decision_id  uuid primary key references decisions (id) on delete cascade,
  status       text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  contact_id   text,
  note_id      text,
  attempts     integer not null default 0,
  error        text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  synced_at    timestamptz
);
create index crm_syncs_recent on crm_syncs (updated_at desc);
