# Migration Master Connector — Reverse Migration API

`https://shopify.migrationmaster.online/api/mm/v1/*`

Secure, HMAC-signed channel for the Migration Master SaaS to push WordPress content
into a merchant's Shopify store. Every request is signed, replay-protected, and
rate-limited per connection.

## 1. Authentication (§1.3 of REVERSE_MIGRATION_PLAN.md)

Every request to `/api/mm/v1/*` must carry three headers:

| Header | Value |
|--------|-------|
| `X-MM-Connection-Id` | Public connection identifier (UUID) |
| `X-MM-Timestamp` | Unix epoch seconds |
| `X-MM-Signature` | `hex(HMAC_SHA256(rawBody + "." + timestamp + "." + connectionId, channelSecret))` |

For `GET`/`HEAD` requests, `rawBody` is `""`. For `POST`, it is the raw request body bytes
(not re-serialized JSON — the signature binds the exact bytes sent).

### Signature example

```ts
import crypto from "node:crypto";

const body = JSON.stringify({ resource: "pages", items: [...] });
const timestamp = Math.floor(Date.now() / 1000).toString();
const signature = crypto
  .createHmac("sha256", channelSecret)
  .update(`${body}.${timestamp}.${connectionId}`)
  .digest("hex");
```

### Protections

- **Constant-time** signature comparison
- **Replay window:** timestamps older than 5 minutes (or >60s in the future) are rejected
- **Rate limiting:** 180 requests per 60s window per connection
- **Channel state:** connection must exist, have a provisioned secret, and be `CONNECTED`

### Error responses

All failures return machine-readable JSON:

```json
{ "error": { "code": "INVALID_SIGNATURE", "message": "Signature mismatch" } }
```

| Code | HTTP | Meaning |
|------|------|---------|
| `MISSING_HEADER` | 400 | Required auth headers absent |
| `BAD_CONNECTION_ID` | 400 | Connection id is not a UUID |
| `TIMESTAMP_OUT_OF_RANGE` | 401 | Timestamp malformed or outside replay window |
| `INVALID_SIGNATURE` | 401 | HMAC signature mismatch |
| `RATE_LIMITED` | 429 | Too many requests for this connection |
| `CONNECTION_NOT_FOUND` | 404 | No Shopify destination for this connection id |
| `CHANNEL_NOT_PROVISIONED` | 409 | Channel secret not yet provisioned by the SaaS |
| `CHANNEL_NOT_CONNECTED` | 403 | Merchant has not completed Shopify connect flow |
| `INTERNAL_ERROR` | 500 | Unexpected verifier failure |

## 2. Endpoints

All paths are under `/api/mm/v1/`.

### 2.1 `GET /connection/status`

Health check. Proves secret possession and reports channel state.

**Response:**
```json
{
  "status": "CONNECTED",
  "shopDomain": "myshop.myshopify.com",
  "shopifySession": "ACTIVE"
}
```

`shopifySession` is one of `ACTIVE | REFRESHABLE | EXPIRED | MISSING`. The secret is never echoed.

### 2.2 `POST /jobs`

Create an import job. The SaaS drives the loop: fetch from WordPress → POST batches → poll status.

**Request:**
```json
{
  "resource": "products",
  "items": [
    { "externalId": "wp-123", "payload": { "title": "...", ... } }
  ]
}
```

- `resource`: one of `products`, `pages`, `articles`, `collections`, `customers`, `coupons`, `orders`
- `items`: 1–25 items per batch

**Response (201):**
```json
{ "job": { "id": "...", "status": "QUEUED", "totalItems": 1, ... } }
```

### 2.3 `GET /jobs?jobId=...`

Get job progress, per-item errors, and current cursor/checkpoint.

**Response:**
```json
{ "job": { "id": "...", "status": "RUNNING", "processed": 5, "totalItems": 25, "succeeded": 5, "failed": 0 } }
```

### 2.4 `POST /imports/:jobId/start`

