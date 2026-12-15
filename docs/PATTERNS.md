# Design Patterns & Behavioral Decisions

> **Purpose:** Central reference for recurring behavioral patterns and design
> decisions in CommunityHub / ApartmentMaintenance. Read this *before* diving
> into source files — it captures *why* code is shaped the way it is, so agents
> can work consistently without re-discovering conventions from raw source.
>
> **Process:** Update this file whenever you introduce a non-obvious behavioral
> or data-flow pattern. The AGENTS.md "Commit Checklist" includes a step to
> verify this file covers new patterns.

See also: `docs/REPO_MAP.md` (structure & commands), `docs/ARCHITECTURE_NEW.md`
(REST/Mongo domain segregation).

---

## 1. Occupancy Status — Auto-Derive + Explicit Override

**Files:** `classic/src/unitDirectory.js` (`openUnitDetailModal`, `saveUnitEdit`),
`classic/src/residents.js` (`classifyUnitOccupancy`),
`apps/new/src/propertyApp/units/UnitDetailDialog.jsx` (`handleSaveMaster`),
`apps/new/src/propertyApp/units/UnitFormDialog.jsx` (`handleSave`),
`apps/new/src/propertyApp/units/api.js` (`listDirectoryUnits`, `saveUnitFields`),
`docs/scripts/sql/supabase_units_directory.sql`

### The two modes

| Mode | DB value (`units.occupancy_status`) | Behavior |
|---|---|---|
| **Auto** (derived) | `null` or empty string | Status computed live from resident records. |
| **Explicit** (override) | One of the `OCCUPANCY_STATUSES` keys | Honored as-is; no derivation. |

### Derivation logic — `classifyUnitOccupancy()`

Defined in `classic/src/residents.js`, re-exported via
`apps/new/src/unitDirectory.js`. Called by `deriveUnitOccupancy()`.

```
1. If unit.occupancy_status is a valid explicit key → return it (override wins).
2. No owners and no tenants → NON_ALLOTABLE
3. Any tenants → TENANT_OCCUPIED
4. Any residing owners → OWNER_OCCUPIED
5. Otherwise → VACANT
```

`is_residing` field on residents controls OWNER_OCCUPIED vs VACANT.
Tenants always report `is_residing: true`.

| Key | Label | Short | Can be stored? |
|---|---|---|---|
| `OWNER_OCCUPIED` | Owner residing | Owner | ✅ Yes |
| `TENANT_OCCUPIED` | Tenant occupied | Tenant | ✅ Yes |
| `VACANT` | Vacant | Vacant | ✅ Yes |
| `NON_ALLOTABLE` | Non-allotable | N/A | ❌ No (derived only) |
| `UNDER_RENOVATION` | Under renovation | Renovation | ✅ Yes |
| `LOCKED` | Locked / dispute | Locked | ✅ Yes |
| `DEVELOPER_HOLD` | Developer hold | Dev hold | ✅ Yes |

### The "auto-derive with manual override" pattern

This is the **template** for any field that can be auto-computed from other data
but also accepts an explicit user override. The same pattern (snapshot the
derived value at form-init, preserve null on save if unchanged) is used for
`occupancy_status` in all three UI implementations.

#### Pattern steps

1. **On dialog open:** compute `derivedOcc = deriveUnitOccupancy(unit, residents)`.
2. **If `unit.occupancy_status` is set** → dropdown shows it (explicit mode).
3. **If empty** → dropdown shows `derivedOcc` (auto mode, displaying the
   computed value).
4. **Snapshot** the derived value for later comparison:
   - Classic: module-level `editingUnitOccWasAuto` + `editingUnitOccDerived`
   - New (React): `autoOccRef.current` (`useRef`)
5. **On save:** if unit was auto AND form value === snapshot → save `null`.
   Otherwise → save the form value as explicit override.

#### Why this pattern exists

Without it, opening a form and clicking "Save" without touching the dropdown
would **accidentally lock in** the currently-derived status as an explicit
override. The pattern ensures `null` (auto) survives an innocent round-trip.

#### Save logic (verbatim from each implementation)

Classic (`saveUnitEdit()`):
```js
let saveOcc = occ;
if (editingUnitOccWasAuto && occ === editingUnitOccDerived) {
    saveOcc = null;
}
// → patch.occupancy_status = saveOcc
```

New (`UnitFormDialog.handleSave` + `UnitDetailDialog.handleSaveMaster`):
```js
occupancy_status:
    (autoOccRef.current && form.occupancy_status === autoOccRef.current)
        ? null
        : (form.occupancy_status || null)
```

### Where the pattern lives

| App | Open (pre-populate) | Save (preserve auto) |
|---|---|---|
| Classic | `openUnitDetailModal()` in `classic/src/unitDirectory.js` | `saveUnitEdit()` |
| New | `UnitDetailDialog.jsx` `useEffect` → `setForm()` | `handleSaveMaster()` |
| New (add/edit) | `UnitFormDialog.jsx` `useEffect` → `setForm()` | `handleSave()` |

### Data model contract

The SQL constraint in `docs/scripts/sql/supabase_units_directory.sql` enforces:
```sql
occupancy_status text CHECK (
    occupancy_status IS NULL
    OR occupancy_status IN (
        'OWNER_OCCUPIED', 'TENANT_OCCUPIED', 'VACANT',
        'UNDER_RENOVATION', 'LOCKED', 'DEVELOPER_HOLD'
    )
)
```
`NON_ALLOTABLE` is only returned by derivation — it can never be stored.

---

## 2. Unit number normalization — `normUnit()`

**Files:** `classic/src/residents.js` (source), re-exported via
`apps/new/src/unitDirectory.js`, `apps/new/src/residents.js`

Always compare / look-up units by `String(value).trim().toUpperCase()`.
Defined once in `classic/src/residents.js` and re-exported to New.

---

## 3. Block / tower — explicit field or derived

**Files:** `classic/src/unitDirectory.js` (`deriveBlockFromFlat`),
`apps/new/src/residents.js` (`getResidentBlock`)

`unit.block` is the explicit block/tower label. When empty, the UI falls back:
- Classic: `getResidentBlock(unitNumber)` — infers block from unit number prefix.
- New: `deriveBlockFromFlat(unitNumber)` — same logic in New utility layer.

---

## 4. New app — `live` vs `form` in `UnitDetailDialog`

**File:** `apps/new/src/propertyApp/units/UnitDetailDialog.jsx`

`UnitDetailDialog` resolves a `live` object from the directory store (which
includes derived `occupancy` via `listDirectoryUnits()`). The `form` state is
initialized from `live`, edited independently, and only committed via
`handleSaveMaster`. The `live` object also drives real-time display (e.g. the
occupancy chip in the title bar) separate from the edit form.

This separation means **display data** (live) and **edit data** (form) never
cross-contaminate.

---

## 5. New app — REST API shape for units

```
GET    /api/property/units             → list + annotate with derived occupancy
POST   /api/property/units             → create
PATCH  /api/property/units/:id         → update (partial; nulls allowed)
```

The property Mongo service (`apps/new/api/propertyMongo/service.js`) stores
`occupancy_status: String` (nullable). Null = auto. The API does **not**
auto-derive — that happens client-side via `classifyUnitOccupancy()`.

---
## 6. State Management Architecture

**Two state implementations** — Classic and New — selected by the
`ch_ui_mode` cookie.

### Classic — `classic/src/store.js`

- Uses **Supabase Postgres** as the backing store.
- `portalState` is a global mutable object populated via `pullState()` which
  calls `fetchApartmentState()` (a `/api/db` proxy query).
- Domains are loaded lazily: `stateLoader.js` maps each route/view to a set of
  domain data (`core`, `property`, `finance`, `operations`, `security`,
  `portal`, `admin`).
- `STATE_DOMAINS` is the canonical list. `domainsForRoute(route)` resolves
  which domains to load for a given route.
- Finance-New (`finance-new-accounts` view) does **not** load classic finance
  domains — it boots via `/api/finance-mongo` REST instead.

### New — `apps/new/src/runtime/state.js`

- Uses **MongoDB** as the backing store via the explicit server-native API routes.
- `portalState` is a simpler in-memory object; `pullState()` is essentially a
  no-op (state is fetched per-API-call).
- `loadPropertyState()` in `apps/new/src/propertyApp/client.js` fetches
  `/api/property` and hydrates `portalState` (units, residents, etc.).

### Cross-app rule: derived data never persisted

Both apps compute `occupancy` (derived status) **client-side only**. It is
never sent to the API as a field — only `occupancy_status` (the explicit
override) is stored. The derived value is always recomputed from `residents` +
`unit.occupancy_status`.

---
## 7. Data Access — Classic (Supabase Query Builder) vs New (REST)

### Classic — `classic/src/dbClient.js`

- Uses a **custom Supabase query builder** (`QueryBuilder` class) that produces
  a query JSON consumed by the `/api/db` endpoint.
- `postDb(query)` auto-injects `apartment_id` filter for all tables in the
  `APARTMENT_SCOPED_TABLES` set — multi-tenant isolation happens server-side.
- `isPlaceholderApartmentId(id)` guards against `"apt-default"` (dev placeholder).

### New — `apps/new/src/propertyApp/client.js`, `apps/new/src/financeNew/api.js`

- Direct **REST** calls via the shared `propertyFetch()` / `financeNewFetch()`
  wrappers. These wrap `fetch()` with Supabase auth session cookies.
- Each domain has its own API entry:
  - `/api/property/*` — Property (units, residents, parking)
  - `/api/finance/*` — Finance-New (ledger, billing, bank recon)
  - `/api/integrations/*` — Integrations (passbook OCR jobs, OAuth connections)
  - `/api/identity/*` — Identity (RBAC, workspace boot)

### Save pattern — reload state after mutation

Every mutation (`saveUnitFields`, `createUnit`, `saveResident`, etc.) in the
## 8. RBAC & Capabilities

**Files:** `apps/new/src/capabilities.js`, `apps/new/src/rbac.js`,
`apps/new/src/rbacMatrix.js`

### Named capabilities (`can()` / `assertCan()`)

Each UI action maps to a **capability ID** (e.g. `units.create`,
`accounts.edit`, `admin.roles.edit`). Defined in the `CAPABILITIES` array in
`capabilities.js`.

