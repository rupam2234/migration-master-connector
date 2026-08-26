# Migration Master – Reverse Migration Plan (WordPress → Shopify)

This document describes the plan for adding a **reverse migration channel** to the Shopify Connector: pushing content **from WordPress into a merchant's Shopify store**.

Where the existing flow _pulls_ data out of Shopify, this new flow lets the Migration Master SaaS securely **write** WordPress data — posts, pages, categories, products, orders, customers, media — back into Shopify.

---

# Goal

Provide a **secure, authenticated channel** between the Migration Master SaaS and this connector so that WordPress content can be imported into a Shopify store:

- The SaaS never holds Shopify credentials.
- The connector performs all Shopify writes server-side using OAuth tokens already stored in Prisma.
- Every request is signed, replay-protected, and rate-limited.
- Imports are **batch-driven, resumable, and idempotent** (safe to retry).

---

# Architecture

## High-Level Flow

```mermaid
flowchart TD
    A[WordPress Site] -->|fetch data| B[Migration Master SaaS]
    B -->|HMAC-signed HTTPS batches| C[Connector API /api/mm/v1]
    C -->|verify signature + load session| D[(Prisma / PostgreSQL)]
    C -->|GraphQL mutations| E[Shopify Admin GraphQL API]
    E --> F[Shopify Store]
    C -->|progress + errors| D
    B -->|poll job status| C
```

## ASCII Version

```
WordPress Store
      │  (SaaS fetches WP data — already built)
      ▼
Migration Master SaaS
      │  HTTPS + HMAC-SHA256 signed batches
      ▼
Migration Master Shopify Connector   ←── new reverse-migration layer
      │                                    (/api/mm/v1/*)
      ├──► Prisma DB (connections, jobs, mappings, logs)
      │
      └──► Shopify Admin GraphQL API (writes)
                 │
                 ▼
           Shopify Store
```

## Trust Model

```
┌─────────────────────┐         ┌─────────────────────────────────┐
│  Migration Master   │         │  Connector (this app)           │
│  SaaS               │         │                                 │
│                     │         │  knows: connectionId + secret   │
│  stores:            │ ──────► │  knows: shop OAuth access token │
│  - connectionId     │ signed  │  performs: all Shopify writes   │
│  - secret           │ requests│                                 │
│  - WP data          │         │  NEVER exposes Shopify tokens   │
└─────────────────────┘         └─────────────────────────────────┘
```

---

# Phase 1 — Secure Channel (Foundation)

## 1.1 New Prisma Models

Added to `prisma/schema.prisma` (schema `shopify`):

| Model             | Purpose                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `StoreConnection` | One per installed store. Public `connectionId`, encrypted `secret`, status, last-used timestamp                                                    |
| `ImportJob`       | One per import run. Resource type, status (`queued`/`running`/`paused`/`completed`/`failed`), cursor/checkpoint, processed/succeeded/failed counts |
| `ResourceMapping` | Idempotency layer: `(connectionId, resourceType, externalWpId) → shopifyGid` + checksum. Prevents duplicates on retries/incremental syncs          |
| `JobLog`          | Per-job structured logs and error payloads, surfaced to the SaaS                                                                                   |

## 1.2 Credential Lifecycle

```mermaid
sequenceDiagram
    participant M as Merchant
    participant C as Connector
    participant S as Migration Master SaaS

    M->>C: Installs app (OAuth)
    C->>C: Create StoreConnection<br/>generate connectionId + secret
    C-->>M: Show secret once (embedded UI)<br/>copy into MM dashboard
    S->>C: Signed API requests using credentials
    Note over S,C: Secret can be regenerated<br/>from embedded app settings
```

- On install/OAuth callback → auto-create `StoreConnection`.
- Secret is shown **once** and can be regenerated from the embedded app UI.
- Merchant pastes `{connectionId, secret}` into the "Connect Shopify" step of the SaaS dashboard.

## 1.3 Request Authentication Middleware

New file: `app/services/auth/verify-mm-request.server.ts`

Required headers on every SaaS request:

| Header               | Value                                                                             |
| -------------------- | --------------------------------------------------------------------------------- |
| `X-MM-Connection-Id` | Public connection identifier                                                      |
| `X-MM-Timestamp`     | Unix epoch seconds                                                                |
| `X-MM-Signature`     | `HMAC_SHA256(rawBody + "." + timestamp + "." + connectionId, secret)` hex-encoded |

Protections:

- **Constant-time** signature comparison.
- **Replay protection:** reject timestamps older than 5 minutes; optional nonce cache.
- **Rate limiting** per connection (in-memory LRU initially; revisit for multi-instance).
- Resolves connection → shop domain → `unauthenticated.admin(shop)` context.
- With `expiringOfflineAccessTokens: true`, the library refreshes expiring tokens automatically; if re-auth is truly required, respond `409 CONNECTION_REAUTH_REQUIRED` so the SaaS can prompt the merchant to reconnect.

Error responses are machine-readable JSON, e.g.:

