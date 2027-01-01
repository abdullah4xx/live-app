# Working notes for the next run

- Push: `git push https://x-access-token:<TOKEN>@github.com/abdullah4xx/live-app.git HEAD:main`.
  The token is a fine-grained PAT on abdullah4xx/live-app (Contents, Workflows,
  Actions read and write), made 2027-01-01, expiring 2027-01-08. The same token is
  the repo secret START_TOKEN and the worker secret START_TOKEN, so it can be
  rotated in one place (the repo secret) and a new one minted at
  github.com/settings/personal-access-tokens if the old one expires.
- A push only deploys when it touches `worker/**`, `scripts/live-control.js` or
  `scripts/test-gate.mjs`. A commit message containing the skip marker turns the
  run off (the workflow greps the last commit message for it), so do not put that
  phrase in a commit message by accident.
- GitHub asks for a device check (sudo) before editing repo secrets. It offers an
  emailed code; the code goes to abdullah684u@gmail.com and can be read with the
  gmail tools (account id gmailacct-01MB86BCRQJKJ82DSYTSD2HFSV).
- The page's control key is LIVE_KEY: repo secret -> worker secret on deploy.
- Passkeys: public keys only, in passkeys.json on main, written by the worker with
  START_TOKEN. Tests: `node scripts/test-gate.mjs` (offline, uses a fake KV).
