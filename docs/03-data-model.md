# 03. Data Model

## 1. Conventions

- Primary keys: **UUID v7** (time-ordered, index friendly). The ledger entries table uses `bigint identity` for compact, ordered storage.
- Timestamps: `timestamptz`, UTC. `created_at` / `updated_at` on every table.
- Money: **integer minor units** (`*_minor`, piasters). Points are integers. No floats anywhere.
- Every tenant-owned table has `rest_id uuid NOT NULL` and an RLS policy.
- No hard deletes for business data. Status columns and `*_events` history tables are used instead.

## 2. Entity-relationship diagram

```mermaid
erDiagram
  REST ||--o{ REST_MEMBER : has
  USER ||--o{ REST_MEMBER : joins
  REST ||--o{ SUBSCRIPTION : subscribes
  PLAN ||--o{ SUBSCRIPTION : defines
  REST ||--o{ VEHICLE_CLASS : configures
  REST ||--o{ CATALOG_ITEM : sells
  REST_MEMBER ||--o| DRIVER_PROFILE : "driver details"
  VEHICLE_CLASS ||--o{ DRIVER_PROFILE : classifies
  USER ||--o{ DRIVER_DEVICE : registers
  REST_MEMBER ||--o{ WALLET : owns
  WALLET ||--o{ LEDGER_ENTRY : records
  LEDGER_TRANSACTION ||--|{ LEDGER_ENTRY : contains
  REST_MEMBER ||--o{ VISIT : "driver visits"
  VISIT }o--|| LEDGER_TRANSACTION : "grants via"
  REST_MEMBER ||--o{ ORDER : places
  ORDER ||--|{ ORDER_ITEM : lists
  CATALOG_ITEM ||--o{ ORDER_ITEM : priced
  ORDER }o--|| LEDGER_TRANSACTION : "charged via"
  REST_MEMBER ||--o{ WITHDRAWAL : requests
  WITHDRAWAL }o--o{ LEDGER_TRANSACTION : "hold, pay, release"
  REST ||--o{ FLAGGED_EVENT : reviews
  REST ||--o{ AUDIT_LOG : records
```

## 3. Table catalog

### Tenancy, identity, billing

| Table | Key columns |
|---|---|
| `rests` | `id`, `name`, `slug`, `status` (active/suspended/closed), `settings` jsonb (cooldown, caps, flags), `timezone` |
| `plans` | `id`, `code`, `price_minor`, `currency`, `limits` jsonb (max_drivers, max_scanners, optional) |
| `subscriptions` | `id`, `rest_id`, `plan_id`, `status` (trial/active/past_due/suspended/cancelled), `current_period_start/end`, `grace_until` |
| `subscription_payments` | `id`, `rest_id`, `amount_minor`, `method`, `reference`, `paid_at`, `recorded_by` |
| `users` | `id`, `phone` (unique), `name`, `status`, `locale` |
| `rest_members` | `id`, `rest_id`, `user_id`, `role` (owner/admin/scanner/driver), `status`; unique (`rest_id`, `user_id`) |
| `member_status_events` | `id`, `rest_id`, `member_id`, `status`, `at`, `by_member_id`, `reason` (needed to validate offline events "as of" their time) |
| `driver_devices` | `id`, `user_id`, `kid`, `public_key`, `alg`, `registered_at`, `revoked_at` |
| `scanner_devices` | `id`, `rest_id`, `member_id`, `name`, `status`, `last_seen_at`, `offline_valid_until` |

### Driver verification and configuration

| Table | Key columns |
|---|---|
| `driver_profiles` | `member_id` PK, `rest_id`, `license_no_enc`, `license_no_hash`, `national_id_enc`, `national_id_hash`, `license_image_key`, `plate`, `vehicle_class_id`, `verification_status` (pending/approved/rejected), `verified_by`, `verified_at`, `reject_reason` |
| `vehicle_classes` | `id`, `rest_id`, `code`, `name_ar`, `name_en`, `reward_points`, `reward_cash_minor`, `active` |
| `catalog_items` | `id`, `rest_id`, `name_ar`, `category`, `price_points` (nullable), `price_cash_minor` (nullable), `active`; at least one price required |

### Rewards, orders, withdrawals