Each capability has:
- An `app` label (`property-new`, `finance-new`, `admin-new`)
- A CRUD requirement (e.g. `['apartment_mgmt', 'update']`) or `anyCrud`
  (satisfies if ANY of the listed CRUD pairs match)
- Optional `societyAdmin: true` flag (restricted to society-admin users)

### Resolution order

1. `can(capabilityId)` checks `crudAccess` in `portalState` (populated from
   `/api/identity` at boot).
2. For admin-new screens, also checks `isSocietyAdminUser()` /
   `isSystemAdminUser()` from `rbac.js`.

### Classic RBAC

Classic uses a separate but parallel system: `classic/src/rbac.js`,
`classic/src/rbacMatrix.js`. The `canCrud` helper (re-exported to New) checks
CRUD matrix entries.

---
New app calls `await loadPropertyState()` (or equivalent) **after** the API
call to refresh `portalState`. There is no optimistic UI update — the UI
re-renders from fresh server data.

---
## 9. View Dispatch / Lazy Loading

**Files:** `classic/src/views/controllers.js`, `classic/src/navigation.js`

### Classic (SPA)

- Routes declared in `classic/src/navigation.js` (`NAV_MODULES`).
- `views/controllers.js` dispatches on `view` field — each case does a dynamic
  `import()` of the feature module, keeping initial bundle small.
- Subviews are handled via `switchSubView()` or `window.switchSubView()`.
- `views/inits/*.js` files wire up view-specific event listeners / side-effects.

### New (MPA)

- Each page is a standalone HTML entry point.
- Navigation entries in `apps/new/src/navigation.js` (`NAV_MODULES`) gate on
  capabilities via the `permission` field.
- `altPermissions` array allows fallback access (e.g. finance users can see
  vehicle_registry views via altPermissions).

## 10. Multi-tenant / Apartment Context

### Classic

- `globalThis.__portalActiveApartmentId` is the active apartment ID.
- `dbClient.js` auto-injects it as a Supabase `eq` filter for all
  `APARTMENT_SCOPED_TABLES` queries.
- `setActiveApartmentIdForApi(id)` sets the global.

### New

- Apartment is passed via the session/JWT. API routes derive `apartmentId`
  from the auth session, not a client-side global.
- `isPlaceholderApartmentId()` guards against `"apt-default"`.

---
---
## 11. Excel Import / Export

**Files:** `classic/src/unitDirectory.js`,
`apps/new/src/propertyApp/units/api.js`,
`apps/new/src/financeNew/ledgerTransform.js`

### Unit directory Excel

- Template download: `downloadUnitsTemplate()` builds a workbook with two
  sheets — "Units" and "Residents" — using ExcelJS. Headers defined in
  `UNIT_DIRECTORY_HEADERS` and `RESIDENTS_SHEET_HEADERS`.
- Import: `importUnitsExcel(file)` then `parseUnitDirectoryExcel(file)` parses
  the workbook, then POSTs to `/api/property/units/import` (New) or the
  classic `/api/db` equivalent.

### Finance ledger

- Ledger column mapping: `ledgerColumnMapping.js` allows users to map
  spreadsheet columns to ledger fields.
- `ledgerTransform.js` transforms raw rows into `journal_entry` records.
- Bank statement imports go through `packages/shared/bankStatementOrdering.js` for line
  ordering, then `bankClassificationRules.js` for auto-categorization.

### Bills & receipts Excel — review before write

**Files:** `apps/new/src/financeNew/financeDocuments.js`,
`apps/new/src/financeApp/html/docs.html`,
`apps/new/src/financeApp/finance-app.css`,
`apps/new/api/finance-mongo-mutations.js`

`Import Excel` on Bills & receipts is a **two-step staged import**. Parsing the
workbook never writes vouchers directly; it opens the centered review modal
(`fn-fdoc-import-modal`) and the user must edit/confirm rows before
`importFinanceDocuments` is called.

- Every parsed row is editable: date, kind, vendor, particulars, category,
  sub-category, amount, payment mode, and cheque/UTR reference. Unchecked rows
  are excluded. Rows with invalid dates/amounts or missing cheque/online refs
  block the submit button.
- Dates are stored internally as ISO `YYYY-MM-DD`, but the review input uses
  unambiguous `dd-mmm-yy` text (`05-Nov-26`). Numeric text dates default to
  Indian `DD/MM`, while unambiguous `MM/DD` values such as `12/31/2026` still
  parse. Ambiguous values such as `05/06/26` are flagged and show which order
  was used. The modal's slash-date selector re-parses only unedited numeric
  text dates; native Excel date cells cannot reliably expose the user's
  original typed order, so correct those with the date input or the row/bulk
  swap action.
- Category and sub-category mirror the ledger/Bills row classification editors.
  Category options come from `buildCategoryOptions(kind)`; typed values are
  matched case-insensitively and canonicalized where possible. Selecting a
  different category clears the dependent sub-category. Sub-category options
  are rebuilt from the currently resolved category through
  `buildSubCategoryOptions(cat)`. Sub-category applies only to expense rows;
  income rows disable/clear it and import it as `null`. Custom values remain
  possible through the combobox's `+ Add` path, which registers them into the
  shared masters immediately like the row editors. Free-typed custom values are
  also accepted and are registered after a successful import.
- Blank/unreadable dates still default to today, but are flagged for review
  instead of being silently committed.
- The reviewed payment mode is authoritative: cash/cheque/online rows import as
  `paid`, unpaid rows as `unpaid`. The server must preserve that reviewed
  status rather than inferring it loosely from the notes text.

---
## 12. Finance — Classic vs New segregation

| Concern | Classic (Postgres) | New (Mongo) |
|---|---|---|
| Ledger | `chart_of_accounts`, `journal_entries`, `journal_lines` | `accounts` collection, `entries` sub-collection |
| Billing | `maintenance_invoices`, `maintenance_invoice_lines` | `billing` REST (`/api/finance/billing`) |
| Bank | `bank_statement_imports`, `bank_statement_lines` | `bank` REST (`/api/finance/bank`) |
| Sync | Supabase client queries | `/api/integrations` REST |
| Docs | `financeDocuments.js` (Classic) | `financeDocuments.js` (New, separate module) |

The two finance systems are **completely isolated** — there is no shared
state or model. The `ch_ui_mode` cookie determines which UI boots.
Migration scripts exist in `scripts/migrate-*.mjs` to move data from
Postgres to Mongo.

---

## 13. Expense plan ↔ bill ↔ ledger — reference links + one-way back-propagation

Expense plans, finance documents (bills/receipts) and ledger entries are
**separate entities** connected by foreign-key-style refs — never merged models.

### Reference fields

| Entity | Field | Points at |
|---|---|---|
| one-off plan item | `finance_document_id` | voucher `id` |
| one-off plan item | `transaction_id` | ledger `id` (only when done) |
| recurring template | `occurrence_finance_docs[plan_date]` | voucher `id` |
| recurring template | `occurrence_links[plan_date]` | ledger `id` |
| recurring template | `occurrence_amounts[plan_date]` | actual amount override (template `amount` stays untouched) |
| voucher | `expense_plan_item_id` | one-off plan item `id` |
| voucher | `expense_plan_recurring_id` + `expense_plan_date` | recurring occurrence origin |
| voucher | `transaction_id` / `ledgerEntryId` | ledger `id` |
| ledger entry | `expense_plan_ref`, `expense_plan_item_id`, `expense_plan_kind`, `expense_plan_date` | plan back-ref (metadata only) |
| ledger entry | `voucherIds[]` | linked voucher ids |

Related data is loaded **on demand**: the expense-plan detail modal fetches the
bill/txn by id (`fetchBillById`, `fetchLedgerTxnById`) instead of relying on the
cached page slice. All search inputs in link modals are API-backed and debounced.

### Post-mutation refresh convention — config in the response, not boot refetch

Any mutation that writes `finance_config` MUST return the fresh `config` in its
response (`{ ok, ..., config }`). `postFnMutation` applies it via
`applyMongoPacksToClassic` automatically — no extra fetch. `MUTATION_PACKS` lists
only packs whose collections the response can't carry (ledger page, vouchers
page, bank imports); do **not** add `'boot'` for config changes. `boot` is only
for the initial page load (config + collection `counts`).

### One-way back-propagation (ledger → bill → plan)

The ledger is the source of truth for actuals; data flows **back** to the plan,
never forward. `applyExpensePlanActual()` / `reopenExpensePlanActual()` in
`apps/new/api/finance-mongo-mutations.js` are the shared helpers.

- **Bill linked to ledger** (`linkFinanceDocuments`): bill amount ← txn amount;
  if the bill has a plan origin ref → plan marked done (one-off `status:'done'` +
  `transaction_id`, or recurring `completed_dates + occurrence_links[date]`),
  amount synced (`item.amount` / `occurrence_amounts[date]`).
- **Bill unlinked** (`unlinkFinanceDocuments`): if the plan's stored txn ref
  matches → plan reopens (`status:'planned'`, occurrence date removed).
- **Bill edited** (`saveFinanceDocument`): plan amount updates; the ledger row
  is *never* touched — the plan must not drive ledger data.
- **Ledger edited** (`saveTransaction` amount change): propagates to every
  linked voucher (`voucherIds`), then through each voucher's plan ref.
- **Direct plan↔ledger links** (`completeExpensePlanItem`, `linkExpensePlanItem`,
  `setExpensePlanOccurrenceStatus` done+txn): if a plan-linked bill exists
  (`finance_document_id` / `occurrence_finance_docs[date]`), `syncDocToLedgerActual`
  sets its `transaction_id`/`status:'linked'` and mirrors the txn amount.
- **Bill deleted** (`deleteFinanceDocument`): the plan's doc ref is cleared;
  completion status is left alone.

### Recurring occurrence link mutation

`linkExpensePlanOccurrenceDoc` (`POST /api/finance/expense-plan/recurring/:id/occurrence-doc`)
writes **only** `occurrence_finance_docs[plan_date]`. Do NOT reuse
`setExpensePlanOccurrenceStatus` for bill links — its `planned` branch clears
ledger links and completion state.

### One ledger payment closing several installments

