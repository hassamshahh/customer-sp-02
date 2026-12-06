-- Clinic pack (v1.1): reply buttons on outbound messages, the appointments booked or changed through
-- the assistant, and the audit of every appointment write (invariant 10). No clinical details are
-- stored here: only who, which doctor, when, and what was done.

-- Reply buttons sent with a fixed message (an offer of appointment times): [{ "id", "title" }].
-- The ids are what a tap returns; an email reply picks one by its number.
alter table messages add column buttons jsonb;

create table appointments (
  id              uuid primary key default gen_random_uuid(),
  -- The calendar's event id.
  provider_id     text not null unique,
  doctor_id       text not null,
  starts_at       timestamptz not null,
  ends_at         timestamptz not null,
  -- The phone number (E.164) or email address the patient wrote from (invariant 4).
  patient_handle  text not null,
  patient_name    text,
  conversation_id uuid references conversations (id) on delete set null,
  status          text not null default 'booked' check (status in ('booked', 'cancelled')),
  -- The patient tapped Confirm on a reminder.
  confirmed_at    timestamptz,
  -- Set before a reminder is sent (claimed), so a retried job never sends it twice.
  reminder_24h_at timestamptz,
  reminder_2h_at  timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index appointments_upcoming on appointments (starts_at) where status = 'booked';

create table appointment_actions (
  id              uuid primary key default gen_random_uuid(),
  -- One write per key, whatever retries: book:<offer message id>, move:<offer message id>,
  -- cancel:<appointment id>, confirm:<appointment id>.
  idempotency_key text not null unique,
  action          text not null check (action in ('book', 'reschedule', 'cancel', 'confirm')),
  actor           text not null check (actor in ('patient', 'staff')),
  conversation_id uuid references conversations (id) on delete set null,
  appointment_id  uuid references appointments (id) on delete set null,
  provider_id     text,
  -- The slot asked for (book, reschedule).
  doctor_id       text,
  starts_at       timestamptz,
  status          text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  error           text,
  -- Whether staff were told (Slack admin channel).
  staff_notified  boolean not null default false,
  created_at      timestamptz not null default now(),
  done_at         timestamptz
);
