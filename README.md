# Bakry ERP API — Independent Cloudflare Worker Repository

This repository is the standalone deployment source for the Bakry ERP API Worker.
The main application repository (`bakry-erp/Bakry-erp`) remains the frontend and
GitHub Pages source. This repository is connected to the main application by
the API base URL configured in the frontend; it is not a second website.

## Cloudflare Workers Builds configuration

Connect this repository to the existing Cloudflare Worker `bakry-erp-api`.

- Production branch: `main`
- Root directory: `/` (repository root)
- Build command: `npm install`
- Deploy command: `npm run deploy:cloudflare`
- Preview command: `npm run dev:cloudflare`
- Include paths: `*`
- Exclude paths: leave empty (or retain Cloudflare's default ignored dependency/VCS paths)

Because this repository contains only backend runtime files and backend tests,
frontend, SQL-only and documentation-only commits in the main application
repository cannot trigger this Worker build.

## Required Cloudflare resources and runtime configuration

Preserve the existing Worker bindings and settings when reconnecting:

- Hyperdrive binding: `HYPERDRIVE`
- R2 binding: `BAKRY_BACKUPS`
- Existing Worker name and Hyperdrive ID in `wrangler.jsonc`

Configure runtime secrets/variables in Cloudflare Dashboard, not in Git:
`ADMIN_USERNAME`, `ADMIN_PASSWORD`, `JWT_SECRET`, `APP_ORIGIN`,
`BACKUP_ENCRYPTION_KEY` as applicable. Never commit real secrets or `.env`.

## Validation before switching frontend traffic

1. Run `npm test`.
2. Deploy this repository to the existing Worker only after reviewing Cloudflare
   build settings and preserving current production bindings/secrets.
3. Verify `/api/health/runtime-config` and `/api/health`.
4. Test owner login, user login, tenant/license flows, sync read/write/delete,
   and backup operations.
5. Only after all tests pass, update the frontend API base from the old Render
   URL to the Worker URL in the main repository.
6. Keep Render and the old frontend API URL available until acceptance testing
   is complete. Do not delete or disable them during migration.

## Repository relationship

- Main repository: `bakry-erp/Bakry-erp` — frontend, Pages, Neon SQL and app docs.
- This repository: `bakry-erp-api` — Worker runtime, Node bridge, backend modules,
  package manifest, Wrangler configuration and backend tests.
- Integration: HTTPS API requests from the frontend to the Worker URL, with
  the existing CORS allow-list maintained in `server.js`.

This archive is prepared for creating the new GitHub repository. It does not
create the repository, connect Cloudflare, deploy the Worker, change secrets,
or change the frontend API URL.

## Deployment trigger

Cloudflare deployment trigger