`closeExpensePlanOccurrencesTogether` (`POST /api/finance/expense-plan/recurring/:id/close-together`,
body `{ transaction_id, allocations: { 'YYYY-MM-DD': amount } }`) closes several open
installments of one recurring template with a single ledger OUT row.

- Every covered date gets `occurrence_links[date] = txnId`, so the same ledger id
  appears under several dates. The ledger row's `expense_plan_ref` carries only the
  first date (metadata only).
- Each allocation is stored as `occurrence_amounts[date]`, so the table, the
  installment list and the paid subtotal show what was actually paid, not the planned
  amount. The template `amount` is untouched.
- Server rules: allocations must sum to the payment (±0.01), every amount must be > 0,
  and any date already in `completed_dates` is rejected with 409. The 409 is the
  duplicate guard against double submits and stale tabs.
- UI: tick open installments in the recurring detail panel, then **Pay selected
  together**. The complete/link modal runs in `mode: 'multi'`: pick the ledger payment
  and adjust the prefilled split (`splitPaymentAcrossInstallments` fills each to its
  planned amount in date order, and the last installment takes the remainder).
- Bills linked to the covered installments are **not** re-amounted. One bill can't
  mirror several installments, so the amount-mirroring rule in §13 applies.
- Reopening one covered period uses the existing per-date reopen and clears only that
  date's link and amount.
- **Correcting the payment:** `relinkExpensePlanOccurrencesTogether` (`.../recurring/:id/relink`)
  re-points an already-closed group at another ledger payment and replaces the shares.
  Every date must already be completed, and the group keeps its dates. The old payment's
  back-ref is cleared only when no date still uses it. The detail panel's **Change ledger
  payment** button opens this flow, so done installments never relink one date alone.
- **Every ledger-paid close uses the picker.** "Mark period complete" with nothing ticked
  opens the same picker with that one installment, so a partial or over payment is split and
  recorded the same way (the paid share is always stored in `occurrence_amounts`). The
  "Complete without link" option is kept only for that single-installment case.
- **Overpayment:** when the payment exceeds the selected planned total, the picker offers
  **close** (the extra is added to the last installment's paid amount) or **advance** (the
  extra is applied to open installments, pre-picked in date order from `plan.pool` and
  editable). An advance that only partly covers an installment falls into the shortfall rule.
- **Short payments:** when the selected installments' planned total exceeds the payment,
  the picker asks whether to **close fully** (the installments settle at the amount paid,
  and the table shows planned vs paid) or to **keep the balance open** as a one-off item.
  The balance goes into `expensePlanItems` (`carried_from` points at the template). It is
  dated by the user, defaulting to the next scheduled installment, and must equal planned
  minus paid, which the server checks before saving anything.
- **Documents follow the link:** when a bill is linked to a plan item or installment and
  the bill has no documents, the plan's document references (same R2 keys) are copied onto
  the bill (`copyPlanDocsToBill`). Bills that already have documents are not changed. A
  one-off plan item records its bill via `linkExpensePlanItemDoc`.
- **Shared files are not deleted while referenced:** removing a document from a bill or plan
  (or deleting either) only deletes the R2 object when no other bill or plan still references
  that key (`unreferencedKeys`).
- **Unlinking:** `unlinkExpensePlanOccurrences` (`.../recurring/:id/unlink`, body
  `{ plan_dates: [...] }`, `plan_date` still accepted) removes a ledger payment from every
  installment it paid. Those installments are **reopened** (removed from `completed_dates`) and
  their link and paid override are dropped, so they show Open with no paid amount. Reopening
  a single period also drops that period's override.
- **Selection in the detail panel:** every installment row has a checkbox. The row you opened
  is pre-checked. The action buttons follow the selection: **Mark complete** acts on checked
  open rows, and **Unlink payment** acts on checked linked rows.
- **Planned vs paid:** the installment table shows `Planned` (period schedule or template
  amount, ignoring overrides) and `Paid` (the allocated share, or planned for a legacy close
  with no override). The group block shows the ledger payment total the split came from.

---

## 14. Finance MPA mobile CSS — `fn-*` id bridging

**What.** `classic/src/financeMobile.css` holds all mobile/tablet layout rules
(≤767px card-table transforms, toolbar grids, header chrome). It is shared by
the classic SPA *and* the Finance MPA (`apps/new/src/financeApp/finance-app.css`
`@import`s it).

**The problem it solves.** MPA fragments rename classic element ids `#x` →
`#fn-x` (`#fn-cash-ledger-items`, `#fn-subview-ledger`, …). Classic selectors
that are *id-scoped* therefore silently do not match in the MPA, even though
class-based rules apply fine.

**The convention.** Wherever an MPA counterpart id exists, selectors are
written as `:is(#classic-id, #fn-classic-id)` — e.g.
`:is(#cash-ledger-items, #fn-cash-ledger-items) .bank-recon-table`. This keeps
one source of truth; the added alternative matches nothing in the classic SPA.

**Rules when adding mobile CSS for finance pages:**

- Prefer class selectors — they work in both apps unchanged.
- For id-scoped rules, check the MPA fragment (`apps/new/src/financeApp/html/`)
  for the `fn-` twin and use `:is(#x, #fn-x)`. Some ids are shared unchanged
  (e.g. `#ledger-table-shell`, `#ledger-table-wrap`) — those need no twin.
- MPA-only structures (no classic analogue) live in `finance-app.css`, scoped
  to `html[data-finance-app="1"]`.
- `raised-page-*` rules apply to both `#fn-subview-finance-docs` and
  `#fn-subview-invoices-raised` — the MPA split the raised list into its own
  page.
- **Informational text goes behind ⓘ buttons**, not static hint paragraphs:
  `<span class="fa-info-anchor">` + `[data-fa-info]` button +
  `span.fa-info-tip` (toggled by a delegated listener in
  `financeApp/mount.js#wireInfoTips`). Applies on all viewports — do not add
  `fa-panel__hint` paragraphs for section descriptions in MPA fragments.

---

## 15. Master category list (`finance_categories`) + ledger running-balance overlay

### Master category list

**What.** One server-side collection `finance_categories`
(`{ id, apartment_id, name, type: 'IN'|'OUT' }`) is the master list of income /
expense categories for every Finance-New page (ledger, bank recon, bills,
quick capture, admin).

**Why.** `buildCategoryOptions()` (`apps/new/src/classifyOptions.js`) merges
several sources; previously, categories that existed only on ledger rows or
vouchers were missing on pages (bank recon) that deliberately don't load those
packs, and `extraCategories` was session-only so custom categories vanished on
reload.

**Where.**
- `apps/new/api/finance-mongo.js` `boot()` → `loadMasterCategories()` returns
  the collection rows **plus** auto-seeds rows for `cat` values already in use
  on `ledger_entries` / `vouchers` (typed by `type`/`kind`), so no data
  migration is needed.
- `apps/new/api/finance-mongo-mutations.js` `tableWrite` — `expense_categories`
  table upserts/deletes into `finance_categories` (dedupe: type + name,
  case-insensitive).
- `apps/new/src/classifyOptions.js` `registerCustomCategory` pushes to session
  state **and** fires `mongoUpsert('expense_categories', …)` (best-effort);
  `registerCustomSubCategory` does the same via `expense_sub_categories`
  (config `subCategories` master list).
- `state.js` → `s.categories`; `load.js` `ensureBootMapped` and
  `packCache.js` pass `categories` into `applyMongoPacksToClassic`, which maps
  them to `f.extraCategories`.

**Rule.** Never add a page-specific category list — extend the master
collection (or `INCOME_CATS`/`EXPENSE_CATS` for system defaults).

### Ledger balances are maintained inline on mutations

**What.** `markLedgerBalanceDirty` (`finance-mongo-mutations.js`) no longer just
flags `needsRecalc` — it immediately runs the incremental
`recalculateLedgerBalances` (seeds from the last trusted row before
`dirtyFromDate`, rewrites forward only). The dirty flag survives **only** when
recalc cannot run at all (opening balance not set). Bulk paths pass
`_deferRecalc` per row and run one recalc at the end
(`createTxnsFromBankLines`, `deleteTransactions`, generic transactions
bulk-upsert).

**Why.** Before this, every bank-row mutation set `needsRecalc` and waited for a
manual Recalculate click — meanwhile stored `running_balance_after` went stale
and the badge heuristic stack (passbook-mismatch/missing-balance/closing-drift
client checks) produced false positives recalc could never clear.

**Client rule.** The ledger "Needs refresh" badge
(`finances.js` `ledgerNeedsRecalcAction`) reads the server
`config.ledgerBalance.needsRecalc` flag **only** — no client-side second
guessing. Passbook↔calc mismatches are a reconciliation concern (unposted or
mis-ordered bank lines) and belong to the bank-sync screen, not the ledger
recalc flow — recalculating can never fix them.

### Category/sub-category renames are bulk find-and-replace

**What.** Categories and sub-categories are plain strings embedded in records —
there are no foreign keys. Renaming is a coordinated bulk replace via
`POST /api/finance/categories/rename` (mutation `renameFinanceCategoryValue` in
`finance-mongo-mutations.js`):
- `kind=category` — replace `cat`/`category` equal to the old string
- `kind=subcategory` — match the **pair** (`cat` + `sub_category`) and replace
  both (covers renames and moving a sub-category to a different parent)

**Propagation surface** (keep in sync when new cat-bearing stores appear):
`ledger_entries`, `vouchers`, and the `finance_config` arrays `subCategories`
(parent refs + the entry itself, with merge/dedupe when the target already
exists), `classificationRules` (fields `category`/`sub_category`),
`expensePlanItems` + `expensePlanRecurring` (fields `cat`/`sub_category`).

**Client.** Admin Categories page (`CategoriesPage.jsx`): editing an existing
sub-category's name/parent calls the rename mutation instead of a plain upsert;
the "Rename category" header action handles whole-category renames. Both show
per-collection updated counts. Never rename by plain config upsert — that
orphans existing records on the old string.

### Ledger running-balance overlay on reads

**What.** `loadLedgerPage` (`financeMongo/services/ledgerList.js`) overlays a
live-computed `running_balance_after` on returned BANK rows whenever
`config.ledgerBalance.needsRecalc` is true **or** any returned active BANK row
lacks a stored value — provided an opening balance is set.

