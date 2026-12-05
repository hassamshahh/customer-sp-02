-- Failed sign-ins to the settings page, so password guessing is slowed down. Kept in the database
-- because each Vercel request may run in a fresh instance (nothing in memory survives). Rows older
-- than a day are deleted as new failures arrive.
create table login_failures (
  id  bigserial primary key,
  ip  text not null,
  at  timestamptz not null default now()
);
create index login_failures_at on login_failures (at);
create index login_failures_ip_at on login_failures (ip, at);
