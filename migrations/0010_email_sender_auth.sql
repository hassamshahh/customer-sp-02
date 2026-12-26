-- v1.2.1: inbound email whose sender could not be authenticated (no aligned SPF or DKIM, see
-- senderAuthenticated in src/channels/email/headers.ts). Such a sender is treated as unverified
-- (invariant 4): general answers only, no order details, no appointment changes. False for WhatsApp
-- (Meta vouches for the number) and for every message stored before this release.
alter table messages add column sender_unverified boolean not null default false;