**Why.** The ledger list is paginated (50-row windows), so the client cannot
live-walk the full ledger and relies on stored `running_balance_after`, which
only exists after a `recalculateLedgerBalances` run. The overlay restores the
"calculated" paren in the Passbook/calc column without a manual recalc.

**Where.** Shared walk lives in
`apps/new/api/financeMongo/services/ledgerBalances.js`
(`loadBankLedgerChronological`, `computeLedgerRunningBalances`) — the same
ordering (`line_date` when matched, then statement line order) as
`recalculateLedgerBalances`, which imports it. Client display logic:
`ledgerTable.js` `ledgerRunningBalancesForDisplay` — stored map for partial
windows, live walk merged over stored for fully loaded ledgers.

---

## 16. Tax amount table (Taxable / Tax % / Tax ₹ / Total)

**What.** Expense entry points show a 4-cell amount table instead of a single
amount field. The user fills any consistent pair and the rest computes
(base + pct → tax + total; total + pct → base + tax; base + tax → total + pct;
total + tax → base + pct). Tax % defaults to 0, so existing flows are
unchanged when it's left alone.

**Where.**
- `apps/new/src/financeNew/taxAmountTable.js` — `wireTaxAmountTable`,
  `readTaxAmountTable`, `fillTaxAmountTable`, `resetTaxAmountTable`. The
  `total` cell keeps the legacy element id (`cash-amt`,
  `fn-eplan-item-amount`, `fn-eplan-rec-amount`) so existing reads are
  untouched.
- `apps/new/src/financeApp/html/_cash-modal.html` — expense section (shared by
  "Add bill" and "Add expense"; income side has no tax table).
- `apps/new/src/financeApp/html/expense-plan.html` — one-off and recurring
  forms.
- `finances.js` `saveCashData` and `expensePlan.js` `saveOneOff` /
  `saveRecurring` send `tax_percent`, `taxable_amount`, `tax_amount` with the
  save; `amount` stays the **total** (final figure). All server saves pass
  these fields through (`vouchers`, `ledger_entries`, config plan lists).

**Rule.** When adding an amount entry form, use the tax table and store the
computed total in `amount`; keep `taxable_amount`/`tax_amount`/`tax_percent`
as the audit trail — never reinterpret `amount` as pre-tax.

**Recurring templates.** On the expense-plan recurring form the tax table's
Total is the **lump sum for the whole schedule**; period rows only distribute
it (no per-period tax/amount). `total_amount` stores the lump, `period_amounts`
the per-index shares (row-sum must equal `total_amount` — last row absorbs
rounding drift), `period_dates` (index-aligned array, nulls = use computed
cadence date) stores per-row date overrides. `projectRecurringOccurrences`
resolves `period_dates` so `occurrence_links`/`occurrence_amounts`/
`completed_dates` stay keyed to the effective date. Templates with no Term are
ongoing — there the Total field is the per-period amount (`total_amount` null).

---

## 17. Petty Cash funding entries — never read from the paginated ledger page

**What.** Any feature that needs *all* Petty Cash funding ledger entries
(bucket tables, cash-float KPIs, link dialogs) must merge
`voucherAggregates.fundingEntries` into `fnFinances().txns`, deduped by `id`.
The API (`voucherAggregates` in `apps/new/api/finance-mongo.js`) returns every
funding entry unpaginated — `cat`/`wallet`/`amount`/`date`/`is_cash_float`/
`exclude_from_cash_float`/`description`/`vendor_name`/`bank_reference`.

**Why.** `fnFinances().txns` holds only the loaded ledger window (~50 newest
rows). A funding entry outside that window silently drops out of
`planCashFloatBucketAllocation`, so its amount never enters the carry chain —
later buckets then render as `Used ₹0 · Full` and the bucket itself disappears.
This bit twice: the BANK BUCKETS panel (fixed via `computeCashFloatStore`)
and the "Link cash bills" dialog (fixed via `allFundingLedgerTxns`).

**Where.**
- `cashFloat.js` `computeCashFloatStore` — merges `voucherAggregates.fundingEntries`.
- `financeDocuments.js` `allFundingLedgerTxns()` — same merge off
  `aggregatesCache.fundingEntries`; used by `fundingBucketOf` and
  `ledgerCandidatesForCashLink`. `openLinkModal` triggers
  `ensureFinanceDocumentsAggregates()` so the supplement is fresh.

**Rule.** New code needing funding entries must use the merged list, never a
bare `fnFinances().txns.filter(isFundingLedgerTxn)`.

**Excel-style col_* filters are server-side.** Ledger (`/api/finance/ledger`)
and Bills & receipts (`listVouchers`) accept `col_*` params
(date/description/particulars/cat/kind/status/wallet/pay/amount) plus
`sort`/`sort_dir`; `excelColMenu.js` is the shared header-menu factory —
`ledgerColFilter.js` and `docsColFilter.js` inject their own state. `eq`
matches |amount| (magnitude); gt/lt/between stay signed. `passbook`/`bills`
ledger columns remain client-only.

**Amount mirroring on link.** `linkFinanceDocuments` mirrors the ledger
amount onto a bill **only** for a 1:1 payment link (single doc ↔ non-funding
OUT txn). Bucket/deposit links must never overwrite `voucher.amount` — many
bills share one funding txn, so mirroring silently rewrites every bill to the
bucket amount (this corrupted an Aug-29 batch to ₹10,000 each).


---

## 18. Bank statement posting is idempotent by line id

**What.** Posting a bank statement line to the ledger uses the deterministic
ledger transaction id `bankline_{lineId}` and the server refuses to create a
new transaction unless the embedded bank line is still `UNMATCHED`. Repeating
the same post therefore updates/returns the same ledger transaction instead of
adding another ledger row.

**Why.** Bank reconciliation posting is asynchronous and the work table can be
re-rendered while the server mutation / pack refresh is still running. Without
a stable id, double clicks, bulk-post re-entry, stale rows, or retries after a
partial failure could create multiple ledger entries for one statement line.

**Where.**
- `apps/new/api/finance-mongo-mutations.js` — `bankLineTransactionId`,
  `createTxnFromBankLine`, `createTxnsFromBankLines`,
  `createLedgerFromBankLineAuto`.
- `apps/new/src/financeNew/bankReconciliation.js` — transient
  `postingBankLineIds` set disables rows during posting, excludes them from
  re-rendered work/match lists while in flight, dedupes bulk rows, and marks
  successful rows `MATCHED` locally before rendering.

**Rule.** Never create a ledger transaction from a bank statement line with a
random id. Keep the one-line → one-ledger-transaction invariant keyed by the
statement line id. UI disabling is only a convenience; the server-side line
status check plus deterministic transaction id is the duplicate guard.

**Existing data.** This invariant does not clean up duplicates created before
it was introduced; those need a separate data cleanup/reconciliation pass.

---

## 19. Ledger attachment counts traverse the document graph

**What.** The ledger `Files` column counts and previews attachments reachable
from the ledger row through its circular document relationships: legacy direct
ledger receipt/proof fields, linked Bills & receipts, and expense-plan items or
recurring templates linked either to that ledger transaction or to those bills.
Duplicate storage keys are shown only once.

**Why.** Paperwork often moves through the chain in either direction: a bill
may be attached to a payment, an expense-plan occurrence may link to the same
payment, and the plan and bill may also link directly to each other. Counting
only direct ledger receipt fields hides nearly all real paperwork.

**Where.** `apps/new/src/financeNew/ledgerTable.js` builds a small link index
once per table paint (`buildLedgerAttachmentGraph`) and expands it per row
(`collectLedgerAttachments`). Clicking the count opens the shared attachment
gallery; do not reintroduce per-row attachment scans that walk every document
for every ledger row.

**Server-side pooling.** The ledger MPA never loads the vouchers collection
(`loadAccountsLedger` fetches only ledger + bank packs), so the client graph
has no bill legs to traverse there. `financeMongo/services/ledgerList.js`
therefore enriches each page server-side: vouchers linked to the page's txn
ids contribute their `attachment_urls` onto the row as `linked_attachments`
(deduped by storage key — the same file multi-attached to several bills of one
payment appears once), and `collectLedgerAttachments` merges them ahead of the
client-graph legs. If a new voucher↔ledger link shape is introduced, the
server enrichment must be extended in the same place or ledger rows will
silently lose their files.

---

## 20. MPA page loads — no auth preflight, boot raced with data packs

**What.** New MPA boots (`financeApp/boot.js`, `propertyApp/boot.js`,
`residentsApp/boot.js`) do **not** GET `/api/auth-session` before loading.
The JWT cookie is sent automatically on every `/api` call and
`/api/new/workspace-boot` already validates it server-side via
`requireSession` — a 401/403 there (or from any finance API call, which
redirects to login inside `financeNewFetch`) is the auth failure signal.
Inside `financeNew/api.js`, read loaders never `await ensureFinanceNewBoot()`
before their own fetch; they fire both together (`fetchAlongsideBoot`), and
`load.js` page loaders run `ensureBootMapped` in the same `Promise.all` as
the pack loads. Boot config and data packs are independent server-side, so
the cold-load critical path is `workspace-boot` (cached per browser session)
plus **max**(pack latency), not the sum of serial round trips.

**Why.** Each API round trip costs 400–800ms; serializing auth → workspace →
boot → packs made first paint 4–5s. The cookie is the only auth — the
preflight was a redundant round trip on every page load.

**Where.** `apps/new/src/financeApp/boot.js`, `propertyApp/boot.js`,
`residentsApp/boot.js`, `financeNew/api.js` (`fetchAlongsideBoot`),
`financeNew/load.js`. Do not reintroduce `await ensureFinanceNewBoot()` ahead
of pack fetches or a blocking auth-session GET in MPA boot.

---

## 21. Ledger column sort is server-side (composes with filters)

**What.** Ledger column sorting round-trips to Mongo: `buildLedgerServerQuery`
always sends `sort`/`sort_dir` from `getLedgerSort()`, and both the Excel
popover sort actions and the click-to-sort column labels trigger
`refetchLedgerFromFilters` (never a local-only re-render). The server
(`financeMongo/services/ledgerList.js`) whitelists sortable fields: date,
cat, wallet, description, type, passbook (`running_balance_after`) as plain
sorts; amount (signed IN/OUT) and bills (size of `voucherIds`) via an
aggregation pipeline. Pagination appends reuse the stored query, so infinite
scroll stays correct under any active sort. The client still runs
`sortLedgerTxns` after render — with a stable sort and matching comparators
this is idempotent on server-ordered rows and preserves the special same-day
statement ordering for date sorts. `voucherIds` is mapped to a lightweight
`voucher_count` on client entries so the bills comparator matches the server.

