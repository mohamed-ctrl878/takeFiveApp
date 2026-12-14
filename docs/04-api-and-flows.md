# 04. API and Core Flows

## 1. API conventions

| Topic | Convention |
|---|---|
| Style | REST over HTTPS, JSON, versioned under `/v1` |
| Auth | `Authorization: Bearer <JWT>` (access token 15 min, rotating refresh token) |
| Tenant | Derived from the token's membership. Never passed by the client. |
| Idempotency | `Idempotency-Key` header on every mutating call; sync events carry `client_event_id` |
| Errors | `application/problem+json` with a stable machine-readable `code` |
| Pagination | Cursor-based (`?cursor=...&limit=...`) |
| Money | Integers named `*_minor` (piasters) |
| Time | ISO 8601 UTC |
| Contract | OpenAPI generated from `zod` schemas in `packages/api-contract` |
| Rate limits | Per IP, per user and per rest (Redis); stricter on OTP and login |

## 2. Endpoint catalog

| Area | Method and path | Role | Notes |
|---|---|---|---|
| Auth | `POST /v1/auth/otp/request` | public | Rate limited |
| | `POST /v1/auth/otp/verify` | public | Returns tokens |
| | `POST /v1/auth/refresh` | any | Rotating refresh |
| | `POST /v1/auth/staff/login` | scanner, admin | Device-bound |
| Driver onboarding | `GET /v1/rests/by-code/{code}` | public | Join code lookup |
| | `POST /v1/driver/register` | driver | Profile + vehicle class |
| | `POST /v1/driver/uploads/license` | driver | Returns presigned URL |
| | `POST /v1/driver/devices` | driver | Registers public key |
| Driver | `GET /v1/driver/me` | driver | Profile, status |
| | `GET /v1/driver/wallet` | driver | Balances |
| | `GET /v1/driver/transactions` | driver | History |
| | `POST /v1/driver/orders/{id}/confirm` | driver | Signed confirmation |
| | `POST /v1/driver/withdrawals` | driver | Creates hold |
| Scanner | `POST /v1/scanner/scan` | scanner | Verify QR, return driver card |
| | `POST /v1/scanner/rewards` | scanner | Grant (idempotent) |
| | `POST /v1/scanner/orders` | scanner | Create order, request confirmation |
| | `GET /v1/scanner/catalog` | scanner | Items and prices |
| Sync | `GET /v1/sync/bootstrap?cursor=` | scanner | Delta bundle (doc 06) |
| | `POST /v1/sync/events` | scanner | Batch upload (max 200) |
| Rest admin | `GET/PATCH /v1/admin/drivers`, `POST .../{id}/approve` and `/reject` | admin | Verification queue |
| | `CRUD /v1/admin/vehicle-classes`, `/catalog-items`, `/staff` | admin | Configuration |
| | `GET /v1/admin/withdrawals`, `POST .../{id}/approve`, `/paid`, `/reject` | admin | Payout workflow |
| | `GET /v1/admin/flagged-events`, `POST .../{id}/resolve` | admin | Review |
| | `GET /v1/admin/reports/summary` | admin | Rollups |
| | `POST /v1/admin/adjustments` | owner | Manual adjustment with reason |
| Platform | `CRUD /v1/platform/rests`, `/plans`, `POST /v1/platform/subscriptions/{id}/activate` | platform admin | Aggregates only |

### 2.1 Example: grant a reward

```http
POST /v1/scanner/rewards
Idempotency-Key: 018f6c2e-7a40-7c3b-9d1e-5b6a1f0c2d11
Content-Type: application/json

{
  "client_event_id": "018f6c2e-7a40-7c3b-9d1e-5b6a1f0c2d11",
  "qr": "<signed-token>",
  "outcome": "POINTS_AND_CASH",
  "vehicle_class_id": "018f6c2d-1111-7000-8000-000000000001",
  "occurred_at": "2026-12-11T14:03:22Z"
}
```

```json
{
  "visit_id": "018f6c2e-8b11-7d22-a001-9f0e0c0a0001",
  "txn_id":   "018f6c2e-8b12-7d22-a001-9f0e0c0a0002",
  "granted":  { "points": 30, "cash_minor": 8000 },
  "driver_balance": { "points": 150, "cash_minor": 14000 }
}
```

### 2.2 Error codes (excerpt)

| Code | HTTP | Meaning |
|---|---|---|
| `QR_EXPIRED` | 422 | QR timestamp outside the accepted window |
| `QR_SIGNATURE_INVALID` | 422 | Signature does not match the registered key |
| `DRIVER_NOT_ACTIVE` | 403 | Driver not approved, suspended or revoked key |
| `COOLDOWN_ACTIVE` | 409 | Driver rewarded within the cooldown window |
| `SUBSCRIPTION_INACTIVE` | 402 | Rest subscription blocks grants and sales |
| `LIMIT_EXCEEDED` | 429 | Per-scanner or per-device cap reached |
| `INSUFFICIENT_FUNDS` | 409 | Balance too low |
| `ORDER_EXPIRED` | 410 | Driver did not confirm in time |
| `DUPLICATE_EVENT` | 200 | Replay: the original result is returned |

## 3. Flow: driver registration and verification