```json
{ "error": { "code": "INVALID_SIGNATURE", "message": "..." } }
```

---

# Phase 2 — Import Infrastructure

## 2.1 API Contract

All endpoints live under `/api/mm/v1/`:

| Endpoint                | Method | Purpose                                                    |
| ----------------------- | ------ | ---------------------------------------------------------- |
| `/connection/status`    | GET    | Health check, granted scopes, token validity, shop info    |
| `/jobs`                 | POST   | Create an import job (resource type, expected total count) |
| `/jobs/:id`             | GET    | Progress, per-item errors, current cursor/checkpoint       |
| `/import/:resourceType` | POST   | Push one **batch** of items (10–25), each with its WP ID   |
| `/media/stage`          | POST   | Request staged upload targets for images/files             |

## 2.2 Batch-Driven Design (Serverless Constraint)

Deployed on Vercel — long-running imports are not possible. Therefore:

```mermaid
sequenceDiagram
    participant S as SaaS
    participant C as Connector
    participant SH as Shopify

    S->>C: POST /jobs (resourceType=products)
    C-->>S: jobId
    loop Until all batches sent
        S->>S: Fetch next N items from WordPress
        S->>C: POST /import/products (batch of 10–25)
        C->>SH: GraphQL mutations (per item)
        SH-->>C: per-item result
        C->>C: Record ResourceMapping + JobLog
        C-->>S: per-item success/failure array
    end
    S->>C: GET /jobs/:id (final status)
```

- The **SaaS drives the loop**: fetch from WP → POST batch → await results → repeat.
- Checkpoint is stored on `ImportJob`, so interrupted runs resume cleanly.
- Batch size 10–25 balances Vercel function timeouts against round-trip overhead.

## 2.3 Shared Import Engine

New directory: `app/services/import/`

- **Rate-limit handling:** parse GraphQL cost/`THROTTLED` extensions, retry with calculated backoff.
- **Per-item isolation:** one failing item never fails the whole batch; response carries item-level success/failure.
- **Mapping writes:** every created resource recorded in `ResourceMapping` with checksum for change detection.

---

# Phase 3 — Resource Writers

Recommended implementation order:

| #   | WP Source              | Shopify Target               | GraphQL Mutations                                            |
| --- | ---------------------- | ---------------------------- | ------------------------------------------------------------ |
| 1   | Products (WooCommerce) | Products + variants + images | `productSet`, `stagedUploadsCreate` + `fileCreate` for media |
| 2   | Pages                  | Online Store Pages           | `pageCreate`                                                 |
| 3   | Posts                  | Articles in a target Blog    | `articleCreate` (WP categories/tags → article tags)          |
| 4   | Categories             | Smart / Custom Collections   | `collectionCreate` (+ rules where sensible)                  |
| 5   | Customers              | Customers                    | `customerCreate`                                             |
| 6   | Orders                 | Draft orders                 | `draftOrderCreate` → `draftOrderComplete`                    |

## ⚠️ Orders Caveat

Shopify's Admin API does not support creating historical orders with original dates/payment gateways directly. The standard workaround is **draft orders marked complete**:

- Acceptable for record-keeping and analytics continuity.
- Backdating and gateway fidelity are limited.
- Ship last; set expectations with merchants up front.

## Content Fidelity Rules

- HTML body → appropriate rich-text/metafield representation.
- Image URLs rewritten: WP media → Shopify CDN files.
- Internal links remapped to new Shopify URLs.
- Slug redirects created via `redirectCreate` so old WP URLs don't 404.

---

# Phase 4 — Embedded App UI ("Reverse Sync" Section)

New routes alongside existing `/app` pages:

| Screen               | Contents                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| **Connection panel** | Connection ID display, secret reveal/regenerate, copy-paste setup instructions for the SaaS dashboard |
| **Jobs dashboard**   | Active/recent import jobs, live progress bars, error drill-down (reads `ImportJob` / `JobLog`)        |
| **Sync settings**    | Target blog selection, default collection mapping, redirect toggles                                   |

---

# Phase 5 — Hardening & Documentation

- Update scopes in `shopify.app.migration-master-connector.toml`: add `write_files`, `write_customers`, `write_draftorders` (as required by chosen mutations).
- ⚠️ **Protected Customer Data approval** required from Shopify before App Store distribution (already requesting `read_orders` / `read_customers`).
- Publish an **OpenAPI spec + integration guide** for the SaaS team: schemas, error codes, signing example (with test vectors).
- Structured logging throughout; optional webhook notification back to the SaaS when a job completes.
- Tests:
  - Auth middleware signature/replay vectors.
  - Mapper unit tests (WP → Shopify shapes).
  - One end-to-end smoke import per resource against a development store.

---

# End-to-End Sequence (Happy Path)

