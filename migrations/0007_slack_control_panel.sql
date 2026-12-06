-- v1.1 Phase 2b: Slack is the control panel; the settings website and its login are gone.

-- The website's sign-in rate limit has nothing left to protect.
drop table if exists login_failures;

-- Each policy draft is posted to the Slack admin channel once, with Approve / Edit / Reject; the
-- card is updated in place as the article changes.
alter table articles add column slack_channel_id text;
alter table articles add column slack_ts text;