```mermaid
sequenceDiagram
  actor Dr as Driver
  participant App as Driver PWA
  participant API as API
  participant S3 as Object storage
  actor Ad as Rest admin
  Dr->>App: Enter rest code and phone
  App->>API: POST otp/request
  API-->>Dr: OTP via SMS or WhatsApp
  Dr->>App: Enter OTP
  App->>API: POST otp/verify
  API-->>App: Tokens
  App->>App: Generate key pair, private key non-extractable
  App->>API: POST driver/register + public key
  App->>API: Request upload URL
  API-->>App: Presigned URL
  App->>S3: Upload license image
  API-->>Ad: Notification: new driver pending
  Ad->>API: Review profile and image
  alt approved
    Ad->>API: approve
    API-->>App: Status approved, QR enabled
  else rejected
    Ad->>API: reject with reason
    API-->>App: Status rejected with reason
  end
```

```mermaid
stateDiagram-v2
  [*] --> pending: registered
  pending --> approved: admin approves
  pending --> rejected: admin rejects
  rejected --> pending: driver resubmits
  approved --> suspended: admin suspends
  suspended --> approved: admin reinstates
  approved --> [*]: account closed
```

## 4. Flow: online reward grant

```mermaid
sequenceDiagram
  actor Dr as Driver
  participant DA as Driver PWA
  actor Sc as Scanner staff
  participant SA as Scanner PWA
  participant API as API
  participant DB as PostgreSQL
  DA->>DA: Sign payload (member, ts, nonce), kept until scanned or 1 h
  Dr->>Sc: Show QR
  Sc->>SA: Scan
  SA->>API: POST scanner/scan {qr}
  API->>API: Verify signature, window, driver status, subscription
  API-->>SA: Driver card, vehicle class, cooldown state
  Sc->>SA: Choose outcome, passengers or not
  SA->>API: POST scanner/rewards (Idempotency-Key)
  API->>DB: BEGIN, cooldown + caps check, post ledger txn, insert visit, COMMIT
  API-->>SA: Granted amounts
  API-->>DA: Push: balance updated
```

## 5. Flow: purchase with driver confirmation

```mermaid
sequenceDiagram
  actor Dr as Driver
  participant DA as Driver PWA
  actor Sc as Scanner staff
  participant SA as Scanner PWA
  participant API as API
  participant DB as PostgreSQL
  Sc->>SA: Scan driver QR, build order
  SA->>API: POST scanner/orders (items, pay_asset)
  API->>API: Price from catalog snapshot, check balance
  API-->>DA: Realtime: confirm 120 points for tea and sandwich?
  Dr->>DA: Confirm (PIN or biometric)
  DA->>DA: Sign order hash with device key
  DA->>API: POST driver/orders/{id}/confirm
  API->>DB: BEGIN, verify signature, post ledger txn, mark paid, COMMIT
  API-->>SA: Paid
  API-->>DA: Receipt
  Note over API: Order expires after 60 s without confirmation
```

```mermaid
stateDiagram-v2
  [*] --> pending_confirmation
  pending_confirmation --> paid: driver confirms
  pending_confirmation --> expired: timeout
  pending_confirmation --> cancelled: scanner cancels
  paid --> [*]
  expired --> [*]
  cancelled --> [*]
```

## 6. Flow: withdrawal

```mermaid
sequenceDiagram
  actor Dr as Driver
  participant API as API
  participant DB as PostgreSQL
  actor Ad as Rest admin
  Dr->>API: POST driver/withdrawals (amount, method, destination)
  API->>DB: Post HOLD txn (driver EGP -A, hold +A), create withdrawal pending
  API-->>Ad: Notification: request pending
  Ad->>API: approve
  Ad->>Ad: Transfer money outside the platform
  Ad->>API: paid + external reference
  API->>DB: Post PAID txn (hold -A, payouts +A)
  API-->>Dr: Push: paid
  Note over Ad,API: On reject, a RELEASE txn returns the funds to the driver
```

```mermaid
stateDiagram-v2
  [*] --> pending: funds held
  pending --> approved: admin approves
  pending --> rejected: admin rejects, funds released
  pending --> cancelled: driver cancels, funds released
  approved --> paid: admin marks paid with reference
  approved --> rejected: payout failed, funds released
  paid --> [*]
  rejected --> [*]
  cancelled --> [*]
```

## 7. Subscription gating

```mermaid
stateDiagram-v2
  [*] --> trial
  trial --> active: first payment
  trial --> suspended: trial ends unpaid
  active --> past_due: period ends unpaid
  past_due --> active: payment recorded
  past_due --> suspended: grace period ends
  suspended --> active: payment recorded
  active --> cancelled: rest cancels
  suspended --> cancelled: closed
```

| State | Grants and sales | Driver login, balances | Withdrawal requests | Admin approvals |
|---|---|---|---|---|
| trial, active | Allowed | Allowed | Allowed | Allowed |
| past_due (grace) | Allowed, warning banner | Allowed | Allowed | Allowed |
| suspended | **Blocked** | Allowed | Allowed | Allowed |
| cancelled | Blocked | Read-only | Allowed until balances are settled | Allowed |

Principle: a billing problem between the platform and the rest must never trap drivers' money.
