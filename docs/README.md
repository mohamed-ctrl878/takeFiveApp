# Rest Stop Driver Wallet & Rewards Platform: System Design

| | |
|---|---|
| **Status** | Draft v0.1 |
| **Date** | 2026-12-11 |
| **Scope** | Multi-tenant SaaS: wallet, points and rewards for drivers at highway rest stops |
| **Audience** | Engineering, product owner, operations |

## 1. What this system is

Highway rest stops pay a tip to drivers who stop, and give perks (free food and water). Today this is handled by hand, which causes fraud, over-giving and middleman manipulation.

This platform replaces the manual process with a **traceable digital ledger**:

- A **driver** has an account and a rotating **QR code** on their phone.
- A **scanner** (rest staff) scans the QR at the rest. Presence at the rest is proven by the scan itself.
- The scan grants **points** (driver present) or **points + cash balance** (driver present with passengers). Amounts depend on the vehicle class.
- Points and cash are **spent** in the rest (restaurant, café, supermarket) by scanning the same QR, and cash can be **withdrawn**.
- The **rest** is the customer: it subscribes to the platform. Drivers belong to a rest and never pay.
- The **platform owner** manages rests and subscriptions.

## 2. Document map

| # | Document | Answers |
|---|---|---|
| 01 | [Requirements and scope](01-requirements-and-scope.md) | What are we building, for whom, under which rules? |
| 02 | [Architecture](02-architecture.md) | Which components, boundaries and technologies? |
| 03 | [Data model](03-data-model.md) | Tables, ledger design, invariants, tenant isolation |
| 04 | [API and core flows](04-api-and-flows.md) | Endpoints, sequence diagrams, state machines |
| 05 | [Security and fraud](05-security-and-fraud.md) | QR protocol, threat model, anti-fraud controls |
| 06 | [Offline mode and sync](06-offline-sync.md) | How the scanner works without internet and reconciles later |
| 07 | [Scalability and capacity](07-scalability-and-capacity.md) | Load model, bottlenecks, scaling phases and triggers |
| 08 | [Infrastructure and services](08-infrastructure-and-services.md) | Environments, topology, CI/CD, observability, cost |
| 09 | [Operations](09-operations.md) | SLOs, alerts, runbooks, backups, tenant lifecycle |
| 10 | [Decision log (ADRs)](10-decision-log.md) | Why each major choice was made |
| 11 | [Roadmap, testing, risks](11-roadmap-testing-risks.md) | Delivery plan, test strategy, open risks |
| 13 | [CI/CD](13-ci-cd.md) | How is every change tested and deployed? |

## 3. System at a glance

```mermaid
flowchart LR
  subgraph Clients
    D["Driver PWA<br/>rotating QR, wallet"]
    S["Scanner PWA<br/>scan, reward, sell, offline queue"]
    A["Rest Admin Console<br/>prices, approvals, reports"]
    P["Platform Console<br/>rests, subscriptions"]
  end
  API["Backend API<br/>modular monolith"]
  W["Worker + Scheduler<br/>jobs, reconciliation"]
  DB[("PostgreSQL<br/>ledger + RLS")]
  OBJ[("Object storage<br/>license images")]
  EXT["External<br/>OTP, push, payout rails"]
  D --> API
  S --> API
  A --> API
  P --> API
  API --> DB
  API --> OBJ
  W --> DB
  W --> EXT
  API --> EXT
```

## 4. Key decisions (summary)

| Topic | Decision | Detail |
|---|---|---|
| Style | Modular monolith + worker, not microservices | ADR-001 |
| Data | PostgreSQL, **double-entry ledger**, integer minor units | ADR-002, ADR-008 |
| Tenancy | Shared schema, `rest_id` on every row, **Row-Level Security** | ADR-003 |
| Clients | PWAs (installable, camera, offline) | ADR-004 |
| QR | Short-lived, **signed by a key on the driver's phone** | ADR-005 |
| Offline | Offline-first scanner, server **re-validates** every event | ADR-006 |
| Money | Platform does **not** custody funds; the rest pays out | ADR-007 |
| Scale | Single region, vertical first, shard by `rest_id` only when triggers hit | doc 07 |

## 5. Glossary

| Term | Meaning |
|---|---|
| Rest | The rest stop business. The tenant and the paying customer. |
| Driver | End user who stops at a rest. Belongs to exactly one rest (v1). |
| Scanner | A staff account/device that scans driver QR codes. |
| Vehicle class | Small car, minibus, bus, etc. Determines reward amounts. |
| Points | Non-cash balance, spent on food and water. |
| Cash balance | Real-money balance (EGP), spendable or withdrawable. |
| Ledger | Append-only record of every balance change. The source of truth. |
| Cooldown | Minimum time between two rewards to the same driver at the same rest. |
| Event | An action recorded by a scanner (possibly offline) and later synced. |
| Flagged event | A synced event that failed server validation and needs admin review. |

## 6. Assumptions

All numbers (volumes, costs, targets) are planning assumptions to be validated with a pilot. They are listed in [01](01-requirements-and-scope.md#9-assumptions) and [07](07-scalability-and-capacity.md#2-load-model).

## 7. Rendering

Diagrams use [Mermaid](https://mermaid.js.org/). They render natively on GitHub, GitLab, VS Code (Markdown Preview Mermaid Support), Notion and Obsidian.

## 8. Changelog

| Version | Date | Change |
|---|---|---|
| 0.1 | 2026-12-11 | Initial design package |
