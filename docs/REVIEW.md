# v1.1 review notes

Working notes for Sam's review of `feature/v1.1`. Final version written in Phase 6.

## Progress

- [x] Phase 1: engine template and upgrade path
- [ ] Phase 2: Slack inbox module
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

## Blocked: needs Sam's decision

None so far.

## Notes

- Merging this branch replaces the real staff contact in `client/config.ts` with placeholders. The live test deployment
  (`customer-sp-02.vercel.app`) would then alert "+920000000000". Before merging, either keep the test deployment on `main`
  as is, or move it to its own client repo per the new model.
- Locally, `src/knowledge/undici-global-fetch.test.ts` fails only because this machine runs Node 26 (CI and production run 24).