**Why.** Sorting only the loaded page window silently disagrees with
filtering, which is server-side — users read it as a global sort. Sort and
filter must compose over the full dataset.

**Where.** `financeNew/ledgerServerQuery.js`, `excelColMenu.js`,
`ledgerFilter.js`, `classicState.js` (`voucher_count`),
`api/financeMongo/services/ledgerList.js`, `api/finance/[...path].js`.
Do not reintroduce local-only sort refreshes; new sortable columns need a
server whitelist entry.

---

## 22. Petty Cash buckets + documents store merge semantics

**What.** Two related conventions:

1. **The finance documents store is merge-by-id, never replaced.**
   `applyMongoPacksToClassic({ vouchers })` merges the incoming page into
   `fnFinances().financeDocuments` by id. The store accumulates documents
   from multiple sources (first vouchers page, voucher-aggregates funding
   entries, individually fetched docs); a list page is not the universe, so
   absence means nothing. Replacing the array wipes funding-bucket documents
   and breaks linked-bills counts, attachment counts, and bucket lists —
   especially because the initial parallel loads race each other.

2. **Petty Cash funding rows are buckets of cash bills.** Rows where
   `is_cash_float`/`isBankPettyFunding` hold treat linked `transaction_id`
   documents as cash spends against that float. The Bills badge counts only
   cash bills (cheque bills excluded), and clicking it — or the bill action —
   always opens the bucket list first (`forceList`), never jumps straight
   into a single bill detail. Individual bill detail opens from the list.

