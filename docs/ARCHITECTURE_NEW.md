# New App Architecture — REST Domains & Segregation

Guide for building **apps/new** features. Classic (`classic/`) is archived on Postgres/Supabase; New is Mongo-backed with **domain-segregated REST**.

See also: `docs/REPO_MAP.md` (structure), `AGENTS.md` (agent workflow),
`docs/SERVER_NATIVE_MIGRATION.md` (server-native runtime migration record).

---

## 1. Domain segregation (do not dump everything under finance)

Each product domain owns:

| Domain | Public REST prefix | Implementation | Mongo collections (examples) |
| --- | --- | --- | --- |
| **Auth** | `/api/auth-session`, `/api/auth-password` | `apps/new/api/auth-router.js` | sessions via cookie; password hashes on `rbac_directory` |
| **Finance** | `/api/finance/*` | `apps/new/api/finance/router.js` + `financeMongo/` | `finance_config`, `ledger_entries`, `vouchers`, `bank_imports`, … |
| **Property** | `/api/property/*` | `apps/new/api/property-router.js` → `propertyMongo/` | units, vehicles, residents, slots |
| **Integrations** | `/api/integrations/*` (+ legacy `/api/passbook-*`, `/api/oauth-*`, …) | `apps/new/api/integrations-router.js` → `integrationsMongo/` | `external_connections`, `passbook_ocr_jobs`, `ledger_sync_*`, `user_oauth_connections` |
| **Identity / admin** | `/api/rbac-mongo`, `/api/new/workspace-boot`, `/api/dashboard-summary` | `apps/new/api/identity-router.js` | `rbac_*` |
| **Activity** | `/api/activity/*` | `apps/new/api/activity-router.js` → `activityMongo/` | `activity_audit_log` |
| **Storage** | `/api/storage` | `apps/new/api/storage.js` (R2) | — |
| **Passbook webhook** | `POST /api/passbook-webhook` | `apps/new/api/passbook-webhook.js` | same passbook jobs store |

**Runtime:** production and Vite dev use the explicit server-native route table in
`server/apiRouteDefs.js`. There are no root `api/*.js` serverless shims, no
filesystem route discovery, and no Vercel rewrite query parameters.

**Rules**

1. **Resources live with their domain**, not with the screen that happens to call them.  
   Passbook OCR credentials are **Integrations**, even though Bank Reconciliation (Finance UI) starts a scan.
2. **Do not add** Evolyx / OAuth-provider / webhook config under `/api/finance/...`.
3. **Cross-domain use is allowed** (Finance UI → Integrations API). Crossing stores is not: Finance ledger stays in finance collections; integration secrets stay in `external_connections`.
4. **Auth:** social = Firebase ID tokens; email/password = Mongo session JWT. Prefer `requireApartmentPermission` / `requireAnyApartmentPermission` from `packages/server/serverAuth.js`. See [FIREBASE_AUTH.md](./FIREBASE_AUTH.md).
5. **Do not add root `api/*.js` files.** Add new endpoints to the owning domain module and declare them explicitly in `server/apiRouteDefs.js` when a new public exact path or prefix is required.

---

## 2. REST shape (Property / Integrations pattern)

Prefer **resource-oriented** routes over RPC action bags:

```
GET    /api/{domain}/{collection}?apartment_id=
POST   /api/{domain}/{collection}
GET    /api/{domain}/{collection}/:id?apartment_id=
POST   /api/{domain}/{collection}/:id/{action}   # only when not a pure CRUD verb
```

### Integrations (current)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/integrations/connections?apartment_id=` | List provider connections (no secrets) |
| POST | `/api/integrations/connections` | Upsert connection (API key optional on update) |
| GET | `/api/integrations/passbook/jobs?apartment_id=` | List OCR jobs |
| GET | `/api/integrations/passbook/jobs/:id?apartment_id=` | Job detail (may include mapped lines) |
| POST | `/api/integrations/passbook/jobs` | Start async Evolyx scan (`files[]`) → **202** |
| POST | `/api/integrations/passbook/jobs/:id/imported` | Mark job imported into bank statement |
| GET | `/api/integrations/spreadsheet/boot?apartment_id=` | Hydrate settings + OAuth apps + connection meta |
| GET/POST | `/api/integrations/spreadsheet/settings` | Read / upsert workbook sync settings |
| GET/POST | `/api/integrations/spreadsheet/oauth-apps` | Society Google/Microsoft OAuth app config |
| GET/POST/DELETE | `/api/integrations/spreadsheet/oauth-connections` | Per-user tokens (caller only) |
| GET | `/api/integrations/spreadsheet/runs?apartment_id=` | Spreadsheet sync run history |