```mermaid
sequenceDiagram
    autonumber
    participant M as Merchant
    participant W as WordPress
    participant S as MM SaaS
    participant C as Connector
    participant SH as Shopify

    M->>C: Install app (OAuth)
    C-->>M: connectionId + secret (once)
    M->>S: Paste credentials in dashboard
    S->>W: Fetch posts/products/etc.
    S->>C: POST /jobs
    loop batches
        S->>C: POST /import/<resource> (signed)
        C->>SH: GraphQL mutations
        C-->>S: per-item results
    end
    S->>C: GET /jobs/:id
    C-->>S: completed + summary
    S-->>M: Migration report
```

---

# Key Decisions (Open)

| #   | Decision               | Options                                                             |
| --- | ---------------------- | ------------------------------------------------------------------- |
| 1   | Batch size / who loops | SaaS-driven batching (recommended) vs. connector-side queue workers |
| 2   | Orders in v1?          | Draft-order workaround vs. defer entirely                           |
| 3   | Secret storage         | Encrypt-at-rest with platform KMS/key vs. plain column for v1       |

---

# Implementation Status

> **Step 1 complete** (credential foundation — shared-database design):
>
> - ✅ **Key discovery:** the SaaS and this connector **share the same Neon database**. The SaaS-owned `migration_connections` table is directly readable by this app — no shadow tables or secret delivery needed.
> - **Single source of truth:** `migration_connections.destination_credentials` (JSONB) holds `{ "channelSecret": "mmsh_<256-bit>" }`. This connector only READS that column to verify HMAC-signed requests. The merchant never handles secrets.
> - `app/services/connection/connection.server.ts` — reads credentials by connection id / shop domain from `migration_connections`; flips `destination_status` PENDING → CONNECTED after OAuth.
> - `app/routes/auth.start.tsx` — validates `shop` + `connectionId` against the PENDING `migration_connections` row before sending the merchant through Shopify OAuth.
> - `app/routes/app.tsx` — marks matching PENDING rows CONNECTED when the embedded app loads post-OAuth.
> - `app/routes/app._index.tsx` — embedded UI shows channel status + Connection ID (no secret handling).
> - `shopify_connections` (outbound flow) remains **untouched**; no new tables created (`ensure-schema.server.ts` kept as extension point).
>
> **Step 1b complete** (auth middleware + status endpoint):
>
> - `app/services/auth/verify-mm-request.server.ts` — §1.3 middleware: constant-time HMAC-SHA256 comparison over `rawBody + "." + timestamp + "." + connectionId`, ±replay window (−5 min / +60 s skew), per-connection fixed-window rate limiting, machine-readable `{ error: { code, message } }` failures, injectable connection resolver for tests.
> - `app/routes/api.mm.v1.connection.status.tsx` — `GET /api/mm/v1/connection/status`: proves secret possession, reports channel state + Shopify session/token validity (`ACTIVE | REFRESHABLE | EXPIRED | MISSING`); never echoes the secret.
> - Vectors: `scripts/test-mm-auth.mjs` (esbuild-bundled, DB-free via injected resolver).
> - Activation hardening: the root embedded loader now consumes/clears the `mm_connect` cookie through RR7 `data()` response headers (a previous version stuffed the header into plain loader JSON, so it was never actually cleared); `app._index` additionally exposes a merchant-initiated **Activate import channel** POST action backed by `activateReverseChannelForShop(shop)` — a deterministic fallback when strict third-party-cookie browsers (Safari ITP) drop the intent cookie during OAuth. Exactly-one-PENDING guard prevents ambiguous multi-project shops from being flipped implicitly.
> - Dashboard-side hand-off detection ships in the SaaS repo: `dashboard/[projects]/wp-to-shopify` polls `/api/shopify/import-connection` every 5 s while the destination is pending and refetches on window focus / visibility, so merchants no longer need a manual reload after approving in Shopify.
>
> **SaaS-side change SHIPPED** (migration-master repo): `POST /api/wordpress/wp-settings/set` now mints `channelSecret` (`mmsh_` + 256-bit base64url, mirroring `generateChannelSecret`) at first insert of any `destination_platform='Shopify'` row, lazily backfills legacy rows on their next save, preserves existing values across re-saves, and rotates **only** when a caller explicitly supplies its own `destination_credentials.channelSecret`. Responses strip credential-shaped keys, so the dashboard never sees secrets. The seeded value referenced during end-to-end testing is therefore superseded — fresh projects self-provision.

# Milestone Checklist

- [x] Phase 1a — Credential storage & lifecycle (secret column, service, embedded UI panel)
- [x] Phase 1b — Auth middleware, `/connection/status`
- [ ] Phase 2 — Jobs API, batch import endpoint, shared engine (throttling, per-item isolation)
- [ ] Phase 3 — Writers: products → pages → articles → collections → customers → orders
- [ ] Phase 4 — Embedded UI: connection panel, jobs dashboard, sync settings
- [ ] Phase 5 — Scopes update, Protected Customer Data approval, OpenAPI docs, tests

---

# Related Documents

- `README.md` — project overview and outbound (Shopify → SaaS) flow
- Main Migration Master SaaS repository — maintained separately
