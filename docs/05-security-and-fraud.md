# 05. Security and Fraud Prevention

Fraud is the reason this product exists, so anti-fraud controls are a first-class requirement, not an add-on.

## 1. Security principles

1. **Tenant isolation in the database**, not only in application code (RLS).
2. **Least privilege** for roles, database users, API keys and cloud IAM.
3. **No secrets on client devices** beyond the driver's own private key.
4. **Everything auditable:** who, which device, when, before and after.
5. **Fail closed:** unknown state means deny (for example, an unset tenant context matches no rows).
6. **Defense in depth:** each fraud scenario has at least two independent controls.

## 2. Authentication and sessions

| Actor | Method |
|---|---|
| Driver | Phone number + OTP (SMS or WhatsApp). Sessions via short-lived JWT + rotating refresh token. Device key pair registered at first login. |
| Scanner staff | Phone/email + password or PIN, **bound to a registered scanner device** (`scanner_devices`). Device lock screen PIN in the app. |
| Rest admin / owner | Email + password with **TOTP MFA required**. |
| Platform admin | Email + password with **MFA required**, IP allowlist optional, all actions audited. |

Controls: OTP rate limits per phone and IP, lockout with backoff, refresh token reuse detection (revoke the family), refresh tokens stored hashed.

## 3. Authorization matrix

| Action | Driver | Scanner | Rest admin | Rest owner | Platform admin |
|---|:-:|:-:|:-:|:-:|:-:|
| View own wallet and history | yes | | | | |
| Show QR, confirm orders | yes | | | | |
| Request withdrawal | yes | | | | |
| Scan, grant reward, create orders | | yes | | | |
| Approve and reject drivers | | | yes | yes | |
| Manage catalog and vehicle classes | | | yes | yes | |
| Manage staff and devices | | | yes | yes | |
| Approve and pay withdrawals | | yes | yes | yes | |
| Ask for a manual addition (no effect until approved) | | yes | | | |
| Approve a manual addition | | | yes | yes | |
| Resolve flagged events | | | yes | yes | |
| Manual balance adjustment | | | | yes | |
| View rest reports | | | yes | yes | |
| Manage rests, plans, subscriptions | | | | | yes |
| Read driver PII | | | yes (own rest) | yes (own rest) | no (support mode only) |

## 4. QR protocol

### 4.1 Goals
- A screenshot or photo of the QR must be useless after about a minute.
- The scanner must verify the QR **offline**.
- The QR must contain **no PII and no balance**.
- No secret is stored on the scanner device.

### 4.2 Design

Each driver device holds an **ECDSA P-256 key pair**, generated with WebCrypto as **non-extractable** and stored in IndexedDB. The public key is registered with the server at onboarding and distributed to scanners of the same rest.

Payload:

```json
{ "v": 1, "rid": "<rest id>", "mid": "<member id>", "kid": "<device key id>",
  "ts": 1765461802, "n": "<8 random bytes, base64url>" }
```

QR text: `base64url(payload) + "." + base64url(signature)`, with the signature over the payload bytes. Size is roughly 200 characters, a mid-density QR that scans quickly. The driver app keeps the same code until it is **scanned once or one hour passes** (`qrWindowSec`).

### 4.3 Verification steps (scanner, online or offline)

1. Parse; check `v` and `rid` equal this rest.
2. Look up `mid` in the cached driver directory; require status `approved`.
3. Look up `kid`; require the key is not revoked.
4. Verify the ECDSA signature with the cached public key.
5. Check freshness: `now_corrected - ts <= qrWindowSec` (3600 s) and at most 120 s in the future, where `now_corrected` uses the offset learned at the last sync.
6. Reject if `(mid, n)` was already scanned (`qr_scans` on the server, local cache on the scanner).
7. Online only: the server repeats checks 1 to 6 and adds cooldown, caps and subscription.

### 4.4 Known limits and mitigations

| Limit | Mitigation |
|---|---|
| Driver phone clock wrong | App stores a server time offset refreshed whenever online and signs with corrected time. Tolerance window is a per-rest setting. |
| Driver replaces phone | New device key must be approved: OTP plus rest admin confirmation. Old key revoked. |
| Rooted device extracts key | Non-extractable key lowers risk. Cooldown and caps bound the damage; anomaly rules catch abuse. |
| Two drivers share one phone | Out of scope technically; cooldown per member and identity checks reduce incentive. |

## 5. Threat model (abuse cases)