### Activity (society-wide audit)

Consolidated feed for Admin **Activity** (`/admin/activity`):

| Mongo collection | Origin | Shown as |
| --- | --- | --- |
| `activity_audit_log` | Billing, residents, roles, bank recon, visitors, units, … | entity_type as logged |
| `vehicle_audit_log` | Parking / vehicle registry | functionality **Parking** |

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/activity/events?apartment_id=&entity_type=&action=&limit=` | Merged list + `facets` (live entity_types / actions) + counts |
| POST | `/api/activity/events` | Append society audit event (`logActivity`) |

Backfill: `npm run migrate:logs-mongo` (prefers `*_temp`). GET `/api/activity/events` reads Mongo only.

**Writers (New):** Property API mutations write audits **on the server** in the same request as the mutation (survives client network drops after the API responded). Admin + Finance clients call `logActivity` → `POST /api/activity/events`; failures are queued in a **browser outbox** (`localStorage`) and flushed on `online` / focus / interval / Activity refresh (idempotent client ids).

**Public callback (external provider):** `POST /api/passbook-webhook?job_id=&token=`  
Kept outside `/api/integrations/*` so tunnel URLs and Evolyx config stay stable. Implementation is still Mongo in `integrationsMongo`.

### Legacy exact aliases

`/api/external-connections`, `/api/passbook-parse`, `/api/passbook-jobs` are explicit legacy aliases in `server/apiRouteDefs.js` (same Mongo stores). **New UI must call `/api/integrations/...`.** Classic may keep legacy paths until migrated.

---

## 3. Layout on disk

```
apps/new/api/
  {domain}-router.js        # domain path router
  finance/router.js         # finance domain router
  {domain}Mongo/
    http.js                 # auth + logging wrapper
    errors.js
    permissions.js
    indexes.js / service.js
    routes/                 # one file per resource or sub-resource
```

`packages/shared/` holds pure isomorphic helpers imported by both browser code and
Node API code. Server-side modules must not import implementation files from
`classic/src` or `apps/new/src`; move shared logic here instead of depending on
frontend source trees that are not part of the Hetzner runtime layout.

Wire new domains in:

1. Add the domain implementation under `apps/new/api/`.
2. Add exact paths or prefixes to `server/apiRouteDefs.js` and a static import in `server/apiRouter.js`.
3. Verify with `npm run verify:server-api` and `npm run verify:hetzner-runtime`.
4. Document routes here and regenerate `docs/REPO_MAP.md`.

---

## 4. Client conventions (apps/new)

- Call **domain REST**, not classic Supabase tables, for New screens.
- Keep clients under `apps/new/src/` (do not only re-export classic when the API URL differs).
- Admin Integrations → `/api/integrations/connections`
- Finance bank recon passbook → `/api/integrations/passbook/jobs`
- Admin Activity → `/api/activity/events` (+ integrations passbook/runs tabs)
- **Finance page loaders** (`apps/new/src/financeNew/load.js`): each MPA loads only what it needs.
  - Expense plan = `boot` + `GET /api/finance/reports/bookBalance`
  - Reports = `boot` + analytics report (via `financeAnalytics`)
  - Ledger = **paginated** `GET /api/finance/ledger` (limit 50, infinite scroll) + `bank/imports` + `ledger/summary`
    — search / category / pivot filters are query params; KPIs never from the page window.
    — Excel export = `GET /api/finance/ledger/export` with the same filters (not client memory).
    — Same-day reorder fetches that date’s peers (`date=YYYY-MM-DD`) when peers may span pages.
  - Bank recon = `bank/imports` + `GET /api/finance/ledger/unmatched-bank` + `ledger/summary`
    — **not** a full ledger dump; matching uses the unmatched-BANK pack.
  - Bills = vouchers page + aggregates + ledger (link/float candidates; first page is enough for candidates)
  - Invoices raised = nobroker pages only
- **Finance page JS graph:** MPA entries use `accountsChrome.js` for header chrome. Do not
  `import('../../financeNew/finances.js')` on boot except Ledger (table/modals). Docs/bank-recon
  lazy-load `finances.js` via `ensureFinanceModals()` on Add/Edit. KPI-only pages use
  `bookBalanceSummary.js`, not `financeAnalytics.js`.
- **Ledger calc column:** prefer stored `running_balance_after` when `ledgerBalance.needsRecalc` is
  false; do not live-walk history on a partial page. Dirty → “—” / Recalculate.

---

## 5. When adding a new domain

1. Name the domain by **business capability** (not by UI page).
2. Add `{domain}Mongo/` + `{domain}-router.js` following Property/Integrations.
3. Document routes in this file and regenerate `docs/REPO_MAP.md`.
4. Do not grow `finance-mongo-mutations.js` with unrelated providers/webhooks.
5. Ship a **`scripts/migrate-{domain}-to-mongo.mjs`** (upsert, `--dry-run`, optional `--apartment`) and an npm script. Do not backfill from Supabase inside a user request.

### Activity migrate

```bash
npm run migrate:logs-mongo
npm run migrate:logs-mongo -- --apartment <uuid>
npm run migrate:logs-mongo -- --dry-run
npm run migrate:logs-mongo -- --from-live   # skip *_temp
```

Copies (prefer `*_temp`): `activity_audit_log`, `vehicle_audit_log`, notifications, email/sms outbox. GET `/api/activity/events` does not backfill; an empty collection stays empty until this script runs.

### Integrations migrate

```bash
npm run migrate:integrations-mongo
npm run migrate:integrations-mongo -- --apartment <uuid>
npm run migrate:integrations-mongo -- --dry-run
npm run migrate:integrations-mongo -- --skip-jobs          # connections only
npm run migrate:integrations-mongo -- --skip-connections  # jobs only
```

Copies `apartment_external_connections` → `external_connections` and `passbook_ocr_jobs` → `passbook_ocr_jobs` (includes API keys). Requires `MONGODB_URI`, `MONGODB_DB_NAME`, `SUPABASE_SERVICE_ROLE_KEY`, and `VITE_SUPABASE_URL` / `SUPABASE_URL`.

### Spreadsheet sync migrate (prefers `*_temp`)

```bash
npm run migrate:ledger-sync-mongo
npm run migrate:ledger-sync-mongo -- --apartment <uuid>
npm run migrate:ledger-sync-mongo -- --dry-run
npm run migrate:ledger-sync-mongo -- --skip-tokens   # settings + oauth apps only
npm run migrate:ledger-sync-mongo -- --from-live     # skip *_temp; use live table names
```

Copies (secrets included):

| Supabase (try `name_temp` first) | Mongo |
| --- | --- |
| `ledger_sync_settings` | `ledger_sync_settings` |
| `ledger_sync_oauth_apps` | `ledger_sync_oauth_apps` |
| `user_oauth_connections` | `user_oauth_connections` |
| `ledger_sync_service_accounts` | `ledger_sync_service_accounts` |
| `ledger_sync_runs` | `ledger_sync_runs` |

Admin Integrations loads `/api/integrations/spreadsheet/boot` and saves via Mongo when running as New MPA.
Admin **Activity** (`/admin/activity`) lists society audit events (`/api/activity/events`, collection `activity_audit_log` — also filled by `npm run migrate:logs-mongo`) plus Passbook jobs and spreadsheet runs. Filter All activity by **functionality** (`entity_type`) and action.

---

## 6. Anti-patterns

| Avoid | Prefer |
| --- | --- |
| `/api/finance/evolyx` or `/api/finance/integrations` | `/api/integrations/...` |
| Action RPC `POST { action: 'saveConnection' }` for New | REST verbs + paths |
| Storing API keys in `finance_config` | `external_connections` |
| Serverless/Vercel filesystem routing or rewrite-state query params | Explicit entries in `server/apiRouteDefs.js` and normal URL-derived paths |
| Classic `apartment_external_connections` as New source of truth | Mongo `external_connections` |

---

## 7. Probe: hide Supabase tables from New

To discover leftover Postgres reads after Mongo cutover, run (staging preferred):

`docs/scripts/sql/supabase_rename_public_tables_to_temp.sql`

1. Section **A** — preview rename list  
2. Section **B** — apply `public.foo` → `public.foo_temp` (identity keep-list editable)  
3. Section **C** — rollback  

`auth.*` is untouched. Failures in New then point at code still using `supabase.from('…')` or RPCs on old names.
