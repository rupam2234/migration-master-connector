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

Current permissions:

```
read_content
read_products
read_files
```

These scopes allow the application to read:

- Products
- Pages
- Blogs
- Articles
- Files

Additional scopes will be introduced only when required.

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
