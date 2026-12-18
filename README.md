# Migration Master – Shopify Connector

A Shopify application that connects Shopify stores to **Migration Master**, allowing merchants to securely authorize access to their store and synchronize content such as products, pages, blogs, articles, files, and other supported resources.

This app is built with:

- Shopify CLI
- React Router
- TypeScript
- Shopify Admin GraphQL API
- Prisma
- Vercel (Production)

---

# Purpose

This application acts as the Shopify integration layer for Migration Master.

After a merchant installs the app and grants permission, Migration Master can securely access Shopify data to power migrations and synchronization workflows.

Current supported resources include:

- Products
- Collections
- Pages
- Blogs
- Articles
- Files / Images

Additional resources will be added over time.

---

# Architecture

```
Merchant
    │
    ▼
Migration Master Dashboard
    │
    ▼
Connect Shopify
    │
    ▼
Shopify OAuth
    │
    ▼
Migration Master Shopify Connector
    │
    ▼
Shopify Admin GraphQL API
    │
    ▼
Migration Master
```

The Shopify connector is maintained as a standalone application and deployed separately from the main Migration Master SaaS.

---

# Technology Stack

- React Router
- TypeScript
- Shopify CLI
- Shopify Admin GraphQL API
- Prisma
- SQLite (development)
- PostgreSQL (production)
- Vercel

---

# Requirements

Before running the project, install:

- Node.js 20+
- npm
- Shopify CLI
- Shopify Partner Account
- Shopify Development Store

---

# Installation

Clone the repository:

```bash
git clone https://github.com/<your-org>/migration-master-shopify.git
cd migration-master-shopify
```

Install dependencies:

```bash
npm install
```

Create your environment file:

```bash
cp .env.example .env
```

Configure your Shopify credentials.

For shared import-tick capacity across connector instances, configure Upstash
Redis with either `KV_REST_API_URL` and `KV_REST_API_TOKEN` or
`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. These credentials stay
server-side. Without them, the connector uses conservative per-instance
emergency limits; it does not fail open to unlimited imports.

Run the standalone limiter test with:

```bash
npm run test:capacity
```

---

# Local Development

Start the development server:

```bash
shopify app dev
```

The Shopify CLI will:

- Start the development server
- Create a secure tunnel
- Synchronize your app configuration
- Install the app into your development store (if necessary)

Useful shortcuts:

| Key   | Action              |
| ----- | ------------------- |
| **P** | Open App Preview    |
| **G** | Open Admin GraphiQL |
| **Q** | Quit                |

---

# GraphQL Development

Once the app is installed, open GraphiQL using:

```
G
```

Example query:

```graphql
query {
  shop {
    name
    myshopifyDomain
  }
}
```

---

# Access Scopes

The requested scopes live in [`app/scopes.server.ts`](app/scopes.server.ts)
(`REQUIRED_SCOPES`), which is the single source of truth. The same list appears
in the app configuration toml, and `npm run verify:scopes` fails if the two
drift apart.

```
read_products              write_products
read_content               write_content
read_files
read_orders                write_draft_orders
read_customers             write_customers
read_product_reviews
read_discounts             write_discounts
read_locations
                            write_online_store_navigation
```

What they allow the application to do:

- **Products, variants and collections** — `write_products`. Collections need
  `write_products`, not `write_content`: Shopify rejects `collectionCreate`
  without it.
- **Pages, blogs and articles** — `write_content`
- **Files and media** — `read_files`
- **Orders** — `read_orders` for reads, `write_draft_orders` for the
  `draftOrderCreate` / `draftOrderComplete` pair
- **Customers** — `write_customers` (Protected Customer Data approval is
  required before App Store distribution)
- **Coupons** — `write_discounts`
- **Inventory locations** — `read_locations`
- **Product reviews** — `read_product_reviews`
- **URL redirects** — `write_online_store_navigation`

Two notes that are easy to get wrong:

- The scope is `write_draft_orders`, **not** `write_draftorders`. Shopify's
  configuration validation rejects the latter outright.
- Shopify grants read access alongside write access to the same resource, so a
  store holding `write_products` can read products even though `read_products`
  does not appear in its granted scope list. `app/scopes.server.ts` accounts for
  this so the dashboard does not ask a store to re-authorise for permissions it
  already has.

Adding or removing a scope invalidates the existing merchant grants for it, so
the stores already connected will need to re-authorise. The dashboard shows a
**Reconnect** prompt when that happens.

---

# Webhooks

Current subscriptions:

- `app/uninstalled`

Future subscriptions:

- `products/update`
- `pages/update`
- `collections/update`
- `files/update`

---

# Deployment

Production hosting is provided through Vercel.

Production URL:

```
https://shopify.migrationmaster.online
```

Deploy:

```bash
npm run build
shopify app deploy
```

After deployment, Shopify synchronizes the latest application configuration.

---

# Development Workflow

Typical workflow:

```bash
git pull
npm install
shopify app dev
```

When changes are ready:

```bash
git add .
git commit -m "Describe your changes"
git push
```

Deploy production:

```bash
npm run build
shopify app deploy
```

---

# Project Structure

```
app/
│
├── routes/
│
├── services/
│
├── models/
│
├── shopify.server.ts
│
└── db.server.ts

prisma/

shopify.app.toml

package.json
```

---

# Related Projects

This repository contains only the Shopify connector.

The main Migration Master SaaS is maintained separately.

```
Migration Master SaaS
        │
        ▼
Migration Master Shopify Connector
        │
        ▼
Shopify Admin API
```

---

# Roadmap

- Shopify OAuth integration
- Store connection management
- Product synchronization
- Content migration
- Blog migration
- Media migration
- Incremental synchronization
- Webhook-driven updates
- Multi-store support

---

# License

Private repository.

Copyright © Migration Master. All rights reserved.
