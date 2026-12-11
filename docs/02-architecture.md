# 02. Architecture

## 1. Architectural style

**Modular monolith + background worker**, deployed as the same codebase in two process types (`api`, `worker`).

Why not microservices: the team is small, the domain is tightly consistent (the ledger must be transactionally consistent with rewards, orders and withdrawals), and the projected load (see doc 07) fits comfortably on one PostgreSQL primary. Strict module boundaries keep the option to extract services later (ADR-001).

## 2. System context (C4 level 1)

```mermaid
flowchart TB
  driver(["Driver"])
  staff(["Rest staff (scanner)"])
  admin(["Rest admin"])
  owner(["Platform admin"])
  sys["Wallet and Rewards Platform"]
  otp["OTP provider<br/>SMS / WhatsApp"]
  push["Web push / FCM"]
  payout["Payout rails<br/>transfer apps, executed by the rest"]
  billing["Subscription payment<br/>manual first, gateway later"]
  driver -->|"shows QR, spends, withdraws"| sys
  staff -->|"scans, rewards, sells"| sys
  admin -->|"configures, approves, reports"| sys
  owner -->|"manages rests and plans"| sys
  sys --> otp
  sys --> push
  admin -.->|"pays approved withdrawals"| payout
  owner -.->|"collects subscription"| billing
```

## 3. Containers (C4 level 2)

```mermaid
flowchart TB
  subgraph Edge
    CDN["CDN / WAF / TLS"]
  end
  subgraph Clients["Client apps (PWA)"]
    DR["web-driver"]
    SC["web-scanner<br/>IndexedDB queue, service worker"]
    AD["web-admin<br/>rest + platform consoles"]
  end
  subgraph Backend
    API["api<br/>Express + TypeScript<br/>stateless"]
    WK["worker<br/>jobs + scheduler"]
    WS["realtime gateway<br/>Socket.io, in api process"]
  end
  subgraph Data
    PG[("PostgreSQL<br/>primary")]
    RD[("Redis<br/>rate limit, cache, pub/sub")]
    OS[("Object storage<br/>private bucket")]
  end
  CDN --> DR
  CDN --> SC
  CDN --> AD
  DR --> API
  SC --> API
  AD --> API
  DR <--> WS
  SC <--> WS
  API --> PG
  API --> RD
  API --> OS
  WK --> PG
  WK --> RD
  WS --> RD
```

## 4. Modules and boundaries

Each module owns its tables and exposes a TypeScript interface. Other modules never read its tables directly. Cross-module side effects use the **transactional outbox**.

| Module | Responsibility | Owns |
|---|---|---|
| `identity` | Users, OTP login, sessions, device keys | `users`, `driver_devices`, `sessions` |
| `tenancy` | Rests, memberships, roles, settings | `rests`, `rest_members` |
| `subscriptions` | Plans, subscription state, gating decisions | `plans`, `subscriptions`, `subscription_payments` |
| `drivers` | Profiles, verification workflow, vehicle classes | `driver_profiles`, `vehicle_classes` |
| `rewards` | Visit recording, cooldown, caps, reward calculation | `visits`, `reward_rules` |
| `ledger` | Wallets, double-entry postings, balances | `wallets`, `ledger_transactions`, `ledger_entries` |
| `catalog` | Items, prices, orders, order confirmation | `catalog_items`, `orders`, `order_items` |
| `withdrawals` | Request, approve, pay, reject | `withdrawals` |
| `sync` | Bootstrap bundles, batch upload, flagged events | `flagged_events`, `sync_cursors` |
| `audit` | Immutable audit log | `audit_logs` |
| `notifications` | Push, SMS/WhatsApp, templates | `notification_log`, `outbox_events` |
| `reporting` | Rollups and dashboards | `daily_rest_summary` (read models) |

**Dependency rule:** `rewards`, `catalog`, `withdrawals` depend on `ledger`; `ledger` depends on nothing but `tenancy`. Everything depends on `identity`/`tenancy` for the request context. Enforce with an import-boundary lint rule (e.g. `eslint-plugin-boundaries` or `dependency-cruiser`).

