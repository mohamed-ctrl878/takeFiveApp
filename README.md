# Take Five: driver wallet and rewards for a rest stop

Digital, auditable replacement for manual tips and free food/water at a highway rest stop.
Drivers show a signed single-use QR; staff scan it to grant points (driver present) or points + cash
(passengers on board), and to charge purchases. Every balance change is a double-entry ledger record.

**Scope:** one rest per deployment; no SaaS, no subscriptions. See [docs/12-scope-changes.md](docs/12-scope-changes.md)
for how the code differs from the original design package in [docs/](docs/README.md).

## Status

| Part | State |
|---|---|
| `packages/domain`: business rules (rewards, cooldown, caps, pricing, withdrawals, clock) | Done, unit-tested |
| `packages/qr-protocol`: ECDSA P-256 single-use QR, sign/verify shared by phone, scanner and server | Done, unit-tested |
| `apps/api`: REST API, ledger, auth, offline sync, admin, realtime, worker | Done, integration-tested against PostgreSQL |
| `apps/web-driver`: driver PWA (OTP login, registration, single-use QR, order confirmation, withdrawals) | Done |
| `apps/web-scanner`: staff PWA (camera scan, rewards, sales, full offline mode with sync queue) | Done |
| `apps/web-admin`: admin console (approvals, withdrawals, flagged events, fraud alerts, catalog, staff, devices, settings, audit, reports) | Done |
| `packages/web-common`: shared API client, Arabic RTL styles, formatting, components | Done |

## Quick start (development)

Requirements: Node 20+, Docker Desktop running, pnpm via corepack. Once per machine, run `corepack enable`
so that `pnpm` works directly (otherwise prefix every command with `corepack pnpm@9.15.0`).
If PowerShell says "running scripts is disabled", type `pnpm.cmd` instead of `pnpm`, or use Command Prompt.

```bash
pnpm install
cp apps/api/.env.example apps/api/.env   # then: pnpm gen-vapid, and paste the keys into apps/api/.env
pnpm dev                                 # everything, in one terminal
```

`pnpm dev` starts PostgreSQL (Docker, waits until healthy), builds the shared packages, applies migrations,
then runs five processes with coloured prefixes: `api` (:4000), `worker`, `driver` (:5173), `scanner` (:5174),
`admin` (:5175). The API and worker reload on code changes. **Ctrl+C stops all of them**; `pnpm stop` stops the
database container (data is kept in a Docker volume). If a port is already taken (for example by a previous run
in another terminal) that app exits with "Port … is already in use": close the other terminal first.

**Accounts.** On an empty database the API terminal prints a one-time **setup code**; open the admin console,
which then shows "create owner account", and enter the code with your name, email and password. The owner then
creates admins and cashiers under Staff and devices. Drivers sign themselves up in the driver app (phone, code,
details); the owner approves them. Lost the authenticator or password: `pnpm reset-login --email you@example.com --password "new-long-password"`.

Separate terminals, if you prefer: `pnpm db:up`, `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:apps`.

| App | URL | Login |
|---|---|---|
| Driver | https://localhost:5173 | phone number + verification code |
| Cashier | https://localhost:5174 | scan the pairing QR shown when a device is created (Staff and devices), then staff phone + password |
| Admin | https://localhost:5175 | owner or admin email + password; first login enrols an authenticator app |

