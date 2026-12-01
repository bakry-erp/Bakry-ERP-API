# Bakry ERP API — Independent Cloudflare Worker Repository

This repository contains the backend runtime for Bakry ERP V9.3.17. The frontend remains in `bakry-erp/Bakry-erp` and is served by GitHub Pages.

## Cloudflare Workers Builds

Connect this repository to the existing Worker `bakry-erp-api`:

- Production branch: `main`
- Root directory: `/` (repository root)
- Build command: `npm install`
- Deploy command: `npm run deploy:cloudflare`
- Preview command: `npm run dev:cloudflare`
- Node.js: 20 or newer

A commit to `main` can deploy directly to the connected production Worker. Do not push a deployment until Neon/Hyperdrive, Production secrets, the subscription schema, and a recoverable backup have been verified.

## Runtime bindings

- `HYPERDRIVE`: Cloudflare Hyperdrive configuration connected to the intended Neon PostgreSQL database.
- `BAKRY_BACKUPS`: private R2 bucket binding named `bakry-erp-backups`.
- Secrets/Variables: `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `JWT_SECRET`, `APP_ORIGIN`; `BACKUP_ENCRYPTION_KEY` must remain consistent with any previously encrypted backup settings.

Never commit `.env`, database URLs, passwords, JWT secrets, or R2 credentials. The `.env.example` file is only for local Node development; production Workers use Hyperdrive, not `DATABASE_URL`.

## Current Worker URL

Keep the existing account subdomain and Worker URL unchanged: `https://bakry-erp-api.cinajone222.workers.dev`. Do not change the Cloudflare account subdomain or replace this hostname with a guessed address; the frontend and diagnostics already use the current URL.

## Test commands

```bash
npm install
npm test
```

`npm test` runs the standalone API contract, auth-token, CORS, subscription-domain, Cloudflare Worker configuration, and storage-service tests. In the combined project archive (where the frontend files are alongside this directory), run `npm run test:combined` for the full cross-repository regression suite.

## Safe cutover

The frontend now uses Cloudflare Worker as its primary API. Keep Render available as a manual rollback only; never write automatically to both services. After deployment, verify `/api/health/runtime-config`, `/api/health` (`database: connected`, `subscriptions_schema_ready: true`, `api_version: 9.3.17`), `/api/auth/owner-login-status`, owner login, first-tenant provisioning, tenant login, data import, sync read/write/delete, installment/payment workflows, and private R2 backup upload. Do not disable Render until the full acceptance checklist has passed.

See [`CLOUDFLARE_DEPLOYMENT_AR.md`](./CLOUDFLARE_DEPLOYMENT_AR.md) for the full deployment and acceptance checklist.

## V9.3.17 modular authentication and frontend layout
The system-owner console uses the dedicated owner login route and `bakry_owner_token`; the tenant app uses `/api/auth/tenant-login` and `bakry_tenant_token`. The owner username is presented as fixed `admin` to avoid browser autofill collisions with tenant users. API endpoints are internal configuration in `js/core/api-config.js`, not editable login fields. Frontend behavior is split across `js/core/`, `js/data/`, `js/ui/`, and `js/owner/`; `js/app.js` and `js/db.js` remain small compatibility entry points. Initial Neon tenant provisioning creates a new tenant password selected by the owner; it does not migrate a password hash from Render.


### V9.3.19 database migration
Run `migrations/002_v9_3_19_trial_refresh.sql` once against Neon after taking a backup. It adds the two-day trial duration, tenant refresh sessions, and the incremental sync cursor index. It does not delete application records.
