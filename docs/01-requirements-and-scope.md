# 01. Requirements and Scope

## 1. Problem statement

Rest stops pay tips and give free food and water to drivers who stop. The manual process suffers from:

1. Payments made to the wrong person or in the wrong amount.
2. Drivers consuming more food and water than intended.
3. Staff intermediaries manipulating cash or goods.
4. No audit trail the owner can review.

**Goal:** a digital system where every reward and every redemption is recorded, attributable to a staff member and device, and enforceable by rules.

## 2. Goals and non-goals

| Goals | Non-goals (v1) |
|---|---|
| Replace manual tips and perks with points and cash balance | Card payments or general-purpose payments |
| Proof of presence via staff scan | GPS or hardware-based presence proof |
| Per-vehicle-class reward amounts, managed by the rest | Loyalty marketplace across different rests |
| Spend points or cash at the rest by QR | Platform holding or moving customer money |
| Cash withdrawal to a transfer method | Automated payout API integration (manual first) |
| Multi-tenant SaaS with subscription per rest | Driver-paid subscription |
| Works through internet outages (offline scanner) | Offline mode for the driver app's wallet changes |

## 3. Actors

| Actor | Description | Belongs to |
|---|---|---|
| Platform admin | Operates the platform, manages rests and subscriptions | Platform |
| Rest owner / admin | Configures prices and rewards, approves drivers and withdrawals, reads reports | One rest |
| Scanner (staff) | Scans QR, grants rewards, charges purchases | One rest |
| Driver | Registers, shows QR, spends and withdraws | One rest (v1) |
| Payout operator | Executes approved withdrawals (usually the rest admin) | One rest |

## 4. Business rules

| ID | Rule |
|---|---|
| BR-1 | **Condition A:** driver present at the rest, then driver receives **points**. |
| BR-2 | **Condition B:** driver present **and** vehicle carries passengers, then driver receives **points + cash balance**. |
| BR-3 | Presence is established only when a scanner at the rest scans the driver's valid QR. |
| BR-4 | Reward amounts (points, cash) depend on **vehicle class** and are configured per rest. |
| BR-5 | A driver can be rewarded **once per cooldown window** per rest (default 6 hours, configurable). |
| BR-6 | Every catalog item has a price in points, in cash, or both. Points pay only for items priced in points. |
| BR-7 | Withdrawal requires rest approval. The rest pays outside the platform in v1. |
| BR-8 | A driver belongs to exactly one rest (v1). Their wallet is per rest. |
| BR-9 | Only rests subscribe and pay. If the subscription is inactive, **granting and selling stop**. Drivers can still see balances and request withdrawals. |
| BR-10 | Every balance change is a ledger entry with actor, device and timestamp. Entries are never edited or deleted. |
| BR-11 | A driver account must be **verified** (license, plate, vehicle class) before the QR is usable. |

## 5. Functional requirements

### 5.1 Identity and onboarding
- FR-1: Driver registers under a rest (join code or rest QR) with phone + OTP.
- FR-2: Registration collects name, license number, license image, plate number, vehicle class.
- FR-3: Rest admin reviews and approves or rejects, with a reason on rejection.
- FR-4: Staff accounts are created by the rest admin and bound to specific devices.

### 5.2 Rewards
- FR-5: Scanner scans the driver QR; the app shows driver, vehicle class and eligibility.
- FR-6: Scanner chooses **no reward**, **points only**, or **points + cash** (passengers on board).
- FR-7: Amounts come from the rest's vehicle-class table and can be overridden only within configured bounds.
- FR-8: The system enforces cooldown, per-scanner daily caps and subscription status.

### 5.3 Wallet and purchases
- FR-9: Each driver has a points balance and a cash balance with full history.
- FR-10: Scanner builds an order from the catalog and charges points or cash by scanning the QR.
- FR-11: Driver confirms the charge on their phone (online mode).
- FR-12: Prices are managed by the rest admin.

### 5.4 Withdrawals
- FR-13: Driver requests a withdrawal (minimum configurable) to a transfer method; funds are held immediately.
- FR-14: Rest admin approves, pays externally, then marks paid with a reference; or rejects and funds return.

### 5.5 Offline
- FR-15: Scanner keeps operating without internet: verify QR, grant, and limited sales.
- FR-16: Events queue locally and sync automatically; failures are flagged for review.

### 5.6 Administration and reporting
- FR-17: Rest dashboard: issued vs spent points/cash, per-scanner activity, flagged events, pending approvals.
- FR-18: Platform console: rests, plans, subscription status, usage. No access to driver PII by default.

### 5.7 Notifications
- FR-19: Driver is notified of rewards, charges, withdrawal status. Staff are notified of sync results.

## 6. Non-functional requirements

| Area | Target |
|---|---|
| Availability | 99.9% monthly for scan, grant and sync endpoints |
| Latency | API p95 < 300 ms server-side; scan to confirmation < 2 s perceived on 4G |
| Offline | Scanner operates up to 24 h offline (configurable) |
| Integrity | Balances never negative; no lost accepted events; ledger sums reconcile to zero daily |
| Durability | RPO <= 5 min (point-in-time recovery); RTO <= 1 h |
| Security | OWASP ASVS Level 2 target; tenant isolation enforced in the database |
| Privacy | PII encrypted at application level; minimal data in QR |
| Usability | Arabic first, RTL, large touch targets, usable on low-end Android and slow networks |
| Observability | Every request traceable; every balance change auditable |
| Scalability | Built for 100 rests, designed to scale to 1,000+ (see doc 07) |

## 7. Out of scope for v1

- Custody of customer funds by the platform.
- Cross-rest driver identity and shared wallets.
- Automated payout through payment APIs.
- Native mobile apps (PWAs first).
- Hardware POS integration.

## 8. Open questions

| # | Question | Impact |
|---|---|---|
| Q1 | Subscription plans: single flat plan or tiers with limits (drivers, scanners)? | Billing model, `plans.limits` |
| Q2 | Will drivers later use several rests with one identity? | `rest_members` design (already supported) |
| Q3 | Who funds the cash balance and how is it reconciled with the rest's cash drawer? | Reporting, treasury workflow |
| Q4 | Which payout methods are required at launch? | Withdrawal flow, manual vs API |
| Q5 | Hosting region and data residency constraints? | Doc 08 |
| Q6 | Regulatory position of a stored cash balance in the target market | ADR-007, legal review |
| Q7 | Is plate-photo evidence required for cash grants? | Scanner UX, storage |

## 9. Assumptions

| # | Assumption | Validation |
|---|---|---|
| A1 | A busy rest handles roughly 500 driver stops per day and 1,000 purchases per day | Pilot data |
| A2 | Most scanners have stable internet but outages occur | Field test |
| A3 | Drivers own Android smartphones with a camera and a modern browser | Driver survey |
| A4 | Rests accept a manual payout process in v1 | Customer interview |
| A5 | One rest has 1 to 5 scanner devices | Customer interview |
