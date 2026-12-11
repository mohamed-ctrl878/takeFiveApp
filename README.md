# Take Five: driver wallet and rewards for a rest stop

Digital, auditable replacement for manual tips and free food/water at a highway rest stop.
Drivers show a rotating signed QR; staff scan it to grant points (driver present) or points + cash
(passengers on board), and to charge purchases. Every balance change is a double-entry ledger record.

**Scope:** one rest per deployment; no SaaS, no subscriptions. See [docs/12-scope-changes.md](docs/12-scope-changes.md)
for how the code differs from the original design package in [docs/](docs/README.md).

## Status

| Part | State |
|---|---|
| `packages/domain`: business rules (rewards, cooldown, caps, pricing, withdrawals, clock) | Done, unit-tested |
| `packages/qr-protocol`: ECDSA P-256 rotating QR, sign/verify shared by phone, scanner and server | Done, unit-tested |
| `apps/api`: REST API, ledger, auth, offline sync, admin, realtime, worker | Done, integration-tested against PostgreSQL |
| `apps/web-driver`, `apps/web-scanner`, `apps/web-admin` (PWAs) | **Not started** |

## Quick start (development)

Requirements: Node 20+, Docker, pnpm via corepack.

```bash
corepack pnpm@9.15.0 install
corepack pnpm@9.15.0 db:up            # PostgreSQL 16 on localhost:5434
corepack pnpm@9.15.0 migrate          # creates role tf_app and the schema
cd apps/api
corepack pnpm@9.15.0 create-owner --name "Owner" --email owner@example.com --password "long-password-here"
corepack pnpm@9.15.0 dev              # API on :4000 (OTP codes printed to the console in dev)
corepack pnpm@9.15.0 worker           # background jobs, in a second terminal
```

The owner logs in with `POST /v1/auth/staff/login`, gets an `mfa_setup` token, enrols TOTP with
`/v1/auth/mfa/setup` + `/v1/auth/mfa/confirm`, then has full access.

## Tests

```bash
corepack pnpm@9.15.0 test   # 77 tests: domain, QR protocol, and API integration (needs the DB container)
```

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

## Configuration

See `apps/api/.env.example`. In production `JWT_SECRET`, `FIELD_ENC_KEY` and `HASH_PEPPER` are required
(32+ random bytes, base64); OTP and push providers plug into `setOtpSender` / `setPushSender`.
