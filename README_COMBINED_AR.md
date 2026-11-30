# Bakry ERP V9.3.11 — Combined Delivery Package

This ZIP contains TWO separate Git repositories in one delivery archive.
They are grouped together for handoff and clarity, but MUST remain separate
GitHub repositories when uploaded.

## 1) Main application repository
Folder: `main-repository/`

Upload the CONTENTS of this folder to the existing GitHub repository:
`bakry-erp/Bakry-erp`

Contains:
- Frontend HTML/CSS/JavaScript
- GitHub Pages site
- Main application assets and modules
- `database/neon/` SQL preparation and notes
- Existing `backend/` folder from the supplied full project (kept intact as part
  of the historical/current project package; do not connect this main repo to
  the Cloudflare Worker build).

## 2) Independent API repository
Folder: `independent-api-repository/`

Create/use a separate GitHub repository named:
`bakry-erp-api`

Upload the CONTENTS of this folder to that repository's root (not the folder
itself). Connect Cloudflare Worker `bakry-erp-api` to this independent repo.

Contains:
- `server.js`
- `cloudflare-worker.js`
- `wrangler.jsonc`
- `package.json`
- backend modules such as `auth-token.js`, `domain.js`, `storage-services.js`
- backend tests
- backend SQL schema files
- deployment documentation

## Critical separation rule

Do NOT upload the entire outer ZIP or both folders into one GitHub repository.
The point of this architecture is:
- Main repo -> GitHub Pages only
- Independent API repo -> Cloudflare Worker only
- Neon -> database, managed separately

The frontend must continue using its existing API URL until the independent
Worker deployment has passed health, authentication, sync, backup and CORS
tests. Do not delete Render or change the frontend API base URL before that.

## What this package does NOT do

- It does not create a GitHub repository.
- It does not connect Cloudflare to the new repository.
- It does not deploy the Worker.
- It does not change GitHub Pages settings.
- It does not run SQL against Neon.
- It does not import the JSON backup.
- It does not change production secrets, variables, bindings or API URLs.

See `PACKAGE_FILE_MAP.json` for the exact file counts and placement.