**Testing on a phone (same Wi-Fi):**
- The dev apps are served over HTTPS. Open the `Network:` address that Vite prints, e.g. `https://192.168.1.20:5173`.
  Over plain `http://` the browser blocks WebCrypto (the driver's signing key) and the camera.
- By default the certificate is self-signed. The phone warns once: tap *Advanced → Proceed*. With that, registration,
  the QR code and the cashier camera all work.
- `pnpm dev` does not register the service worker, so it cannot be installed or work offline. To install the apps on
  a phone use `pnpm phone`, which builds the apps and serves the production build (same ports, with the API and worker).
  An "install the app" banner then appears (on iPhone: Share → Add to Home Screen).
  Going back to `pnpm dev` removes that cached build from the browser automatically (`infra/dev-clear-sw.ts`); login and
  device keys stay, push notifications must be enabled again.
- Push notifications and offline install need a *trusted* certificate (browsers refuse service workers on an
  untrusted one). Install [mkcert](https://github.com/FiloSottile/mkcert), then:
  - Run `mkcert -install`.
  - Run `mkcert -cert-file infra/certs/dev.pem -key-file infra/certs/dev-key.pem <your-PC-IP> localhost`.
  - Install the root CA from `mkcert -CAROOT` (`rootCA.pem`) on the phone:
    - Android: Settings → Security → Encryption & credentials → Install a certificate → CA certificate.
    - iOS: AirDrop or email the file, install the profile, then enable it under Settings → General → About → Certificate Trust Settings.
  - The apps pick up `infra/certs/` automatically.
- Production: serve the built apps (`apps/*/dist`) behind a real HTTPS certificate, with `/v1` proxied to the API,
  including WebSocket upgrades for `/v1/realtime`.

Owner account without the browser (headless servers): `pnpm create-owner --name "Owner" --email owner@example.com --password "long-password-here"`.

**Companions:** photographers, security and trip leaders sign up in the driver app by choosing their type, with a name and
an ID-card photo only. They earn food points per visit (set under Classes and points, 0 until configured) and never cash.

**Admin grants:** owner and admins can give points (or cash, drivers only) from a member's page; add-only, audited as giver,
recipient, asset and amount. Deductions stay owner-only.

## Tests

```bash
corepack pnpm@9.15.0 test   # unit (domain, QR protocol, app helpers) and API integration (needs the DB container)
```

Browser E2E (Playwright), performance (k6), security and size checks run in GitHub Actions on every push, and again on
the staging server after each automatic deployment: see [docs/13-ci-cd.md](docs/13-ci-cd.md).

The API suite creates a throwaway `takefive_test` database. It covers every doc 06 §12 must-pass offline
scenario, ledger concurrency (no overdraft under parallel spends), append-only enforcement, auth lockouts,
refresh-token reuse detection, and the full reward → purchase → withdrawal flows.

## Architecture in one screen

- **Ledger** (`apps/api/src/ledger/ledger.ts`): double-entry, integer minor units, idempotent on
  `idempotency_key`, conditional `UPDATE` makes overdraft impossible, a deferred trigger rejects any
  transaction whose legs do not sum to zero per asset, and `UPDATE`/`DELETE` on ledger and audit tables
  are refused by triggers and missing grants.
- **Two DB roles:** migrations run as the owner; the API and worker connect as `tf_app`
  (no superuser, no `UPDATE` on ledger or audit tables).
- **Offline scanner:** `GET /v1/sync/bootstrap` gives the directory, keys, reward table and catalog;
  `POST /v1/sync/events` re-validates every event (QR proof as of `occurred_at`, driver status as of
  `occurred_at`, cooldown, caps, balance, clock), each in its own savepoint. Failures become
  flagged events for the admin.
- **Realtime:** Socket.io at `/v1/realtime`; purchase confirmation requests and wallet updates.
- **Worker:** outbox delivery with backoff, order expiry, anomaly rules (doc 05 §6), nightly
  reconciliation, daily summary, cleanup.

## Production deployment

**Automatic (CI/CD):** every push to `master` that passes all tests is deployed to the staging server by GitHub Actions,
then tested there. One-time setup and how it works: [docs/13-ci-cd.md](docs/13-ci-cd.md). The manual steps below still work.

One Ubuntu server (DigitalOcean, 2 GB) runs everything with Docker Compose: Postgres, API, worker, Caddy (serves the
three PWAs, automatic HTTPS) and nightly backups. With no domain, hosts are `app.|cashier.|admin.<ip-dashed>.sslip.io`.

```powershell
pnpm pack:deploy <ip>                    # on the PC: archive of the last commit
scp deploy/takefive-deploy.tar.gz root@<ip>:/root/
```
```bash
mkdir -p /opt/takefive/app && tar -xzf /root/takefive-deploy.tar.gz -C /opt/takefive/app
bash /opt/takefive/app/deploy/setup.sh               # once; later: tf update /root/takefive-deploy.tar.gz
```

Step-by-step Arabic guide: [docs/Take5-deploy-guide.pdf](docs/Take5-deploy-guide.pdf). Server helper: `tf help`.
`OTP_PROVIDER=none` lets the system run before an SMS gateway is configured (`tf sms`); driver codes fail until then.
`tf otp-screen on` is a temporary trial mode (`OTP_PROVIDER=screen`): the code is shown on screen, so anyone can log in with any driver phone. `tf sms` or `tf otp-screen off` ends it.

## Configuration

All settings live in `apps/api/.env` (template: `apps/api/.env.example`).

- **Secrets:** in production `JWT_SECRET`, `FIELD_ENC_KEY` and `HASH_PEPPER` are required (32+ random bytes, base64).
- **Verification codes (`OTP_PROVIDER`):**
  - `console` is for development only: the code is printed in the API terminal and shown on screen. Production refuses to start with it.
  - `twilio` sends by SMS or WhatsApp (`OTP_CHANNEL`).
  - `http` works with any SMS gateway that has an HTTP API, through a URL and body template with `{phone}`, `{phone_local}`, `{phone_intl}`, `{code}` and `{message}`.
- **Phone notifications:** `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` from `pnpm gen-vapid`. Without them, notifications stay in-app only. Drivers turn them on from the Notifications tab.
#   t a k e F i v e A p p  
 