| Table | Key columns |
|---|---|
| `visits` | `id`, `rest_id`, `driver_member_id`, `scanner_member_id`, `device_id`, `vehicle_class_id`, `has_passengers`, `points`, `cash_minor`, `occurred_at`, `client_event_id` (unique per rest), `txn_id`, `evidence_key` (optional plate photo) |
| `orders` | `id`, `rest_id`, `driver_member_id`, `scanner_member_id`, `pay_asset`, `total`, `status` (pending_confirmation/paid/expired/cancelled), `client_event_id`, `txn_id` |
| `order_items` | `order_id`, `item_id`, `name_snapshot`, `qty`, `unit_price`, `line_total` (price snapshot at sale time) |
| `withdrawals` | `id`, `rest_id`, `member_id`, `amount_minor`, `method`, `destination_enc`, `status` (pending/approved/paid/rejected/cancelled), `hold_txn_id`, `final_txn_id`, `processed_by`, `paid_reference`, timestamps |
| `flagged_events` | `id`, `rest_id`, `client_event_id`, `type`, `reason_code`, `payload` jsonb, `status` (open/approved/rejected/written_off), `resolved_by`, `resolved_at` |

### Ledger and platform

| Table | Key columns |
|---|---|
| `wallets` | see section 4 |
| `ledger_transactions` | `id`, `rest_id`, `kind`, `idempotency_key`, `actor_member_id`, `device_id`, `source_type`, `source_id`, `occurred_at`, `recorded_at`, `meta` jsonb |
| `ledger_entries` | `id` bigint, `txn_id`, `rest_id`, `wallet_id`, `asset`, `amount` (signed, non-zero), `created_at` |
| `audit_logs` | `id`, `rest_id` (nullable for platform), `actor_id`, `action`, `entity_type`, `entity_id`, `diff` jsonb, `ip`, `device_id`, `at` |
| `outbox_events` | `id`, `topic`, `payload`, `created_at`, `processed_at` |
| `daily_rest_summary` | `rest_id`, `day`, issued/spent points and cash, counts (read model, rebuilt by worker) |

## 4. Ledger design

### 4.1 Principles
1. **Double-entry.** Every transaction has two or more legs; the legs of a transaction **sum to zero per asset**.
2. **Append-only.** `ledger_entries` are never updated or deleted. Corrections are new compensating transactions.
3. **Balance = sum of entries.** Driver wallets cache a `balance` for fast reads, updated in the same DB transaction as the entries.
4. **Idempotent.** Unique `(rest_id, idempotency_key)` on `ledger_transactions` makes retries and re-syncs safe.
5. **System wallets do not cache balances.** Every transaction touches the same system wallets (issuance, sales), which would create a hot row. Their totals come from aggregation and `daily_rest_summary`.

### 4.2 Wallets

```sql
CREATE TABLE wallets (
  id         uuid PRIMARY KEY,
  rest_id    uuid NOT NULL REFERENCES rests(id),
  member_id  uuid REFERENCES rest_members(id),          -- NULL for system wallets
  kind       text NOT NULL CHECK (kind IN ('driver','system')),
  code       text NOT NULL,                              -- POINTS, EGP, ISSUANCE_POINTS, ...
  asset      text NOT NULL CHECK (asset IN ('POINTS','EGP')),
  balance    bigint,                                     -- NULL for system wallets
  version    bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'driver' AND balance IS NOT NULL AND balance >= 0)
      OR (kind = 'system' AND balance IS NULL))
);
CREATE UNIQUE INDEX wallets_member_code ON wallets (rest_id, member_id, code) WHERE member_id IS NOT NULL;
CREATE UNIQUE INDEX wallets_system_code ON wallets (rest_id, code)            WHERE member_id IS NULL;
```

System wallet codes per rest: `ISSUANCE_POINTS`, `ISSUANCE_EGP`, `SALES_POINTS`, `SALES_EGP`, `WITHDRAWAL_HOLD_EGP`, `PAYOUTS_EGP`, `ADJUSTMENTS_POINTS`, `ADJUSTMENTS_EGP`.

### 4.3 Transactions and entries

```sql
CREATE TABLE ledger_transactions (
  id              uuid PRIMARY KEY,
  rest_id         uuid NOT NULL REFERENCES rests(id),
  kind            text NOT NULL,        -- GRANT, PURCHASE, WITHDRAW_HOLD, WITHDRAW_PAID, WITHDRAW_RELEASE, ADJUSTMENT
  idempotency_key text NOT NULL,
  actor_member_id uuid,
  device_id       uuid,
  source_type     text,                 -- visit, order, withdrawal, manual
  source_id       uuid,
  occurred_at     timestamptz NOT NULL, -- client-reported, validated
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  meta            jsonb NOT NULL DEFAULT '{}',
  UNIQUE (rest_id, idempotency_key)
);

CREATE TABLE ledger_entries (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txn_id     uuid NOT NULL REFERENCES ledger_transactions(id),
  rest_id    uuid NOT NULL,
  wallet_id  uuid NOT NULL REFERENCES wallets(id),
  asset      text NOT NULL,
  amount     bigint NOT NULL CHECK (amount <> 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_wallet ON ledger_entries (wallet_id, id);
CREATE INDEX ledger_entries_rest_time ON ledger_entries (rest_id, created_at);
```

