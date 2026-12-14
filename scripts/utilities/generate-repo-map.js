#!/usr/bin/env node
/**
 * generate-repo-map.js
 *
 * Generates docs/REPO_MAP.md by scanning the repository structure of the
 * CommunityHub / ApartmentMaintenance app (Vite + vanilla JS + Supabase SPA):
 *   - src/   : frontend feature modules, views, routing
 *   - apps/new/api/ + server/   : explicit server-native API runtime
 *   - scripts/, docs/, public/
 *   - supabase_*.sql migrations at the repo root
 *   - Routes & views derived from src/navigation.js
 *
 * Usage:
 *   node scripts/utilities/generate-repo-map.js
 *   npm run generate-repo-map
 *
 * Requirements: Node.js >= 18
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { API_ROUTE_DEFINITIONS } from '../../server/apiRouteDefs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const OUTPUT_PATH = path.join(ROOT, 'docs', 'REPO_MAP.md');

const EXCLUDED = [
  'node_modules',
  '.git',
  '.DS_Store',
  'dist',
  'build',
  '.next',
  'coverage',
  '.npm-cache',
  'test-results',
  'playwright-report',
  '__pycache__',
  '.cache',
  '.env.local',
];

// --- Filesystem helpers ---

/** Recursively list files/dirs (relative to baseDir), excluding noise dirs. */
function listFiles(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (EXCLUDED.includes(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const rel = path.relative(baseDir, fullPath);
    if (entry.isDirectory()) {
      results.push({ type: 'dir', path: rel, name: entry.name, children: listFiles(fullPath, baseDir) });
    } else if (entry.isFile()) {
      results.push({ type: 'file', path: rel, name: entry.name });
    }
  }
  return results.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function renderTree(files, prefix = '') {
  let out = '';
  files.forEach((f, i) => {
    const last = i === files.length - 1;
    const conn = last ? '└── ' : '├── ';
    out += prefix + conn + f.name + '\n';
    if (f.type === 'dir' && f.children && f.children.length) {
      out += renderTree(f.children, prefix + (last ? '    ' : '│   '));
    }
  });
  return out;
}

/** List immediate file names in a directory (relative), excluding noise. */
function listFileNames(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !EXCLUDED.includes(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Count files of a given extension (recursive). */
function countExt(dir, ext) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (EXCLUDED.includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(ext)) n += 1;
    }
  };
  walk(dir);
  return n;
}

// --- Curated descriptions ---

/** One-line descriptions for key src/ feature modules (fallback = filename). */
const SRC_DESCRIPTIONS = {
  'main.js': 'Entry point / primary boot sequence & view coordination',
  'mainBoot.js': 'Shared boot helpers (access mappings, resident rendering, apartment options)',
  'store.js': 'Central state (portalState) + Supabase client + pullState hydration',
  'stateLoader.js': 'Domain loaders & STATE_DOMAINS registry for partitioned state',
  'navigation.js': 'Modules, pages, routing & permission gating (NAV_MODULES)',
  'authClient.js': 'Auth client & session handling',
  'authShell.js': 'Auth UI shell',
  'socialAuth.js': 'Social provider sign-in (Google / Microsoft)',
  'dbClient.js': 'Supabase client + apartment state fetch',
  'apiJson.js': 'API JSON request helpers',
  'ms-callback.js': 'Microsoft (MSAL) auth redirect callback',
  'registry.js': 'Parking & vehicle registry (offline-first) + analytics',
  'allocation.js': 'Parking slot allocation',
  'vehicleAudit.js': 'Vehicle audit log & badge refresh',
  'parkingImport.js': 'Parking data import',
  'parkingOps.js': 'Parking operations UI refresh',
  'parkingReconcileUi.js': 'Parking reconciliation UI',
  'gateWizard.js': 'Gate wizard / visitor check-in flow',
  'visitors.js': 'Visitor log UI',
  'visitorApprovals.js': 'Visitor approvals workflow',
  'visitorGate.js': 'Gate-side visitor handling',
  'securityPortal.js': 'Security gate portal (gate desk / visitor log / passes)',
  'residents.js': 'Residents CRUD',
  'residentView.js': 'Resident detail view',
  'residentPortal.js': 'Resident self-service portal subviews',
  'residentImport.js': 'Resident import (Excel/CSV)',
  'residentLinks.js': 'Resident ↔ unit link admin',
  'unitDirectory.js': 'Unit directory (block/bhk/area)',
  'unitTransitions.js': 'Move-in / move-out transition wizard',
  'transitionFees.js': 'Transition fee computation',
  'finances.js': 'Cash & bank ledger engine + processFinances',
  'financeApi.js': 'Finance API client',
  'financeAnalytics.js': 'Finance reports & analytics',
  'financeDocuments.js': 'Bills & receipts document management',
  'financeReportsExport.js': 'Export finance reports (Excel)',
  'bankReconciliation.js': 'Bank reconciliation UI',
  'bankClassificationRules.js': 'Bank statement classification rules',
  'generalLedger.js': 'General ledger entry management',
  'ledgerBalance.js': 'Ledger balance computation',
  'ledgerColumnMapping.js': 'Ledger column mapping for imports',
  'ledgerDisplayRows.js': 'Ledger table row rendering',
  'ledgerExport.js': 'Ledger export',
  'ledgerFilter.js': 'Ledger filtering',
  'ledgerOAuth.js': 'Bank OAuth connections for ledger sync',
  'ledgerSheetRegion.js': 'Spreadsheet region detection',
  'ledgerSpreadsheetSync.js': 'Spreadsheet sync panel (admin-sync)',
  'ledgerStatementContext.js': 'Bank statement context helpers',
  'ledgerSyncApply.js': 'Apply ledger sync rows',
  'ledgerSyncImport.js': 'Ledger sync import',
  'ledgerSyncJournal.js': 'Ledger sync journal',
  'ledgerSyncLog.js': 'Ledger sync run log',
  'ledgerSyncRunAudit.js': 'Ledger sync run audit UI',
  'ledgerTable.js': 'Ledger table rendering',
  'ledgerTransform.js': 'Ledger row transform helpers',
  'ledgerTxnLocal.js': 'Local (offline) ledger transactions',
  'cashFloat.js': 'Cash float management',
  'duesAging.js': 'Dues aging report',
  'payments.js': 'Payments / collections',
  'expenseCategories.js': 'Expense categories',
  'expensePlan.js': 'Expense plan & recurring items',
  'invoicePdf.js': 'Invoice PDF generation & share',
  'maintenanceBilling.js': 'Maintenance billing engine + invoices page',
  'billingHeads.js': 'Maintenance charge heads',
  'billingGroups.js': 'Billing groups & group units',
  'billingBatches.js': 'Billing batch history',
  'penaltyRules.js': 'Maintenance penalty rules',
  'invoicesRaisedPage.js': 'Invoices-raised list page',
  'nobrokerInvoicesRaised.js': 'NoBroker invoices-raised list',
  'passbookEvolyx.js': 'Evolyx passbook job handling',
  'passbookJobImportAnalysis.js': 'Passbook job import analysis',
  'microsoftExcelPush.js': 'Push finance data to Excel via Microsoft Graph',
  'externalConnections.js': 'External connections / Integrations client',
  'externalFetch.js': 'External fetch helpers',
  'admin.js': 'Setup subview switching & admin helpers',
  'uiMode.js': 'Classic (Postgres) vs New (Mongo) UI mode',
  'moduleAccess.js': 'Module-level access / isModuleEnabled',
  'moduleAccessAdmin.js': 'Module access admin panel',
  'pageAccess.js': 'Page-level access',
  'pageAccessAdmin.js': 'Page access admin panel',
  'pageAccessResolve.js': 'Page access route resolution',
  'accessLocks.js': 'Access lock guard (HMR-safe)',
  'accessRequests.js': 'Access request handling',
  'accessSync.js': 'Access user directory sync',
  'rbac.js': 'RBAC: roles, permissions, effective-role resolution',
  'rbacMatrix.js': 'RBAC permission matrix UI',
  'capabilities.js': 'Named action capabilities for new screens (can / assertCan)',
  'rbacMongoClient.js': 'Client Mongo RBAC writes (New UI)',
  'activityAudit.js': 'Activity audit log page',
  'staffNotifications.js': 'Staff notifications UI',
  'noticeDelivery.js': 'Notice delivery',
  'noticeEditor.js': 'Notice editor',
  'notices.js': 'Notices feature',
  'emailOutbox.js': 'Email outbox',
  'dashboard.js': 'Dashboard render',
  'blockFilter.js': 'Block filter helper',
  'buttonBusy.js': 'Busy-state button helper',
  'counter.js': 'Counter helper',
  'flatPicker.js': 'Flat (units) picker helper',
  'portfolio.js': 'Portfolio rollup view',
  'bulkCollectionImport.js': 'Bulk collection import',
  'bulkInvoiceImport.js': 'Bulk invoice import',
  'classifyCombobox.js': 'Classification combobox',
  'classifyOptions.js': 'Classification options',
  'syncCodeEditor.js': 'Sync code editor',
  'style.css': 'Global styles',
  'dashboard.css': 'Dashboard styles',
  'financeMobile.css': 'Mobile finance styles',
  'securityPortal.css': 'Security portal styles',
  'gateWizard.css': 'Gate wizard styles',
  'ledgerSync.css': 'Ledger sync styles',
  'moduleAccess.css': 'Module access styles',
  'notices.css': 'Notices styles',
  'pageAccess.css': 'Page access styles',
  'visitors.css': 'Visitors styles',
};

const API_DESCRIPTIONS = {
  passbookWebhook: 'Passbook OCR callback webhook (public, token validated)',
  billParseWebhook: 'Bill parsing OCR callback webhook (public, token validated)',
  storage: 'File storage upload/download/signing (R2/S3-compatible)',
  legacyExternalConnections: 'Legacy exact alias for external provider connections',
  legacyPassbookJobs: 'Legacy exact alias for passbook OCR jobs',
  legacyPassbookParse: 'Legacy exact alias for passbook parse submission',
  legacyExternalProxy: 'Legacy exact alias for authenticated external proxy',
  legacyOauthMicrosoft: 'Microsoft OAuth token exchange/store',
  legacyOauthService: 'OAuth service-account/domain validation helper',
  auth: 'Auth domain (session cookie + Mongo password login)',
  identity: 'Identity/admin domain (RBAC, workspace boot, dashboard summary)',
  finance: 'Finance domain REST router',
  property: 'Property domain REST router',
  integrations: 'Integrations domain REST router',
  activity: 'Activity audit domain REST router',
};

/** Extract route → label → view → subview from src/navigation.js pages. */
function extractRoutes() {
  const navPath = path.join(ROOT, 'classic/src/navigation.js');
  if (!fs.existsSync(navPath)) return [];
  const src = fs.readFileSync(navPath, 'utf8');
  const routes = [];
  // Matches page definitions (have route + label); route-only navEntries are skipped.
  const re =
    /route:\s*'([^']+)'\s*,\s*label:\s*'([^']+)'\s*,[^}]*?view:\s*'([^']+)'(?:\s*,\s*subview:\s*'([^']+)')?/gs;
  let m;
  while ((m = re.exec(src)) !== null) {
    routes.push({ route: m[1], label: m[2], view: m[3], subview: m[4] || '' });
  }
  const seen = new Set();
  return routes.filter((r) => (seen.has(r.route) ? false : (seen.add(r.route), true)));
}