| # | Threat | Likelihood | Impact | Primary controls | Secondary controls |
|---|---|---|---|---|---|
| T1 | Driver shares QR screenshot | High | Medium | 30 s rotating signed QR | Scanner replay cache, cooldown |
| T2 | Staff grants rewards to accomplices | High | High | Every grant tied to scanner and device; per-scanner daily caps | Anomaly alerts, optional plate photo, random audit reports |
| T3 | Staff claims "passengers on board" falsely to grant cash | High | High | Cash-grant ratio per scanner monitored against rest average | Optional plate photo per cash grant, daily cash cap per scanner |
| T4 | Driver registers many accounts to farm rewards | Medium | High | License and national ID hashes unique per rest, manual verification | Plate uniqueness, device fingerprint signals |
| T5 | Fake license documents | Medium | Medium | Manual review by rest admin | Periodic re-verification, spot checks |
| T6 | Same driver rewarded twice offline by two scanners | Medium | Medium | Local cooldown per device | Server re-validates at sync, flags conflict (doc 06) |
| T7 | Cashier charges more than agreed | Medium | Medium | Driver confirmation of exact total on own phone | Receipt push, driver dispute path |
| T8 | Admin tampers with balances | Low | High | Ledger is append-only; adjustments owner-only with reason | Audit log, reconciliation, alerts on every adjustment |
| T9 | Tampering with the offline queue | Low | Medium | Each event embeds the signed driver QR as proof | Server re-verifies signature and timestamp window |
| T10 | Replay of a sync batch | Medium | Low | Unique `client_event_id` | Idempotent processing |
| T11 | Cross-tenant data leak | Low | Critical | RLS on all tenant tables, tenant from JWT | CI test for policies, penetration test |
| T12 | OTP abuse and SMS cost attacks | Medium | Medium | Rate limits, CAPTCHA after thresholds | Provider spend caps and alerts |
| T13 | Stolen scanner device | Medium | Medium | Device binding, PIN lock, remote revoke, 24 h offline expiry | Alerts on unusual device activity |
| T14 | Withdrawal fraud (account takeover) | Low | High | OTP re-verification for withdrawals, new destination cooldown | Admin approval, velocity checks |
| T15 | SQL injection, XSS, CSRF | Low | High | Parameterized queries, output encoding, strict CSP, SameSite cookies or bearer tokens | Dependency scanning, WAF |

## 6. Anomaly detection rules (v1, rule-based)

Run by the worker every 5 minutes and nightly; alerts appear in the rest dashboard.

| Rule | Example threshold (configurable) |
|---|---|
| Grants per scanner per hour | > 3x the rest's trailing average |
| Cash-grant ratio per scanner | > 30 percentage points above the rest average |
| Same driver rewarded near a cooldown boundary repeatedly | >= 3 times in 7 days |
| Driver with many withdrawals after little activity | Withdrawal > 80% of lifetime earnings within 24 h of first reward |
| Flagged-event rate per device | > 5% of synced events |
| Manual adjustments | Any (always alerts the owner) |
| Offline duration | Device offline > 80% of its allowed window |

Later phases can add statistical baselines per rest and time of day.

## 7. Audit logging

- Every state-changing action writes `audit_logs` (actor, role, device, entity, before and after, IP, request id).
- Ledger entries carry `actor_member_id` and `device_id`.
- Audit rows are append-only (same DB privilege approach as the ledger) and shipped to a separate log store with longer retention.
- Support access to a tenant ("support mode") is time-boxed, read-only, requires a ticket reference and is visible to the rest owner.

## 8. Data protection

| Data class | Examples | Controls |
|---|---|---|
| Restricted | National ID, license number, withdrawal destination | Field-level encryption, access logged, never in logs |
| Confidential | Phone, name, plate, balances | TLS, RLS, role-based access, masked in logs |
| Internal | Catalog, prices, settings | Standard controls |

- TLS 1.2+ everywhere, HSTS, encrypted storage at rest (database, backups, object storage).
- Logs redact tokens, OTPs, phone numbers and PII by default.
- Backups are encrypted; restore access is restricted and audited.
- Data subject requests: export and deletion procedures documented in doc 09. Ledger records are retained but pseudonymized where law permits.
- A **legal review** of data protection, cross-border hosting and stored-value rules in the target market is required before launch (see doc 11, risk R1).

## 9. Secure development lifecycle

| Practice | Detail |
|---|---|
| Standard | OWASP ASVS Level 2 as the checklist |
| Code review | Mandatory for ledger, auth and RLS changes |
| Static and dependency scanning | CI: SAST, `npm audit`/OSV, secret scanning |
| Container scanning | Image scan on every build |
| Tests | Ledger property tests, RLS isolation tests, authorization tests per endpoint |
| Penetration test | Before pilot and before each major release |
| Secrets | Secret manager, rotated; no secrets in repo or images |
| Supply chain | Lockfiles, pinned versions, minimal base images, SBOM |