**Enforcement:**
- A deferred constraint trigger checks `SUM(amount) = 0` per `(txn_id, asset)` at commit.
- The application role has `INSERT, SELECT` only on `ledger_entries` and `ledger_transactions` (no `UPDATE`/`DELETE`), plus a trigger that rejects both.

### 4.4 Posting recipes

| Operation | Legs (amount sign) |
|---|---|
| Grant points `P` | `ISSUANCE_POINTS` **-P**, driver `POINTS` **+P** |
| Grant cash `C` | `ISSUANCE_EGP` **-C**, driver `EGP` **+C** |
| Purchase paid with points `T` | driver `POINTS` **-T**, `SALES_POINTS` **+T** |
| Purchase paid with cash `T` | driver `EGP` **-T**, `SALES_EGP` **+T** |
| Withdrawal requested `A` (hold) | driver `EGP` **-A**, `WITHDRAWAL_HOLD_EGP` **+A** |
| Withdrawal paid | `WITHDRAWAL_HOLD_EGP` **-A**, `PAYOUTS_EGP` **+A** |
| Withdrawal rejected or cancelled | `WITHDRAWAL_HOLD_EGP` **-A**, driver `EGP` **+A** |
| Manual adjustment | `ADJUSTMENTS_*` and driver wallet, with reason and admin actor (always audited) |

A grant of points and cash in one scan is **one transaction** with four legs.

### 4.5 Posting algorithm

```text
BEGIN
  SET LOCAL app.rest_id = :rest
  INSERT INTO ledger_transactions ... ON CONFLICT (rest_id, idempotency_key) DO NOTHING
  if no row inserted -> return the existing transaction (idempotent replay)
  lock affected driver wallets ORDER BY id           -- consistent order avoids deadlocks
  for each driver-wallet leg:
      UPDATE wallets SET balance = balance + :delta, version = version + 1
      WHERE id = :wallet AND balance + :delta >= 0
      -- 0 rows updated => INSUFFICIENT_FUNDS, ROLLBACK
  INSERT INTO ledger_entries ...                     -- all legs
  INSERT INTO outbox_events ...                      -- notifications
COMMIT                                               -- deferred trigger verifies legs sum to zero
```

The conditional `UPDATE` makes overdraft impossible even under concurrency, and the `CHECK (balance >= 0)` is a second line of defense.

### 4.6 Reconciliation invariants (checked nightly)

1. For every transaction and asset, `SUM(amount) = 0`.
2. For every driver wallet, `balance = SUM(entries)`.
3. `SUM(all driver balances) = -(ISSUANCE) - (SALES) - (HOLD) - (PAYOUTS) - (ADJUSTMENTS)` per asset.
4. No wallet is negative.

Any violation raises a P1 alert (doc 09).

## 5. Tenant isolation with Row-Level Security

```sql
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON ledger_entries
  USING      (rest_id = current_setting('app.rest_id', true)::uuid)
  WITH CHECK (rest_id = current_setting('app.rest_id', true)::uuid);
```

- Applied to **every** tenant-owned table through a migration helper, plus a CI test that fails if a table with `rest_id` lacks a policy.
- If `app.rest_id` is unset, the policy matches nothing (safe default).
- PgBouncer in transaction mode is compatible because `SET LOCAL` is scoped to the transaction.
- Platform console uses a distinct role with access to views of aggregates only.

## 6. Sensitive data

| Data | Protection |
|---|---|
| License number, national ID, withdrawal destination | AES-256-GCM at application level, envelope keys from a KMS or secret manager |
| Duplicate detection | `*_hash` = HMAC-SHA256 with a server-side pepper; unique per rest (and optionally global) |
| License and plate images | Private bucket, presigned short-lived URLs, access logged |
| QR | Contains opaque member id, no PII, no balances |

## 7. Key indexes

| Table | Index | Purpose |
|---|---|---|
| `visits` | (`rest_id`, `driver_member_id`, `occurred_at` DESC) | Cooldown check |
| `visits` | unique (`rest_id`, `client_event_id`) | Idempotency |
| `orders` | (`rest_id`, `driver_member_id`, `created_at` DESC) | Driver history |
| `withdrawals` | (`rest_id`, `status`, `created_at`) | Admin queue |
| `flagged_events` | (`rest_id`, `status`) | Review queue |
| `rest_members` | (`rest_id`, `role`, `status`) | Bootstrap bundle |
| `audit_logs` | (`rest_id`, `at` DESC) | Audit browsing |

## 8. Migrations

- Tool: SQL migrations in version control (Atlas, Flyway, or Knex migrations).
- Policy: **expand, migrate, contract**. No destructive change in the same release that stops using the column.
- Every migration is tested against a copy of production-shaped data in staging before release.
