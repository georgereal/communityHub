# Server-Native Runtime Migration

Status: **implemented locally; pending next Hetzner deploy**

This document records the migration away from the serverless/Vercel-shaped runtime
that caused the production passbook upload failure on Hetzner.

---

## 1. Root cause

The production failure was:

```text
Cannot find module '/opt/communityhub/classic/src/bankStatementOrdering.js'
imported from /opt/communityhub/apps/new/api/integrationsMongo/passbookMap.js
```

Two separate design problems combined:

1. Runtime API code imported implementation helpers from `classic/src`, but the
   Hetzner deployment never copied `classic/src`.
2. The VPS emulated a serverless filesystem layout, so missing runtime modules
   were discovered only when a request hit the affected handler.

The immediate hotfix moved the bank-statement helpers into `packages/shared`.
The broader fix was to remove the serverless compatibility layer rather than
continue patching around it.

---

## 2. Final runtime architecture

```text
server/index.js
  → server/apiRouter.js        static imports
  → server/apiRouteDefs.js     explicit public exact paths and prefixes
  → server/apiRouterCore.js    shared matcher/invoker/body handling
  → apps/new/api/*             domain implementations
  → packages/server/*          server-only infrastructure
  → packages/shared/*          pure isomorphic helpers
```

Properties of the new runtime:

- explicit route table; no filesystem API discovery;
- static production imports; boot fails if a module is missing;
- no root `api/*.js` forwarding files;
- no `vercel.json` API rewrites;
- no magic query params such as `__financePath` or `__integrationsPath`;
- Vite dev uses the same `server/apiRouteDefs.js` matcher as production;
- Vite SSR loading is used only for implementation hot-reload in dev.

---

## 3. Implemented changes

### Routing

- Added `server/apiRouteDefs.js` with all public exact paths and domain prefixes.
- Added `server/apiRouterCore.js` for matching, body parsing, query parsing,
  and response helpers.
- Added `server/apiRouter.js` with static imports.
- Changed `server/index.js` to call `routeApi()` directly.
- Renamed domain entries to server-native names:
  - `apps/new/api/finance/router.js`
  - `apps/new/api/property-router.js`
  - `apps/new/api/integrations-router.js`
  - `apps/new/api/activity-router.js`
  - `apps/new/api/auth-router.js`
  - `apps/new/api/identity-router.js`
- Domain routers now derive paths from the real request URL.

### Dev/prod parity

- Rewrote `viteApiDev.js` to use `matchApiRouteDefinition()` and
  `invokeApiRoute()` from the same server-native router core.
- Vite still hot-loads handler implementations with `ssrLoadModule`, but route
  matching and request adaptation are shared with production.

### Canonical runtime modules

- Added canonical shared implementations:
  - `packages/shared/bankStatementOrdering.js`
  - `packages/shared/bankStatementLineUtils.js`
- Updated browser and server consumers to import `packages/shared` directly.
- Removed the temporary compatibility re-export files.
- Moved production storage runtime to `apps/new/api/storage.js`.
- Renamed `packages/server/vercelRequest.js` to `packages/server/httpRequest.js`
  and removed Vercel-specific assumptions.

### Removed serverless artifacts

Removed locally:

- root `api/` forwarding shims;
- `vercel.json`;
- `server/vercelStyleApi.js`;
- `scripts/write-api-shims.mjs`;
- `scripts/verify-vercel-api.mjs`.

`classic/api` remains only as archived historical code. It is not part of the
Hetzner runtime tree.

### Deploy gate

- Added `scripts/verify-hetzner-runtime.mjs`, which recursively scans imports
  reachable from `server/index.js` and fails if any module is outside the copied
  runtime roots (`server/`, `packages/`, `apps/new/api/`).
- Added `scripts/verify-server-api.mjs`, which loads every API module used by
  the route table.
- `scripts/deploy/deploy-hetzner.sh` now runs the runtime verification before
  rsync.
- The deploy script no longer syncs root `api/` or `classic/api/`.
- After a successful restart and health check, obsolete remote
  `/opt/communityhub/api` and `/opt/communityhub/classic/api` artifacts are inert.
  They can be removed explicitly with `HETZNER_REMOVE_LEGACY_RUNTIME=1`.

