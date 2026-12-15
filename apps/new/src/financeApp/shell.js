/**
 * Finance shell — one document, soft navigation between finance pages.
 *
 * Pages are plain modules exporting `mount(ctx)`; the shell owns boot, chrome,
 * modals, routing, and chart cleanup. In-memory financeNew state persists
 * across navigations, so pack loaders become no-ops after first use and no
 * sessionStorage serialization round-trip is needed for in-shell navigation.
 */
import { bootFinanceShellOnce, mountFinancePageContent } from './mount.js';
import { isStaffBillsOnly } from '../financeNew/financePermissions.js';

const PAGE_LOADERS = {
    reports: () => import('./pages/reports.js'),
    ledger: () => import('./pages/ledger.js'),
    docs: () => import('./pages/docs.js'),
    'expense-plan': () => import('./pages/expense-plan.js'),
    'invoices-raised': () => import('./pages/invoices-raised.js'),
    'bank-recon': () => import('./pages/bank-recon.js'),
    'bill-uploads': () => import('./pages/billUploads.js'),
};

const DEFAULT_PAGE = 'ledger';

/**
 * Office staff (bills-entry without docs-manage) get exactly one finance page —
 * bills & receipts in staff capture mode. Every other finance route resolves to
 * docs for them (they have no business in ledger/recon/reports). Uses the same
 * portalState-backed CRUD resolution as the page UI — the session ctx mirror is
 * not reliable at routing time.
 */
export function financeUserIsOfficeStaffOnly() {
    return isStaffBillsOnly();
}

/** /finance/ledger, /finance/ledger.html, /finance → page key */
export function financePageKeyFromPath(pathname) {
    let rest = String(pathname || '').replace(/^\/finance\/?/, '');
    rest = rest.split('/')[0].replace(/\.html$/, '');
    const key = PAGE_LOADERS[rest] ? rest : DEFAULT_PAGE;
    if (financeUserIsOfficeStaffOnly() && key !== 'docs') return 'docs';
    return key;
}

function setStatus(msg) {
    const el = document.querySelector('#app-shell-page .finance-mpa-status, #app-shell-root .finance-mpa-status');
    if (el) el.textContent = msg;
}

let currentNavToken = 0;

async function mountRoute(ctx, { push = false, url = null } = {}) {
    const target = url || new URL(window.location.href);
    const page = financePageKeyFromPath(target.pathname);
    const token = ++currentNavToken;
    // Office-staff redirect: keep the URL honest about which page is actually mounted.
    const resolvedPath = `/finance/${page}`;
    if (target.pathname.replace(/\.html$/, '') !== resolvedPath && target.pathname.startsWith('/finance')) {
        history.replaceState({}, '', resolvedPath);
    }
    try {
        const loader = PAGE_LOADERS[page];
        const mod = await loader();
        await mountFinancePageContent({ page, fragmentHtml: mod.fragmentHtml });
        // A newer navigation started while this one was loading — abandon.
        if (token !== currentNavToken) return;
        if (push) {
            history.pushState({}, '', `${target.pathname}${target.search || ''}`);
        }
        await mod.mount(ctx);
    } catch (err) {
        console.error(`[finance/shell] mount ${page} failed`, err);
    } finally {
        if (token === currentNavToken) {
            void import('../appShell/navProgress.js').then((m) => m.endSoftNavigation());
        }
    }
}

function financeUrlFromHref(href) {
    const url = new URL(href, window.location.origin);
    if (!url.pathname.startsWith('/finance')) return null;
    return url;
}

async function main() {
    setStatus('Loading…');
    const ctx = await bootFinanceShellOnce();
    if (!ctx) return;

    // First paint: the path the document was opened with.
    await mountRoute(ctx);

    // In-shell navigation requests (sidebar, navigateFinance, drilldowns).
    window.addEventListener('ch-mpa-inapp-nav', (e) => {
        const href = String(e.detail?.href || '');
        const url = financeUrlFromHref(href);
        if (!url) return; // cross-app: navigateToRoute already force-loads the document
        void mountRoute(ctx, { push: true, url });
    });

    window.addEventListener('popstate', () => {
        void mountRoute(ctx);
    });
}

// Rolldown may merge this entry's modules into chunks shared with other MPAs —
// never boot the finance shell inside a foreign document.
if (
    document.documentElement.dataset.financeApp === '1'
    || window.location.pathname.startsWith('/finance')
) {
    void main();
}