## 5. Multi-tenancy model

- **Shared database, shared schema.** Every tenant-owned row carries `rest_id`.
- The API derives `rest_id` from the **JWT membership**, never from request input.
- For each request the data layer opens a transaction and runs `SET LOCAL app.rest_id = '<uuid>'`. **Row-Level Security** policies filter on it (details in doc 03).
- The application database role has no `BYPASSRLS`. Platform console queries use a separate role that can read aggregates only.

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant M as Auth middleware
  participant D as DB
  C->>A: Request + Bearer JWT
  A->>M: Verify signature, expiry
  M->>M: Resolve membership, role, rest_id
  M->>A: Tenant context
  A->>D: BEGIN; SET LOCAL app.rest_id
  A->>D: Queries (RLS filters rows)
  D-->>A: Rows for this rest only
  A->>D: COMMIT
  A-->>C: Response
```

## 6. Technology choices

| Layer | Choice | Rationale | Alternatives considered |
|---|---|---|---|
| Language | TypeScript (Node.js LTS) | Single language across stack; team skills | Go, Python |
| API | Express (or Fastify), `zod` validation, OpenAPI generated | Familiar, large ecosystem | NestJS (more structure, heavier) |
| DB access | SQL-first query builder (Kysely or Knex) with explicit transactions | Ledger needs precise SQL, `SET LOCAL`, row locking | Prisma (awkward with RLS and locking) |
| Database | PostgreSQL 16 | ACID, RLS, partitioning, JSONB | MySQL (no native RLS) |
| Jobs | `pg-boss` first, BullMQ + Redis later | No extra infra at MVP | SQS, RabbitMQ |
| Realtime | Socket.io (+ Redis adapter when multi-instance) | Purchase confirmation, balance push | SSE, polling |
| Cache / limits | Redis | Rate limiting, bootstrap cache, pub/sub | In-memory (not multi-instance safe) |
| Files | S3-compatible object storage, presigned URLs | Keeps images off the API | Local disk |
| Clients | React + Vite PWAs, Workbox service worker, IndexedDB (Dexie) | Offline, camera (BarcodeDetector / `zxing`) | React Native (later if needed) |
| Crypto | WebCrypto ECDSA P-256 on devices; `jose` on server | Broad browser support | Ed25519 (patchy older support) |
| Observability | OpenTelemetry, Pino, Prometheus/Grafana or hosted equivalent, Sentry | Vendor-neutral | Vendor agents |

Strapi is not used for the core. It can serve CMS-like content later, but the ledger, RLS and offline sync need a custom backend.

## 7. Repository layout (pnpm monorepo)

```text
/apps
  /api                # Express app, HTTP + WebSocket
  /worker             # job handlers, scheduler
  /web-driver         # PWA
  /web-scanner        # PWA with offline queue
  /web-admin          # rest + platform consoles
/packages
  /domain             # pure business rules (rewards, cooldown, pricing), no I/O
  /ledger             # posting engine, invariants
  /api-contract       # zod schemas + generated OpenAPI + typed client
  /qr-protocol        # sign/verify shared by driver and scanner
  /ui                 # shared components, RTL theme
/infra                # Dockerfiles, compose, IaC
/docs                 # this design package
```

`packages/domain` and `packages/qr-protocol` are shared by clients and server so the offline scanner and the server apply the same rules.

## 8. Cross-cutting concerns

| Concern | Approach |
|---|---|
| Idempotency | `Idempotency-Key` header and `client_event_id`; unique constraints in DB |
| Time | Store UTC `timestamptz`; display `Africa/Cairo`; server clock is authoritative for `recorded_at`, client clock only for `occurred_at` (validated) |
| Money | Integer minor units (piasters); points are integers |
| Errors | RFC 7807 `application/problem+json` with stable `code` |
| Config | 12-factor env vars; secrets from a secret manager |
| i18n | Arabic and English message catalogs, RTL layout first |
| Feature flags | Per-rest flags in `rests.settings` (e.g. require plate photo) |
| Reliability | Transactional outbox, retries with backoff, dead-letter queue |