---

## 4. Public endpoint compatibility inventory

The explicit route table intentionally preserves these public routes:

| Public path | Handler |
| --- | --- |
| `/api/finance/*` | `apps/new/api/finance/router.js` |
| `/api/property/*` | `apps/new/api/property-router.js` |
| `/api/integrations/*` | `apps/new/api/integrations-router.js` |
| `/api/activity/*` | `apps/new/api/activity-router.js` |
| `/api/auth-session`, `/api/auth-password`, `/api/auth/*` | `apps/new/api/auth-router.js` |
| `/api/rbac-mongo`, `/api/dashboard-summary`, `/api/workspace-boot`, `/api/new/workspace-boot`, `/api/identity/*` | `apps/new/api/identity-router.js` |
| `/api/storage` | `apps/new/api/storage.js` |
| `/api/passbook-webhook` | `apps/new/api/passbook-webhook.js` |
| `/api/bill-parse-webhook` | `apps/new/api/bill-parse-webhook.js` |
| `/api/external-connections` | `apps/new/api/external-connections.js` |
| `/api/passbook-jobs` | `apps/new/api/passbook-jobs.js` |
| `/api/passbook-parse` | `apps/new/api/passbook-parse.js` |
| `/api/external-proxy` | `apps/new/api/external-proxy.js` |
| `/api/oauth-microsoft` | `packages/server/oauth-microsoft.js` |
| `/api/oauth-service` | `packages/server/oauth-service.js` |

Legacy exact-path integrations routes are explicit aliases, not hidden rewrite
state. New UI code should continue to use `/api/integrations/*`.

---

## 5. Verification performed

Completed locally:

```bash
npm run verify:server-api
npm run verify:hetzner-runtime
npm run check:import-boundary
npm run build
```

Results at implementation time:

- all 15 server API modules loaded;
- 103 runtime modules reachable from `server/index.js`, all inside the Hetzner
  deployment roots;
- import-boundary check passed;
- production build passed with 144 JS assets validated.

Additional smoke tests performed against a local production-server process:

- `/healthz` returned 200;
- domain routes returned controlled auth/validation responses rather than 404
  or module-load errors;
- webhook routes reached their validation logic;
- Vite dev returned the same controlled responses for representative routes.

---

## 6. Remaining work

1. **Deploy and validate production**
   - Run `npm run deploy:hetzner`.
   - Retry the passbook AI upload.
   - Check `journalctl -u communityhub -n 100 --no-pager` if any request fails.

2. **Monitor first production use**
   - Confirm passbook OCR webhook processing completes.
   - Confirm bill upload, bank reconciliation, property, admin, and activity
     pages still load their API data.

3. **Optional framework evaluation**
   - Fastify or Express can be evaluated later for mature middleware/routing.
   - This is optional; the explicit server-native router already removes the
     architectural problem and should not be mixed with another migration.

4. **Classic cleanup decision**
   - `classic/` remains archived browser/Postgres code.
   - Do not delete it wholesale while static auth pages or historical references
     still point into it.
   - Production server code must continue to avoid `classic/src` and
     `classic/api`; this is enforced by `check:import-boundary` and the Hetzner
     runtime verifier.

---

## 7. Rollback notes

The tactical hotfix alone is safe to keep: shared helpers in `packages/shared`
are useful independent of routing. Rolling back the full server-native migration
would mean restoring the deleted serverless compatibility files from git, but
that should only be considered if a critical endpoint regression is discovered.
Prefer fixing forward because the old layout was the source of the production
failure mode.

---

## 8. Definition of done

This migration is fully done when:

- the next Hetzner deployment succeeds;
- obsolete remote `api/` and `classic/api/` artifacts have either been removed
  with `HETZNER_REMOVE_LEGACY_RUNTIME=1` or explicitly accepted as inert leftovers;
- passbook AI upload succeeds in production;
- no production logs show module-resolution or route-discovery errors;
- the architecture and repository-map docs reflect the server-native runtime.
