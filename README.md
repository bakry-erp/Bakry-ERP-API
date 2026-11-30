# Bakry ERP API — Independent Cloudflare Worker Repository

This repository contains the backend runtime for Bakry ERP V9.3.11. The frontend remains in `bakry-erp/Bakry-erp` and is served by GitHub Pages.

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

## Remove the personal workers.dev account name

The Worker name is `bakry-erp-api`; the second part of a `workers.dev` URL is the account-level subdomain. Change it from Cloudflare Dashboard → Workers & Pages → Change next to Your subdomain. Use an available professional name such as `bakry-erp`. This affects the `workers.dev` hostnames for Workers in the same account, so review other Workers and update their consumers before saving.

The expected API form after the account subdomain is changed is `https://bakry-erp-api.<new-account-subdomain>.workers.dev`. The exact hostname is not guessed or hard-coded until Cloudflare confirms the account subdomain.

## Test commands

```bash
npm install
npm test
```

`npm test` runs the standalone API contract, auth-token, CORS, subscription-domain, Cloudflare Worker configuration, and storage-service tests. In the combined project archive (where the frontend files are alongside this directory), run `npm run test:combined` for the full cross-repository regression suite.

## Safe cutover

Keep the frontend pointed at the current Render URL until all of these pass on the new Worker: `/api/health/runtime-config`, `/api/health` (`database: connected`, `subscriptions_schema_ready: true`, `api_version: 9.3.11`), `/api/auth/owner-login-status`, owner login, activation-code creation, activation on a test tenant, tenant/license flows, sync read/write/delete, installment and payment workflows, and private R2 backup upload. Only then update the frontend API base. Keep Render available throughout acceptance testing.

See [`CLOUDFLARE_DEPLOYMENT_AR.md`](./CLOUDFLARE_DEPLOYMENT_AR.md) for the full deployment and acceptance checklist.