function mdTable(headers, rows) {
  const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${r.map(esc).join(' | ')} |`).join('\n');
  return `${head}\n${sep}\n${body}`;
}

function gather() {
  const srcTree = renderTree(listFiles(path.join(ROOT, 'classic')))
    + '\n--- apps ---\n'
    + renderTree(listFiles(path.join(ROOT, 'apps')))
    + '\n--- packages ---\n'
    + renderTree(listFiles(path.join(ROOT, 'packages')));
  const apiTree = renderTree(listFiles(path.join(ROOT, 'apps/new/api')));
  const serverTree = renderTree(listFiles(path.join(ROOT, 'server')));
  const scriptsTree = renderTree(listFiles(path.join(ROOT, 'scripts')));
  const docsTree = renderTree(listFiles(path.join(ROOT, 'docs')));
  const publicTree = renderTree(listFiles(path.join(ROOT, 'public')));

  const srcFiles = [
    ...listFileNames(path.join(ROOT, 'classic/src')).map((f) => `classic/${f}`),
    ...listFileNames(path.join(ROOT, 'apps/new/src')).map((f) => `new/${f}`),
  ];
  const srcRows = srcFiles.map((f) => [
    f.startsWith('classic/') ? f : `apps/${f}`,
    SRC_DESCRIPTIONS[f.split('/').pop()] || f.replace(/\.(js|css)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2'),
  ]);

  const apiRows = API_ROUTE_DEFINITIONS.map((definition) => {
    const paths = [
      ...(definition.exact || []),
      ...(definition.prefixes || []).map((prefix) => `${prefix}/*`),
    ].join(', ');
    return [paths, API_DESCRIPTIONS[definition.key] || definition.module];
  });

  const sqlMigrations = listFileNames(ROOT).filter((f) => f.startsWith('supabase_') && f.endsWith('.sql'));
  const sqlRows = sqlMigrations.map((f) => [`\`${f}\``, 'Supabase SQL migration (run manually in SQL Editor)']);

  const topConfig = listFileNames(ROOT).filter(
    (f) => !f.startsWith('supabase_') && !f.startsWith('.') && f !== 'package-lock.json',
  );

  const routes = extractRoutes();
  const routeRows = routes.map((r) => [r.route, r.label, r.view, r.subview || '—']);

  const jsCount = countExt(path.join(ROOT, 'classic'), '.js') + countExt(path.join(ROOT, 'apps'), '.js') + countExt(path.join(ROOT, 'server'), '.js') + countExt(path.join(ROOT, 'packages/server'), '.js');
  const cssCount = countExt(path.join(ROOT, 'classic'), '.css') + countExt(path.join(ROOT, 'apps'), '.css');
  const htmlCount = countExt(path.join(ROOT, 'apps'), '.html') + countExt(path.join(ROOT, 'classic'), '.html') + 2;

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const devScripts = Object.entries(pkg.scripts || {})
    .map(([k, v]) => `- \`npm run ${k}\` → \`${v}\``)
    .join('\n');

  return {
    now: new Date().toISOString().slice(0, 10),
    srcTree, apiTree, serverTree, scriptsTree, docsTree, publicTree,
    srcRows, apiRows, sqlRows, topConfig, routeRows,
    jsCount, cssCount, htmlCount, devScripts,
  };
}

function generateRepoMap() {
  const d = gather();
  return `# CommunityHub / ApartmentMaintenance — Repository Map

> **Project:** ApartmentMaintenance (CommunityHub) — Vite frontend MPAs plus a long-running Node API server.
> **Classic library:** surviving shared modules in \`classic/src\`, imported by \`apps/new\` via the \`@classic\` alias. The classic SPA shell, Postgres API handlers, and SQL migrations were removed; git history is the archive.
> **New (production):** \`apps/new/src\`, \`apps/new/api\`, \`apps/new/pages\`.
> **Shared:** \`packages/auth\`, \`packages/server\`, and \`packages/shared\`.
> **Runtime:** explicit server-native API routing in \`server/apiRouteDefs.js\`; no root serverless \`api/\` tree.

---

## 1. Repository Overview

\`\`\`
${renderTree(listFiles(ROOT))}
\`\`\`

**Scale:** ~${d.jsCount} JavaScript modules, ~${d.cssCount} CSS files, ~${d.htmlCount} HTML entry pages.

---

## 2. \`src/\` — Frontend Feature Modules

Classic SPA (archived): \`classic/src/main.js\` — not in production build.
New MPAs: \`apps/new/src/*App\` plus HTML in \`apps/new/pages/\`. New nav is MPA-only.

### Directory tree

\`\`\`
${d.srcTree}
\`\`\`

### Feature module index

${mdTable(['File', 'Purpose'], d.srcRows)}

---

## 3. Views & Routes

Routes are declared in \`src/navigation.js\` (\`NAV_MODULES\`). Each page maps to a \`view\` handled by \`src/views/controllers.js\`
and an optional \`subview\`.

${mdTable(['Route', 'Label', 'View', 'Subview'], d.routeRows)}

**View activation** — \`src/views/controllers.js\` dispatches on \`view\`:
\`dashboard\`, \`registry\`, \`accounts\` (finance), \`portfolio\`, \`email\`, \`setup\` (admin), \`access-control\`,
\`invoices\` (billing), \`portal\` (resident), \`security\` (gate), \`operations\`, \`apartment\` (residents), \`units\`.

---

## 4. Server-Native API Runtime

Production API routing is explicit: \`server/index.js\` → \`server/apiRouter.js\` →
\`server/apiRouteDefs.js\`. There is no filesystem route discovery, root serverless
\`api/\` tree, or Vercel rewrite query state. During local dev, \`viteApiDev.js\`
uses the same route definitions and request adapter; Vite SSR loading is used only
for implementation hot-reload. Set \`VITE_LOCAL_API=0\` to proxy \`/api\` to the
deployed origin instead.

### server/

\`\`\`
${d.serverTree}
\`\`\`

### apps/new/api/

\`\`\`
${d.apiTree}
\`\`\`

### Endpoint index

${mdTable(['Public path', 'Purpose'], d.apiRows)}

---

## 5. \`scripts/\` — Root Tooling

\`\`\`
${d.scriptsTree}
\`\`\`

- \`verify-build-chunks.mjs\` — validates \`vite build\` output chunking.
- \`verify-server-api.mjs\` — verifies server-native API module loading.
- \`verify-hetzner-runtime.mjs\` — verifies every production-server import is inside the Hetzner runtime tree.
- \`mockFinanceState.js\` — mock finance state for screenshots/tests.
- \`capture-finance-screenshots.mjs\` — Playwright screenshot capture (see \`docs/screenshots\`).

---

## 6. \`docs/\` & \`public/\`

### docs/
\`\`\`
${d.docsTree}
\`\`\`

\`PHASED_REQUIREMENTS.md\` is the product spec (phases/sprints) — hand it to an agent to implement features in order.
\`ARCHITECTURE_NEW.md\` is the New-app REST domain guide (Finance / Property / Integrations segregation).
\`PATTERNS.md\` documents behavioral conventions (override-save logic, normalization rules, data-flow patterns)
that are not visible from the auto-generated structure alone — read it before modifying occupancy/unit flows.

### public/
\`\`\`
${d.publicTree}
\`\`\`

---

## 7. Supabase SQL Migrations (root \`supabase_*.sql\`)

Schema + RLS migrations. **Run manually** in the Supabase SQL Editor (see \`docs/scripts/sql/\` for the canonical set).

${mdTable(['File', 'Purpose'], d.sqlRows)}

---

## 8. Root Configuration

${mdTable(['File', 'Purpose'], d.topConfig.map((f) => [f, 'Repo config / entry point']))}

---

## 9. Key Architectural Concepts

- **New REST domains (Mongo):** segregate by capability — Finance \`/api/finance\`, Property \`/api/property\`,
  Integrations \`/api/integrations\`, Identity \`/api/rbac-mongo\`. Do **not** hang provider credentials or OCR
  jobs under finance. Full guide: \`docs/ARCHITECTURE_NEW.md\`.
- **State:** Classic \`classic/src/store.js\` (Postgres, archived). New \`apps/new/src/runtime/state.js\` (Mongo session). Auth in \`packages/auth\`.
  partitioned read-only domains via \`stateLoader.js\` / \`stateDomains.js\`.
- **Data access:** New screens → domain REST (\`/api/finance\`, \`/api/property\`, \`/api/integrations\`). Classic is archived
  Postgres/Supabase code. Spreadsheet sync uses ledger OAuth; Excel push uses Microsoft Graph.
- **Integrations:** Evolyx passbook OCR config + jobs live in Mongo (\`external_connections\`, \`passbook_ocr_jobs\`).
  Admin + Finance-New call \`/api/integrations/*\`; public Evolyx callback remains \`/api/passbook-webhook\`.
- **Auth:** \`authClient.js\` + \`socialAuth.js\` (Google/Microsoft), MSAL callback (\`microsoft-auth.html\`, \`ms-callback.js\`).
- **RBAC & access:** \`ch_ui_mode\` cookie selects the store. New: Mongo identity (\`rbac_directory\`, \`rbac_societies\`, assignments) + policy. Classic: Postgres profiles/memberships/RBAC tables. Auth JWT remains Supabase.
  UI actions use \`src/capabilities.js\`. Fallback remains \`rbac.js\` / \`rbacMatrix.js\` until Mongo is populated.
- **Views:** lazy-activated per route (\`views/controllers.js\`), each \`views/inits/*.js\` wires view-specific init.
- **Deployment:** Hetzner long-running Node (\`server/index.js\` + explicit API router + Caddy + systemd + Let’s Encrypt).
  The deploy verifies the runtime import graph before rsync. See \`docs/deploy/HETZNER.md\`, \`docs/SERVER_NATIVE_MIGRATION.md\`,
  and \`npm run deploy:hetzner\`.

---

## 10. Development Commands

### Root

${d.devScripts}

---

*Auto-generated by \`scripts/utilities/generate-repo-map.js\`. Last updated: ${d.now}.*
`;
}

function main() {
  console.log('📋 Generating repository map...');
  const outputDir = path.dirname(OUTPUT_PATH);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  const markdown = generateRepoMap();
  fs.writeFileSync(OUTPUT_PATH, markdown, 'utf8');
  console.log(`✅ Repository map written to: ${path.relative(ROOT, OUTPUT_PATH)}`);
  console.log(`   Size: ${(markdown.length / 1024).toFixed(1)} KB`);
}

main();
