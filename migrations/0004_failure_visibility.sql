-- Making failures visible (nothing here changes what the bot says to a customer).

-- Invariant 6: what the staff alert for a handoff actually achieved, kept with the decision it was
-- about: { at, emails, whatsapps, errors[] }. Null when no alert was due (an auto-reply).
alter table decisions add column staff_alert jsonb;

-- Invariant 7: a reply that will never reach the customer is a handoff, so staff are told once.
-- failure_alerted_at marks that the failure was claimed for an alert; failure_alert keeps what the
-- alert achieved, in the same shape as decisions.staff_alert.
alter table messages add column failure_alerted_at timestamptz;
alter table messages add column failure_alert jsonb;
create index messages_failed_unalerted on messages (created_at)
  where direction = 'outbound' and delivery_status = 'failed' and failure_alerted_at is null;