**Why.** Users think of the funding line as a bucket ("cash bills uploaded
against this entity"), not as a row with one paperwork attachment.

**Where.** `financeNew/classicState.js` (merge), `financeNew/ledgerTable.js`
(`cashBillDocsForTxn`, `openLinkedBillsForLedgerTxn` `forceList`/`cashOutOnly`,
`openBillReceiptForLedgerTxn`). The ledger `Files` column sorts server-side
via a vouchers `$lookup` (direct receipt arrays + linked voucher attachment
arrays); expense-plan attachments live in the config doc and are not part of
the sort key.

---

## 23. Bill/receipt modal — two-pane layout with inline attachment preview

**What.** The shared cash modal (`_cash-modal.html`) in bill mode
(`cash-modal--bill`) lays out as two panes on desktop: attachments on the
left, the details form on the right, with the linked-payment strip and
footer spanning full width. Plain ledger expense/income (non-bill) flows
keep the original single-column layout — every layout rule is scoped to
`.cash-modal--bill`.

**Behavioral conventions:**

- The left panel hosts a **large inline preview viewer**
  (`#bill-attach-viewer`). Clicking an attachment card *selects* it into the
  inline viewer — it no longer opens the gallery directly. The full gallery
  (`viewAttachmentGallery`) opens from the expand button in the viewer bar,
  at the selected index (strip order == gallery order: kept attachments,
  then pending files).
- `portalState.billAttachSelectedKey` tracks the selection; it is validated
  against the item list on every `renderReceiptUI` and falls back to the
  first item. Item keys are `bill-<i>-<storage-key>` / `new-<i>-<name>-<size>`
  and ride on cards as `data-attach-item-key`.
- Saved attachments resolve through signed R2 URLs; pending `File` objects
  use object URLs (revoked on re-render). PDFs render in an `<iframe>`,
  images as contained `<img>`.
- `#cash-modal-mode-badge` shows "Edit mode"/"View mode" whenever
  `portalState.editingFinanceDocId` is set (maintained in
  `setBillModalReadOnly`); hidden in add flows.
- `.cash-modal-body` is `display: contents` normally but becomes the flex
  right column in bill mode — do not rely on it as a wrapper elsewhere.

**Where.** `financeApp/html/_cash-modal.html`, `financeNew/finances.js`
(`renderReceiptUI`, `renderBillAttachViewer`), bill-mode CSS in
`financeApp/finance-app.css` (search "Bill details modal — polished
two-pane layout").

---

## 24. Voucher wallet derivation — three flavors, resolved in precedence order

**What.** A bill/receipt's "wallet" (Bank/Cash) is not a single field — it is
derived from up to three sources, and both the wallet-column display
(`financeDocuments.js` row renderer) and the server-side `col_wallet` filter
(`finance-mongo.js` `listVouchers`) must resolve all three consistently:

1. **`payment_mode` field** — stamped only on Excel imports (`'BANK'`/`'CASH'`).
2. **Payment notes** — the UI writes `Cheque: <no>`, `Online: <ref>`,
   `Payment: Online`, `Payment: Cash` into `notes`. Note the `Online:` prefix
   shape: an early filter regex expected only `Payment: Online`, which is a
   format the UI never actually writes — online-paid bills were invisible to
   the Bank filter until the regex was extended (`^Online:`, multiline).
3. **Ledger linkage** — a voucher linked via `transaction_id` carries no
   payment note of its own; the wallet evidence lives on the ledger entry's
   `wallet` field. The server filter resolves BANK/CASH wallet ledger ids
   (`distinct`) and ORs `transaction_id in …`; the client display looks the
   txn up in `fnFinances().txns`.

Precedence: `payment_mode` → notes-derived mode → linked ledger wallet → `—`.
The linked-ledger clause applies only when the voucher carries **no**
overriding evidence (no stamped `payment_mode`, no payment notes) — otherwise
a cash-noted bill linked to a bank line would leak into the Bank filter while
displaying "Cash". Filter and column must always agree: whatever the row
displays is what the filter matches.

**Why.** Nearly all vouchers (171/176 in practice) are linked to ledger
entries, so without flavor 3 the wallet filter and column are empty for the
majority of rows. Filtering Bank historically returned only the handful of
imported rows (an August–September import batch), which looked like "only
September has bank records". Note the data consequence: many vouchers carry
`Payment: Cash` notes yet are linked to BANK ledger entries — per precedence
they display/filter as Cash (the note wins), whether or not the linkage was
correct data entry.

**Where.** Server filter: `api/finance-mongo.js` `listVouchers` (`col_wallet`
branch). Client display: `financeNew/financeDocuments.js` row renderer
(`walletLabel`) + `paymentModeFromNotes`/`paymentInfo` notes parsers.

**Testing.** Verify with: an imported row (payment_mode), a cheque bill, an
`Online: <ref>` bill, a cash bill, and a linked bill with empty notes — each
should show and filter under the correct wallet.

---

## 25. When to add a new pattern here

Before merging a PR that introduces a non-obvious data-flow or behavioral
convention (e.g. a new "auto-derive on null" field, a new cross-app sync
strategy), add a section to this file. Include:

- **What** the pattern does
- **Why** it exists (the problem it solves)
- **Where** it lives (files, functions)
- **Data model impact** (schema, API shape)
- **Testing considerations** (edge cases, what to verify)
- **Related patterns** (cross-references to other sections)

This keeps the collective mental model current for future agents who
shouldn't need to read every source file to understand how the system behaves.

## 22. AI bill extraction inbox (Evolyx bill_reader)

**Files:** `apps/new/api/integrationsMongo/billParseJobsStore.js`, `billParseService.js`,
`routes/billparse/jobs.js`, `apps/new/api/bill-parse-webhook.js`,
`apps/new/src/financeApp/pages/billUploads.js`.

The AI bill-uploads inbox (`/finance/bill-uploads.html`) mirrors the passbook-OCR pattern
(async Evolyx workflow + signed webhook callback), one job per file:

1. Client POSTs `{file: {name, mimeType, base64}}` to `/api/integrations/billparse/jobs`.
2. Server stores the file in R2 **immediately** (`expenses` folder) so the inbox survives
   sessions — assignment never re-uploads bytes, it references the stored key.
3. Evolyx completes async via `POST /api/bill-parse-webhook?job_id&token` (same token
   validation as passbook); `mapExtractionToBillFields` tolerantly unwraps the workflow's
   output (nested `data`/`result`, JSON strings, snake_case or camelCase keys) into
   `{amount, tax_amount, tax_percent, vendor_name, description, doc_date, invoice_number}`.
4. **Sync hedge:** if the execute response already contains extraction data, the job
   completes immediately without waiting for the webhook.
5. Filing is server-side: `action=create` builds a voucher through the standard
   `saveFinanceDocument` mutation path with the job's R2 key as a kept attachment;
   `action=assign` appends the file to an existing voucher's `attachment_urls` directly
   (never clobbering other fields). Jobs end in status `ASSIGNED`.

Config: the `bill_reader` external-connection row overrides workflow credentials; absent
that row, the service falls back to the `passbook_reader` connection's base URL + API key
(same Evolyx account) with the default bill-extraction workflow id. Webhook override URLs
shared with passbook get their leaf path swapped to `bill-parse-webhook` automatically.

---

## 26. Server-native API routing and module ownership

**Files:** `server/apiRouteDefs.js`, `server/apiRouter.js`, `server/apiRouterCore.js`,
`viteApiDev.js`, `apps/new/api/*-router.js`, `apps/new/api/finance/router.js`,
`packages/server/httpRequest.js`, `packages/shared/*`.

The production Node server does **not** discover API handlers from the filesystem.
Every public exact path or prefix is declared in `API_ROUTE_DEFINITIONS`, statically
imported in `server/apiRouter.js`, and invoked through the shared request adapter in
`server/apiRouterCore.js`.

Behavioral rules:

1. Domain routers derive subpaths from the real request URL. Do not introduce
   rewrite-state query parameters or hidden request fields to communicate routing.
2. Cross-domain utility endpoints outside the domain routers (for example
   `/api/storage`, the public webhooks) must be explicit exact entries in
   `server/apiRouteDefs.js`; do not hide them inside domain routers. Legacy flat
   `/api/<name>` integrations aliases were removed — all integrations traffic
   uses `/api/integrations/*`.
3. Runtime/server code imports shared pure helpers from `packages/shared` and
   server infrastructure from `packages/server`. It must not depend on implementation
   files under `classic/src` or browser source under `apps/new/src`.
4. Vite dev uses the same route definitions and invocation adapter as production.
   Vite SSR module loading is only a hot-reload mechanism, not a separate router.
5. Before deployment, `scripts/verify-hetzner-runtime.mjs` must prove that every
   module reachable from `server/index.js` is inside the runtime tree copied to
   Hetzner. This turns missing-file production failures into local deploy failures.

## Finance shell soft navigation

Finance pages live in ONE document (`apps/new/pages/finance/index.html` +
`apps/new/src/financeApp/shell.js`) with client-side routing under `/finance/*`.
Behavioral rules:

1. Page modules export `fragmentHtml` + `mount(ctx)` and never self-execute or
   boot auth — the shell owns boot, chrome, modals, routing, and chart cleanup.
2. Fragment-DOM wiring (buttons/tables inside the page fragment) must re-run on
   every mount because the DOM is rebuilt: guard with element-level
   `dataset.*Wired` on fragment elements, never module-level flags.
3. Document/modal-level wiring must bind exactly once per document: guard with
   `document.documentElement.dataset.*` flags. Delegated listeners survive page
   swaps because they match the live DOM at event time.
4. `document.addEventListener` inside per-mount wiring leaks one listener per
   visit — hoist it behind a documentElement-once guard and act on live DOM.
5. Query strings are read at mount time, never at module load — in the shell a
   module loads once but each navigation carries its own query.
   IntersectionObservers/ResizeObservers on fragment elements must be
   re-targeted (`disconnect()` + observe the live element) on every mount — a
   module-level observer keeps watching the dead element otherwise.
   Never use module-level flags or `document.body/documentElement` once-guards
   around fragment-element wiring — those guards survive the DOM they protect,
   leaving dead controls on revisit. When an init binds BOTH fragment elements
   and persistent modal elements (bank-recon), reset the modal DOM per mount
   (`refreshBankReconModals`) so the whole init can safely re-run instead of
   splitting the closure.
6. In-memory financeNew state persists across in-shell navigation; pack loaders
   (`force: false`) are no-ops after first use. Mutations still invalidate via
   `reloadFinancePacks`. The sessionStorage packCache only matters for the first
   load after a full reload.
7. Server and Vite both serve the shell for any `/finance/*` path, including
   legacy `.html` URLs — the router strips the suffix. New links must use
   extensionless paths.

## Server-side apartment read cache

`packages/server/apartmentCache.js` provides a process-local per-apartment cache
(`cachedApartmentRead` / `invalidateApartmentCache`). Behavior rules:

1. Only non-parameterized reads that are identical for all users of the
   apartment may be cached (finance: `boot`, `ledgerSummary`, `voucherAggregates`,
   `loadBilling`, `loadBankImports`, `listBankClassificationRules`; property: `state`;
   integrations: `connections`; identity: `dashboard-summary`).
   Paginated/filtered reads (ledger pages, voucher lists) are never cached, and
   neither is data with freshness requirements the funnels cannot invalidate —
   e.g. passbook OCR job status (updated by the external webhook, polled by
   clients) or `workspace-boot` access maps (user-specific, correctness-critical).
2. Correctness relies on mutation invalidation: every successful non-GET request
   through the finance router, `propertyHandler`, or `integrationsHandler` drops
   all cache entries for that apartment. The 60s TTL is only a backstop for
   writes that bypass the server (scripts, direct Mongo edits).
3. In-flight dedup: concurrent misses share one loader promise. Do not add
   per-request caching layers that bypass this dedup.
4. New mutation endpoints that write finance/property data outside those three
   funnels must call `invalidateApartmentCache(apartmentId)` explicitly.

When adding an endpoint, first look for the owning domain router. Add a new public
prefix or exact alias only when the endpoint does not belong under an existing
domain, then update `server/apiRouteDefs.js`, `server/apiRouter.js`,
`docs/ARCHITECTURE_NEW.md`, and regenerate `docs/REPO_MAP.md`.

---

## 27. NoBroker invoices raised — current charges vs arrears/totals

**Files:** `apps/new/src/financeNew/nobrokerInvoicesRaised.js`,
`apps/new/src/financeNew/financeAnalytics.js`,
`apps/new/src/financeNew/invoicesRaisedPage.js`,
`scripts/backfill-nobroker-late-charges.mjs`.

`nobroker_invoices.charges` is the canonical normalized amount map used by the
invoices-raised pivot, charts, invoice list, and collection-gap report. `raw` is
only the preserved spreadsheet snapshot and is not the reporting source.

Normalization rules:

1. Import current-period charge heads, including current late-payment charges
   (`DPC/LPC`, `Late payment charges`, `late fee` aliases) and cheque-dishonour
   fines. `DPC/LPC` is canonicalized to **`Late payment charges`**.
2. These adjustment columns can sit outside the positional charge-column window
   in NoBroker wide exports, so the importer explicitly resolves them by header
   name rather than relying only on column position.
3. Continue excluding opening arrears and non-charge columns: `DPC/LPC Arrears`,
   interest/interest arrears, SGST/CGST/IGST, taxable amounts, payable amounts,
   totals, advances, balances, and net/gross amount columns.
4. `total_raised` is the sum of normalized `charges`, not necessarily the raw
   NoBroker `Total` or `Payable Amount`. In particular, raw `Total` may exclude
   current late-payment charges while `Payable Amount` may also include arrears.
5. Existing rows imported before this rule can be normalized with
   `npm run backfill:nobroker-late-charges -- --dry-run` and then `--apply`.
   The script reads only the preserved `raw` columns and never treats arrears or
   tax columns as current charges.

When adding another NoBroker adjustment column, decide explicitly whether it is
a current-period invoice charge or an arrears/total/tax field before adding it
to the importer.

---

## 28. Reports pivot drilldown handoff

**Files:** `apps/new/src/financeNew/financeAnalytics.js`,
`apps/new/src/financeNew/invoicesRaisedPage.js`,
`apps/new/src/financeNew/ledgerFilter.js`.

Report pivot amount cells are source-row drilldowns, not just visual totals.
The pivot renderer emits structured `data-pivot-*` attributes for four scopes:

1. **cell** — row key plus exact month.
2. **row-total** — row key plus the visible month range.
3. **col-total** — exact month only.
4. **grand-total** — visible month range only.

Income/expense pivots hand these attributes to the ledger filter. The
invoices-raised pivot instead navigates to
`/finance/invoices-raised.html` with explicit query parameters:

- `charge` — canonical charge-head key, when the scope includes a row.
- `month=YYYY-MM` — exact month for cell/column-total scopes.
- `from=YYYY-MM&to=YYYY-MM` — inclusive visible range for row/grand totals.

The invoices page treats those query parameters as a temporary drilldown
filter: it compares them with the first seven characters of `billing_month`
(billing months are stored as `YYYY-MM-01`) and, when `charge` is present,
includes only rows where that normalized charge amount is non-zero. It also
makes the charge column visible in memory and labels the filter in the page
metadata. **Clear filters** removes both the manual column filters and the
pivot drilldown query state.

When adding another pivot target, prefer explicit query parameters parsed by
the destination page over shared mutable module state; MPAs load in separate
documents and must survive login redirects and full-page refreshes.

## 29. MPA entry modules must self-guard their auto-run

Rolldown (vite 8) merges modules into shared chunks by usage, not by page
boundary. Because shared app-shell modules (`appShell/routes.js`,
`appShell/chrome.js`, `appShell/workspaceBoot.js`) statically import
`financeApp/session.js` for route constants, the finance entry graph ends up
inside chunks that **every MPA entry also statically imports**. A shared chunk
executes in full when any module in it is imported — so an unconditional
top-level auto-run (e.g. `void main()`) in an entry module fires on **every
page of the site**, not just its own page.

This caused a production incident (2025-12): the finance shell booted on the
home dashboard, matched no finance route, fell back to mounting ledger (title
became "Ledger · CommunityHub" on `/`), and its boot logic reloaded the
document every ~3 seconds.

**Rule:** any MPA entry module with a top-level auto-run must first verify it
is running in its own document. The finance shell does this in
`apps/new/src/financeApp/shell.js` by checking the `data-finance-app`
attribute baked into its own HTML template (falling back to the `/finance`
path prefix):

```js
if (document.documentElement.dataset.financeApp === '1' || location.pathname.startsWith('/finance')) {
  void main()
}
```

When adding a new MPA entry: either embed a marker attribute in the page's
HTML template and gate the auto-run on it, or gate on the pathname. Never rely
on "this module is only imported by its own entry" — chunk merging violates
that assumption.

Separately, prefer keeping entry-only modules (shell boot, page mounters) out
of the import graph of shared app-shell modules. Static imports of
`financeApp/*` from `appShell/*` are what pulled the finance entry graph into
the shared chunk in the first place; treat that as a smell even though the
guard now prevents incorrect execution.

## 30. NoBroker invoices — server-driven table, slim API, lazy raw snapshots

The invoices-raised table is **fully server-driven**: filtering (the expression
grammar `>1000` / ranges / substrings), the fixed sort (month desc, unit numeric
asc), pagination, filtered counts and raised sums all happen in the list API
(`nbMatchesFilter`/`nbColumnValue` in `finance-mongo.js` — ported verbatim from
the former client implementation). The client only renders loaded pages,
debounces filter inputs into refetches, and appends pages via infinite scroll.
Do NOT reintroduce client-side filtering of a full-history download; when
adding a column, teach `nbColumnValue` how to extract it.

Query params: `limit`/`offset`, `f_<colkey>=<expr>` per column filter,
`drill_charge`/`drill_from`/`drill_to`/`drill_month` for the reports pivot
handoff, `id` for a single row with raw, `include_raw=1`, `raw_keys=1`.
The router forwards `f_*`/`drill_*` params via a prefix passthrough.

`GET /api/finance/nobroker` excludes the `raw` spreadsheet snapshot by default
(Mongo projection `{ raw: 0 }`) because raw is ~55% of the row payload and only
powers opt-in display features. Modes:

- **Default (slim)** — all normalized fields incl. `resident_name`, `charges`,
  `total_raised`. Used by the invoices-raised table, reports, property units.
- **`include_raw=1`** — full rows. The invoices-raised page passes this on page
  fetches whenever any `raw:` column is visible, so raw values only ever cost
  one page of rows. The details modal instead lazy-fetches its single row by
  `id` (which always includes raw).
- **`raw_keys=1`** — server-side aggregation returning the distinct raw key
  set only (~1kB). Powers the "All Excel columns" picker group without
  shipping any row data; fetched eagerly at page init since it is tiny.

`resident_name` is denormalized at import time from raw alias columns
(`RESIDENT_ALIASES` in `nobrokerInvoicesRaised.js`); legacy rows were backfilled
by `scripts/backfill-nobroker-resident-names.mjs`. Client code must NOT dig
through `row.raw` for names — use `resident_name` only.

The pack cache (`packCache.js`) strips `raw` before persisting nobroker rows to
sessionStorage, so lazily merged blobs never re-enter the cache.

**Query-param allowlist caveat:** `apps/new/api/finance/router.js` builds its
query object from an explicit `getQueryParam` allowlist — new query params MUST
be added there or they are silently dropped (this once broke the `unit_number`
filter on the property units page).

## 31. Dense data tables must fit the viewport — wrap, cap, and overflow-menu actions

Wide data grids (bills table: 11 columns) must fit the page width at normal
desktop resolutions (down to ~1024px content windows) — no page-level horizontal
overflow, no internal table scroll. Techniques used on the bills table
(`#fn-subview-finance-docs`, `financeDocuments.js`):

- **Long unbreakable tokens** (bank UPI/NEFT narrations like
  `eTXN/To:257010100009451/Water` in payment refs) blow out column min-content.
  The particulars/payment cells use `overflow-wrap: anywhere` plus `max-width`
  caps so they wrap instead of forcing the table wide.
- **Row actions overflow menu:** never show more than 2–3 inline row buttons.
  The bills table keeps link/unlink + view inline and puts the rest (attach,
  cash float, edit, delete) in a per-row `⋮` kebab menu
  (`.fdoc-attach-menu.fdoc-row-menu`, fixed-position, closes on outside
  click/Escape). Menu items keep the same `data-fdoc-*` attributes so the
  existing tbody click delegation handles them unchanged.
- **Actions cell:** `white-space: nowrap; width: 1%` — shrink-to-fit column
  that never wraps or stretches.
- **Narrow desktops (768–1150px):** media query drops the redundant wallet
  column (derivable from the payment-mode cell) and tightens padding/caps.
  Prefer dropping genuinely redundant columns over shrinking everything.

When adding columns to dense tables, verify fit at 1024/1280/1440 — column
min-contents (including header labels with filter carets) are what overflow,
not preferred widths.

### Ledger table (`#fn-subview-ledger`) — fixed layout, pins are exact

The ledger grid (`ledgerTable.js`, `.bank-recon-table--ledger`) uses
`table-layout: fixed; width: 100%` — column widths come **only** from the
`width` on the header `th` cells, and content can never force a column wider.
Do not use auto layout here: it distributes viewport slack proportionally into
flexible content columns (the description ballooned to 420px+) and ignores
cell `max-width` caps.

- Every column's width is pinned in `style.css` / overridden ledger-scoped in
  `ledgerSync.css` **with element-qualified selectors** (`th.`/`td.` prefixes —
  the generic pins are element-qualified, so plain class selectors lose the
  cascade). `min-width`/`max-width` are irrelevant in fixed layout.
- The description and classify (category/vendor) columns are `width: auto` —
  fixed layout splits leftover viewport width equally between them, so both
  grow on wider screens. Every other column must be pinned or the widths
  won't sum at every size.
- **Headers must carry the same `--*` modifier class as the body cells** —
  fixed layout reads widths from the header row only. The passbook column once
  collapsed to 84px because its `th` only had `--num` while the `td`s had
  `--passbook`.
- The description is single-line `text-overflow: ellipsis` (full text in the
  `title` tooltip) — bank narrations are long unbreakable tokens that otherwise
  wrap rows to 4-5 lines. Clicking the description toggles
  `.ledger-desc-text--open` (pre-wrap expansion) via the tbody delegation.
- The table shell (`#ledger-table-shell`) is `overflow: visible` — scrolling
  happens at the page (`.content-view`) level, per design; the sticky `thead`
  sticks within `.content-view` as scroll container.
- Row actions are progressive: bill + edit + `⋮` menu always inline; cash
  float steps inline at ≥1151px, omit-from-reports + delete at ≥1440px
  (`.ledger-row-extra--*` buttons, `display: none` below the breakpoints).
  The actions column pin grows per breakpoint (7.25/9.25/13.25rem) to match
  the visible count. Inline extras reuse the menu-item classes
  (`ledger-cash-float-btn` etc.) so the `closest()`-based delegation handles
  them unchanged, and the `⋮` menu always carries every action.
- Narrow desktops (768–1150px) shrink the passbook/date/type/desc pins.

## 32. Finance page loads — server-enriched rows, no data-pack waterfalls

Finance MPA pages must not waterfall multiple collection dumps on mount.
The ledger page load is exactly three parallel calls — `boot` (memory-cached
server-side per apartment, invalidated on any mutation), `ledger` (one page
of rows), `ledger/summary` (KPI cards). Rules that keep it that way:

- **Rows arrive self-contained.** `loadLedgerPage` server-side joins each
  row's matched bank statement line onto `row.bank_line` (match state,
  passbook/computed balance, mismatch flag, order/OCR indexes) using a slim
  projection and the same live opening-balance walk the client used to run —
  recon badges, the passbook column, and OCR row numbers render without the
  bank_imports pack. Never reintroduce a full client-side collection dump
  for data that is a static or walk-computable fact of the row.
- **Feature-gated lazy loads.** The full imports pack loads only if the user
  enables the passbook row-order column (same-day reorder peers genuinely
  need every statement line); billing invoices load only when the maintenance
  allocation editor opens. The Bank Sync page loads its own packs.
- **`boot` carries no collection counts** — they cost five count scans per
  cold boot and fed nothing but a legacy debug string.
- **Expensive derived state is cache-wrapped.** `computeLedgerRunningBalances`
  rescans the whole ledger + imports; it is wrapped in `cachedApartmentRead`
  (mutation-invalidated) — otherwise a stuck `needsRecalc` flag makes every
  infinite-scroll page rescan everything.
- Endpoint implementations fire independent queries in one `Promise.all`
  batch — sequential round trips are the dominant latency cost when server
  and Atlas are in different regions.

## 33. Office-staff bills capture mode — enter-only, server-enforced

**What.** Users whose finance access is bills-entry without docs-manage
(`accounts.bills_entry` permission → `accounts` CRUD `create`/`read` only, no
`update`/`delete`) get a capture-only Bills & receipts experience: upload files,
create bills/receipts manually, edit or attach **only while a document is still
unlinked**. Everything managerial — link/unlink, delete, Excel import, AI
extraction uploads, cash-float operations, bulk actions — is denied.

**Where.**

- `financePermissions.js` — `isStaffBillsOnly()` = can-enter && !can-manage
  (`canCrud('accounts','create')` && !`canCrud('accounts','update')`). This is
  the single client-side predicate.
- `financeApp/shell.js` — `financeUserIsOfficeStaffOnly()` reuses
  `isStaffBillsOnly` (portalState-backed; the sessionStorage ctx mirror is not
  reliable at routing time). Every finance route resolves to `docs` for these
  users and the URL is corrected with `replaceState`.
- `financeDocuments.js` — rows render edit/attach menu items only when
  `manage || (staffOnly && status !== 'linked')`; select column hidden in staff
  mode; linked rows are read-only for office staff once a manager files them.
- Server (`finance-mongo-mutations.js`) — `saveFinanceDocument` strips link
  fields for non-managers and rejects edits to linked docs; link/unlink/import
  mutations require `accounts.docs_manage`; billparse/AI job endpoints require
  `accounts.edit`. Client gating is UX only — the server is the enforcement
  boundary.

**Why.** Office staff capture paperwork at the source; managers reconcile.
Because categories/links are plain strings and ledger linkage is financial
truth, capture and reconciliation are separate trust levels.

## 34. The `hidden` attribute must win over author CSS — global reset required

**What.** `shell.css` carries `[hidden] { display: none !important; }` and it
is load-bearing, not cosmetic. Any author rule that sets `display` on a class
(`.btn`, flex rows, icon buttons) silently beats the UA `[hidden]` stylesheet,
so elements stay visible even with the attribute present.

**Why it matters.** The entire capability-gating system (`data-cap` /
`refreshCapabilityGates` in `capUi.js`) hides elements by setting
`el.hidden = true`. Without the reset, **all capability gates are visually
inoperative** — buttons render and remain clickable even though the attribute
is set. Symptom: staff-mode or permission-gated UI "looks" ungated while DOM
inspection shows `hidden` correctly applied. Before this reset the codebase
patched case-by-case (`.qc-shell[hidden]`, `.fdoc-attach-menu[hidden]`, …);
those patches are consistent with the global rule, not a replacement for it.

**When adding CSS:** never rely on the bare attribute beating a class display
rule; if you write `display` on a component class, the global reset already
protects `hidden` — do not override it back with equal-or-higher specificity.

## 35. Reports period selection — FY-aware, cache keys must include the range

**What.** Financial reports default to the **current Indian financial year
(April–March)** — not a rolling 6-month window. The period picker lives in the
page header (accent-lifted chip, right side), not buried in the settings panel.
Values: `fy:<startYear>` (e.g. `fy:2026` = Apr 2026–Mar 2027) or `roll:<n>` for
rolling windows. FY mode includes the year’s future months — that is
intentional: the report is a full-year frame with year-to-date data.

**Chain.** Client `periodMonths()` → `startMonth`/`endMonth` (YYYY-MM) query
params → `finance/router.js` **query whitelist** → `bodyPatch` →
`finance-mongo-reports.js` `buildMonthRangeFromKeys()` (capped at 48 months,
falls back to rolling count when absent/invalid). Server returns the explicit
`months` array; every downstream renderer (pivots, charts, Excel export,
drilldowns) consumes `pack.months`, so they follow the period automatically.

**Two non-obvious failure points** (both bit during implementation):

- `analyticsQueryKey` (`packCache.js`) must include `startMonth`/`endMonth`.
  It canonicalizes the cache key — any param it drops causes the session pack
  cache to return the wrong period’s data *silently, without a network call*.
  Rule: **every new report parameter must be added to the query key**, or the
  cache will swallow it.
- `finance/router.js` whitelists query params explicitly — a param not added
  there never reaches the report body. Same for `fetchFinanceNewReport` in
  `financeNew/api.js`. Three places must move together: api.js query builder →
  router whitelist → router bodyPatch.

## 36. Cross-region Atlas round trips dominate mutation latency — batch, project, cache

**Problem.** Mongo Atlas is cross-region from the server; a single small query costs
~60ms and scanning `bank_imports` (44 docs with raw statement text) costs ~250ms.
Mutation chains like bank-line posting run 12-15 *sequential* round trips, which
structurally costs 2-4s regardless of data size. Never reason about mutation
performance in terms of "small data" — count round trips and payload sizes.

**Conventions** (enforced in `finance-mongo-mutations.js`, `ledgerBalances.js`, `rbacMongo/service.js`):

1. **RBAC resolution is cached for 5s** (`resolveRbacForUser`). Every authenticated
   request resolved the same user+apartment 2-3× before. Role/permission/policy
   mutations call `invalidateRbacCache()` — always invalidate when adding new
   RBAC-writing paths. First resolution ~460ms, cached ~0ms.
2. **Project every repeated scan.** `loadBankLedgerChronological` fetches only the
   fields the balance walk needs (entries: amount/type/date/running_balance_after;
   lines: transaction_id/line_date/line_order/source_row_index). Loader dropped
   ~500ms → ~150ms. When adding a scan inside a mutation chain, project first.
3. **Pass found documents forward.** `createTxnFromBankLine` already scans imports
   to find the line — it forwards the hit (`body._lineHit`) so `matchBankLine` /
   `updateLine` never re-scan. Don't re-query for what the caller already loaded.
4. **Positional array updates for bank lines.** `updateLine` uses
   `arrayFilters` (`lines.$[elem].<field>`) instead of rewriting the entire lines
   array — a full import document can carry hundreds of lines of OCR text.
5. **No intermediate config writes.** The inline dirty-mark + recalc flow computes
   the dirty window in memory and passes it (`dirtyFromOverride`/`configOverride`)
   into the recalc, which persists the final `ledgerBalance` once. The dirty marker
   is only written when the recalc itself fails (recovery flag for the next boot).

**Measured (apartment with 885 ledger rows / 44 imports, warm):**
`saveTransaction` + inline recalc ~370-480ms (was ~1100ms+); `matchBankLine`
with forwarded hit ~2 small writes; full recalc 352ms.

Files: `apps/new/api/finance-mongo-mutations.js`, `apps/new/api/financeMongo/services/ledgerBalances.js`,
`apps/new/api/rbacMongo/service.js`.

## 37. Auth identity precedence — mongo session vs firebase session must never coexist

Two auth systems (email/password mongo sessions in `ch_mongo_session`, Firebase
social/passwordless) can both hold valid sessions in the same browser. Whichever
wins `primeAuthSessionFromUrl` silently decides the identity — including stale
tokens from a previous login as a different user, which then post *their* cookie
to the server (RBAC correctly evaluates the wrong user → confusing 403s).

**Conventions** (`packages/auth/authClient.js`):

1. Login flows are mutually exclusive: mongo password login signs out Firebase;
   Firebase redirect completion clears the mongo session.
2. On restore, if both exist the newer one wins (mongo-session timestamp vs
   firebase sign-in time) — the loser is cleared/signed out. Never let both survive.
3. The workspace boot cache (`sessionStorage`) survives reloads within a tab, so
   `hydrateWorkspaceSession` validates the cached `userId` against
   `getAuthAppUserId()` before trusting it — a sign-out/sign-in switch in one tab
   must not hydrate the previous user's capabilities.

Files: `packages/auth/authClient.js`, `apps/new/src/appShell/workspaceBoot.js`,
`apps/new/src/authClient.js` (re-export shim).

## 38. Merging duplicate bills/receipts — attachments coalesce, rows never lose files

Office capture often produces duplicates (same bill uploaded twice). The docs table
bulk bar has a **Merge** action (enabled at 2+ ticked rows, cap `accounts.docs_manage`,
server requires `accounts.edit`).

**Rules** (`mergeFinanceDocuments` in `finance-mongo-mutations.js`):

1. The user picks a **survivor** row in the merge dialog; its text fields prefill the
   editable inputs (date, amount, vendor, category, description) and the submitted
   overrides win. Other rows are deleted.
2. **Attachments coalesce** onto the survivor, deduped by object key — files are never
   deleted in a merge (unlike `saveFinanceDocument` removeAttachments flow, which does
   delete unreferenced R2 objects).
3. Same-kind only — bills and receipts cannot merge. At most **one** ledger link across
   all rows: if two rows link to different ledger entries the merge is refused (client
   and server both validate) — unlink first.
4. Expense-plan refs on absorbed rows **retarget to the survivor** when it has no plan
   ref of its own; otherwise they clear (same semantics as delete).
5. Ledger `voucherIds` back-references: merged ids pulled, survivor added.
6. The survivor records `merged_document_ids` for audit.

Files: `apps/new/api/finance-mongo-mutations.js`, `apps/new/src/financeNew/financeDocuments.js`,
`apps/new/src/financeApp/html/docs.html` (modal + bulk button).

> **Trap — a new finance mutation requires FOUR registrations, all easy to miss:**
> 1. `case` in `runFinanceMongoMutation` (`apps/new/api/finance-mongo-mutations.js`)
> 2. REST path mapping in `resolveRoute` (`apps/new/api/finance/router.js`) — exported
>    pure function; verify with a one-line node probe before deploying
> 3. Action→URL entry in `routes` (`apps/new/src/financeNew/api.js`) — its absence throws
>    `Unknown Finance-New mutation` client-side before any network call
> 4. `MUTATION_PACKS` cache-invalidation entry (`apps/new/src/financeNew/mongoMutations.js`)
>
> Same whitelist family as §35. When adding a mutation, copy an existing sibling end to
> end — grep its action name across the repo and touch every hit.

## 39. Petty-cash pool is symmetric — deposits are petty-flagged bank credits

The kitty is a single fungible cash pool. Cash is never tracked by provenance in the
math; directional ledger rows do all the work:

```
kitty = opening + Σ(bank debits flagged/cat Petty Cash)   ← withdrawals fund it
      + cash receipts + Petty Inflow top-ups              ← cash in
      − cash expenses                                     ← cash out
      − Σ(bank credits flagged/cat Petty Cash)            ← deposits back to bank
```

**Rules:**

1. **A bank credit reduces the kitty simply by being petty-flagged** (`is_cash_float`)
   or cat `Petty Cash` — full amount, no linking, no modal. The wallet-icon button on
   any ledger row toggles the mark; `markLedgerAsCashFloat` sets cat `Petty Cash`
   unless `set_petty_cash_cat: false`.
2. **Receipt linkage is provenance-only.** Cash receipts count into the pool gross from
   entry; they are never subtracted when linked. Subtracting them *and* counting the
   deposit row would double-count the outflow.
3. The legacy deposit modal (link receipts + `cash_desk_deposit`) still works: it now
   also flags the credit row automatically, and rows counted as petty deposits are
   excluded from the legacy `deskDeposits` subtraction — never both.
4. Direction guards matter everywhere: funding filters (`type OUT`) and deposit filters
   (`type IN`) must both be explicit — the aggregates query loads both directions.
5. Server `voucherAggregates` returns parallel `fundingEntries` + `depositEntries`
   arrays so off-page rows (beyond the 50-row ledger page) still count in the pool.

Files: `apps/new/src/financeNew/cashFloatPredicates.js` (`isBankPettyDeposit`),
`cashFloat.js` (`computeCashFloatStore.deposits`), `financeDocuments.js`
(`computeBillsCashFloatSummary`), `api/finance-mongo.js` (aggregates).

## 40. Amount/tax mini-table — anchored recompute, never invent tax

The taxable/tax%/tax₹/total table (`taxAmountTable.js` — bill modal, expense plan) is
**not** a symmetric fill-any-two solver: that model invents tax from rounding noise or
stale prefill (total 40000 + stale base 39996 → phantom ₹4 tax).

**Anchored model:**

1. Between base and total, **whichever the user touched last is the anchor**; the other
   derives. Default anchor is total — people type the invoice total.
2. Between tax% and tax₹, whichever touched last is the tax source; the other derives.
3. **Tax is never auto-created** — untouched tax inputs mean 0%.
4. Programmatic writes don't fire input events (no compute cycles); anchor state is
   keyed by the total element in a WeakMap because `fill`/`reset` receive fresh object
   literals at call sites — element identity is the only reliable join.
5. `fill` re-anchors to the saved record (total anchored, non-zero tax counts as
   user-intended); `reset` clears anchors.

Files: `apps/new/src/financeNew/taxAmountTable.js`.

## 41. Bill↔ledger linking is many-to-one; mirror correction is 1:1-only

**Rule.** A bank ledger row can host any number of bills/receipts (`voucherIds` is
an array, server links with `$addToSet`/`$each`). Petty-cash buckets are the same
mechanism. Nothing in the data model is 1:1.

**Mirror correction.** `linkFinanceDocuments` copies the ledger amount onto a bill
**only** when (a) exactly one document is linked in the call, (b) the txn is OUT and
not a funding txn, and (c) the txn's `voucherIds` is currently empty — i.e. a genuine
1:1 the user is correcting. Linking a second bill never rewrites amounts; a multi-id
link never mirrors. Do not widen this.

**UI paths.** (1) Docs table bulk cluster — tick unlinked rows → Link (contextual).
(2) Ledger row bill button → "Link existing" attach picker is a **multi-select**:
rows toggle, the sticky footer compares the ticked docs' total against the payment
amount (matches / short / over chip), and one Link click posts all ids in a single
mutation. Selections survive searches because the candidate pool is cumulative.
Files: `apps/new/api/finance-mongo-mutations.js` (`linkFinanceDocuments`),
`apps/new/src/financeNew/financeDocuments.js` (`openAttachDocsToLedgerModal`,
`syncAttachBar`, `renderAttachDocCandidateRows`).