Process one bounded slice of the job (serverless-safe — never runs the whole job in one request). Returns the job with updated progress.

**Response:**
```json
{ "job": { "id": "...", "status": "RUNNING", "processed": 10, "totalItems": 25, "succeeded": 9, "failed": 1 } }
```

The endpoint admits only one active tick per import job and also enforces shared
global, project-connection, and Shopify-store limits. When capacity is full, it
returns temporary backpressure before processing any item:

```http
HTTP/1.1 503 Service Unavailable
Retry-After: 1
```

```json
{
  "error": {
    "code": "CAPACITY_EXCEEDED",
    "message": "Migration capacity is busy; retry shortly"
  }
}
```

The caller should preserve the 503 status and retry after the indicated delay.
A 503 is not an import-item failure and does not change the job's durable state.

## 3. Resource writers (§Phase 3)

| Resource | Shopify target | GraphQL mutation | New scope? |
|----------|---------------|------------------|------------|
| Products | Products + variants + images | `productSet`, `stagedUploadsCreate` + `fileCreate` | — (reference pipeline) |
| Pages | Online Store Pages | `pageCreate` / `pageUpdate` | no (`write_content`) |
| Articles (posts) | Articles in a blog | `articleCreate` / `articleUpdate` | no (`write_content`) |
| Collections (categories) | Smart/Custom Collections | `collectionCreate` / `collectionUpdate` | no (`write_products`) |
| Customers | Customers | `customerCreate` | yes (`write_customers`) |
| Coupons | Discount codes | `discountCodeBasicCreate` | yes (`write_discounts`) |
| Orders | Draft orders | `draftOrderCreate` → `draftOrderComplete` | yes (`write_draft_orders`) |
| URL redirects | Online Store URL redirects | `urlRedirectCreate` / `urlRedirectUpdate` | yes (`write_online_store_navigation`) |

Two scope details that are easy to get wrong:

- **Collections need `write_products`, not `write_content`.** Shopify rejects
  `collectionCreate` / `collectionUpdate` without `write_products`.
- **The scope is `write_draft_orders`, not `write_draftorders`.** Shopify's
  configuration validation rejects the latter outright:
  `"scopes: These scopes are invalid - [write_draftorders]"`.

Posts require a `blogId` (merchant-configured — no safe default). Customers and orders
require Shopify Protected Customer Data approval before App Store distribution.

The full requested scope list lives in `app/scopes.server.ts` (`REQUIRED_SCOPES`),
which is the single source of truth shared by the OAuth request, the app
configuration toml and the connection status endpoint. `npm run verify:scopes`
fails if the toml and the code disagree.

## 4. End-to-end sequence

```
Merchant installs connector → connectionId + secret shown once
Merchant pastes credentials into MM SaaS dashboard
SaaS fetches WordPress data → POST /jobs
loop:
  SaaS → POST /imports/:resource (signed batch of 10–25)
  Connector → Shopify GraphQL mutations → per-item results
  SaaS → GET /jobs?jobId=... (poll until terminal)
SaaS → migration report to merchant
```

## 5. Idempotency

Every created Shopify resource is recorded in a mapping table:
`(connectionId, resourceType, externalWpId) → shopifyGid` + checksum.

Re-importing the same WordPress record updates the existing Shopify object rather than
duplicating it. A merchant-deleted Shopify object is detected on the next resolve and
re-created.

## 6. Rate limits & batching

- Batch size: 10–25 items per `/imports` request (tuned for Vercel function timeouts)
- Rate limit: 180 requests per 60s per connection
- The SaaS drives the loop and checkpoints progress on `ImportJob`, so interrupted runs
  resume cleanly.

## Related documents

- `REVERSE_MIGRATION_PLAN.md` — full 5-phase plan
- Migration Master SaaS repository: `docs/architecture/system-design/WordPress to Shopify Migration System Design.md` — overall architecture
- `scripts/test-mm-auth.mjs` — auth middleware test vectors (run with `node scripts/test-mm-auth.mjs`)

