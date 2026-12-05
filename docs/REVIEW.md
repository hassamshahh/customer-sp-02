# v1.1 review notes

Working notes for Sam's review of `feature/v1.1`. Final version written in Phase 6.

## Progress

- [x] Phase 1: engine template and upgrade path
- [x] Phase 2: Slack inbox module
- [ ] Phase 2b: Slack control panel (website removed)
- [ ] Phase 3: CRM sync
- [ ] Phase 4: industry packs refactor
- [ ] Phase 5: clinic pack
- [ ] Phase 6: review package

## Decisions I made

- Placeholder detection (`placeholderProblems` in `src/setup/checks.ts`): business name "Example Shop"/"Example Clinic",
  a WhatsApp number whose digits after the country code are all zeros, an `@example.com/.org/.net` email. Simple, no false positives on real data.
- Boundary check logic lives in `src/setup/boundary.ts` (tested with temporary git repos); the script is a thin wrapper.
  It also counts untracked files, so an uncommitted new `src/` file fails too. It tries `git fetch upstream tag <v>`
  and falls back to an already-present local tag (offline machines).
- Engine detection: no `upstream` remote, or `ENGINE_REPO=1`. GitHub Actions' checkout has only `origin`, so CI passes in the engine.
- `CHANGELOG.md` v1.0.0 describes the system as of commit `adf4acd` (main before this branch).
- `claude-code-prompt-v1.1.md` (the task) is left untracked, not committed.

### Phase 2 (Slack inbox)

- Slack is called through `fetch` behind `SlackApi` (`src/core/types.ts`); no Bolt SDK. `FakeSlack` is used by the tests, and the demo uses a stand-in.
- **Send suggestion** opens its confirm modal inline in the webhook, because a `trigger_id` expires after 3 seconds. The click is
  stored as processed so it stays on record. The confirm itself goes through the background task, which reads the suggestion text from the
  `decisions` row and not from the modal, so staff cannot alter what was audited.
- A staff reply in a conversation's thread takes the conversation over automatically when nobody has. Without that, the bot could reply alongside
  the person.
- A thread message starting with `//` is an internal note and is not sent to the customer.
- "Paused until Resolve" is stored as `paused_until = 9999-12-31`, so the existing pause checks work unchanged.
- Attachments are mirrored as a label only (for example "[image]"). WhatsApp media URLs need the access token, so they are not posted to Slack.
- Retries: a Slack redelivery of an event we already stored is deduped by `event_id`. An event we never stored is processed normally.
  Each message is posted once per thread, which the `slack_posts` claim table guarantees.
- Failed-delivery alerts now include staff replies (`author = 'human'`). Outside WhatsApp's 24-hour window, the thread gets a plain
  note saying a template is needed.
- `/health` reports `slack` (auth.test) only while the inbox module is on, so deployments without the module are unaffected.
- Every Slack call in the reply path is wrapped. If Slack is down, customer replies and email/WhatsApp staff alerts still go out, and the error
  is recorded in `decisions.staff_alert.errors`.

## Blocked: needs Sam's decision

None so far.

## Notes

- Merging this branch replaces the real staff contact in `client/config.ts` with placeholders. The live test deployment
  (`customer-sp-02.vercel.app`) would then alert "+920000000000". Before merging, either keep the test deployment on `main`
  as is, or move it to its own client repo per the new model.
- Locally, `src/knowledge/undici-global-fetch.test.ts` fails only because this machine runs Node 26 (CI and production run 24).
