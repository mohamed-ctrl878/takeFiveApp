# CI/CD: tests and automatic deployment

Git is the version control, GitHub hosts the code, and GitHub Actions runs the pipeline
([`.github/workflows/ci-cd.yml`](../.github/workflows/ci-cd.yml)). The DigitalOcean server is the **staging** server.

## Pipeline

```mermaid
flowchart LR
  push[push / pull request] --> build[Typecheck + build<br/>bundle budget]
  push --> unit[Unit tests]
  push --> int[Integration tests<br/>API + PostgreSQL]
  push --> sec[Security<br/>audit + secrets]
  push --> img[Production images<br/>+ image scan]
  img --> e2e[E2E + load test<br/>on the images, CI stack]
  build & unit & int & sec & e2e --> dep{master?}
  dep -->|yes| deploy[Deploy to staging<br/>backup, migrate, start<br/>auto rollback if down]
  deploy --> e2es[E2E + light load<br/>on staging]
```

Every push and pull request runs jobs 1 to 6. A push to `master` with everything green also deploys the
**same images that were tested** to staging, then tests staging. Nothing is rebuilt on the server.

| Kind | What | Where |
|---|---|---|
| Unit | business rules, QR protocol, shared app helpers (formatting, Arabic error for every error code) | `packages/*/src/*.test.ts` |
| Integration | the API against a real PostgreSQL: ledger, offline sync, auth, food wallet, reports, staging helpers… | `apps/api/test/*.test.ts`, one file at a time |
| E2E | the built apps in Chromium with a fake camera: driver sign-up → approval → gate scan (points + meal) → live meal on the phone → kitchen hands out the meal → flow analysis; every admin screen on desktop and phone | `tests/e2e/specs/` |
| Non-functional: security | security headers, HTTPS redirect, CORS, 401/404 behaviour, no stack traces; `pnpm audit` (blocks on critical); gitleaks (no secrets in git); Trivy image scan (blocks on fixable critical) | `tests/e2e/specs/01-smoke.spec.ts`, workflow |
| Non-functional: performance | k6 load test: up to 30 users on the CI stack (p95 < 800 ms, < 1 % errors); 5 users read-only on staging (p95 < 1.5 s) | `tests/perf/load.js` |
| Non-functional: size | JavaScript + CSS per app (gzip) under a budget | `scripts/ci/bundle-budget.mjs` |
| Non-functional: accessibility | axe (WCAG 2 A/AA) on every admin screen and the driver/cashier apps; blocks on critical | `tests/e2e/specs/02-journey.spec.ts` |
| Non-functional: layout | no screen wider than a 390 px phone, no `undefined`/`NaN`, no error box | same |

Reports (Playwright HTML, JUnit, k6 summary) are attached to each run as artifacts.

## Staging and test accounts

`tf staging on` sets `DEPLOY_ENV=staging` and `TEST_PHONE_PREFIX=+2010999`:

- Phone numbers starting with the prefix (`010999xxxxx`) are **test accounts**: their sign-in code is shown on screen
  and never sent by SMS. Every other number works normally.
- `e2e-seed` (CLI) creates a test admin (`e2e-<run>@e2e.test`, random password, authenticator secret) and prints it as
  JSON for the tests. It refuses on production (`DEPLOY_ENV` unset) and never creates the owner on a server that has none.
- The tests create their cashiers, devices and driver with test numbers and `E2E` names, plus one test vehicle
  (`E2E_VAN`) with a one-item meal (`E2E_MEAL`). At the end the vehicle and meal are switched off and
  `e2e-seed --cleanup` closes every test account and revokes the test devices. The ledger is append-only, so their
  history stays, marked as test data.
- The API refuses to start with `TEST_PHONE_PREFIX` when `DEPLOY_ENV` is production.

## How GitHub reaches the server

`tf ci-key` creates a key pair and installs the public key in `/root/.ssh/authorized_keys` as

```
restrict,command="/usr/local/bin/tf ci" ssh-ed25519 … github-actions-takefive
```

so that key can only run `tf ci`, which accepts: `deploy <sha>` (bundle on stdin), `rollback`, `version`, `urls`,
`e2e-seed`, `e2e-cleanup`. No shell, no forwarding. The private key is printed once for the GitHub secret and not kept.

`deploy`: receives the source of the commit and the images → keeps the current images as `:prev` → backup →
migrations → start → health check. If the API does not come up, it puts the previous version back by itself.
`rollback` (or the **Rollback staging** workflow) does the same on demand. Migrations are never undone; they are
additive, so the previous version keeps working.

## One-time setup

1. GitHub: create a **private** repository, then on the PC:
   `git remote add origin https://github.com/<user>/<repo>.git` and `git push -u origin master`.
2. Server (once, by hand, with the package that contains these changes): `tf update /root/takefive-deploy.tar.gz`,
   then `tf staging on`, then `tf ci-key 164.92.208.204`.
3. GitHub → Settings → Secrets and variables → Actions: add `STAGING_HOST`, `STAGING_KNOWN_HOSTS`, `STAGING_SSH_KEY`
   with the values `tf ci-key` printed.
4. Optional: Settings → Branches → protect `master` (require the CI checks) and work in branches with pull requests.

From then on every push to `master` is tested and deployed automatically.

## Running the tests on a PC

```bash
pnpm test                                    # unit + integration (needs the DB container)
docker build -f deploy/Dockerfile --target api -t takefive-api:latest .
docker build -f deploy/Dockerfile --target web -t takefive-web:latest .
bash scripts/ci/stack.sh up                  # the production stack on https://*.localhost (ports 80/443)
cd tests/e2e && npx playwright install chromium
E2E_DRIVER_URL=https://driver.localhost E2E_CASHIER_URL=https://cashier.localhost E2E_ADMIN_URL=https://admin.localhost \
E2E_SEED_CMD="bash ../../scripts/ci/stack.sh seed" E2E_CLEANUP_CMD="bash ../../scripts/ci/stack.sh cleanup" npx playwright test
bash scripts/ci/stack.sh down
```
