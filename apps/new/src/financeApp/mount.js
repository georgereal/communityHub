/**
 * Shared mount helpers for Finance MPA — shell first, optional assets lazy.
 */
import { bootFinanceApp, switchFinanceApartment } from './boot.js';
import { mountAppShell, setAppShellPageContent } from '../appShell/mount.js';
import './finance-app.css';

const PAGE_META = {
    reports: {
        route: 'fn-reports',
        title: 'Financial reports',
        subtitle: 'Income, expenses, and cash position for this society.',
        actions: null,
    },
    ledger: {
        route: 'fn-ledger',
        title: 'Ledger',
        subtitle: 'Cash and bank passbook for this society.',
        actions: 'ledger',
    },
    docs: {
        route: 'fn-docs',
        title: 'Bills & receipts',
        subtitle: 'Invoices and payment documents linked to the ledger.',
        actions: 'bills',
    },
    'expense-plan': {
        route: 'fn-expense-plan',
        title: 'Expense plan',
        subtitle: 'Planned and recurring expenses.',
        actions: null,
    },
    'invoices-raised': {
        route: 'fn-invoices-raised',
        title: 'Invoices Raised',
        subtitle: 'NoBroker / raised invoice imports.',
        actions: null,
    },
    'bank-recon': {
        route: 'fn-bank-recon',
        title: 'Bank Reconciliation',
        subtitle: 'Match bank statement lines to the ledger.',
        actions: 'ledger',
    },
    'bill-uploads': {
        route: 'fn-docs',
        title: 'AI bill uploads',
        subtitle: 'Upload bill photos or PDFs — AI extracts the details, then file them as bills.',
        actions: null,
    },
};

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function buildPageChrome(page, meta) {
    return `
      <div class="app-shell-page-chrome">
        <header class="ledger-page-header ledger-page-header--compact">
          <div class="header-title ledger-page-header__title">
            <div class="page-heading">
              <h2 id="fn-accounts-page-title">${esc(meta.title || 'Finance')}</h2>
            </div>
            <p id="fn-accounts-page-desc" class="ledger-page-header__subtitle">${esc(meta.subtitle || '')}</p>
          </div>
          <div class="ledger-page-header__actions" id="fn-accounts-header-actions"></div>
        </header>
      </div>`;
}

function placeReportsSettingsInHeader() {
    const tools = document.getElementById('fn-reports-header-tools');
    const actionsHost = document.getElementById('fn-accounts-header-actions');
    if (!tools || !actionsHost) return;
    actionsHost.appendChild(tools);
}

async function injectHeaderActions(meta) {
    if (!meta.actions) {
        const bankSync = document.getElementById('fn-btn-accounts-bank-sync');
        if (bankSync) bankSync.hidden = true;
        return;
    }
    const actionsHost = document.getElementById('fn-accounts-header-actions');
    if (!actionsHost) return;
    const { default: headerActionsHtml } = await import('./html/_header-actions.html?raw');
    const wrap = document.createElement('div');
    wrap.innerHTML = headerActionsHtml.trim();
    const inner = wrap.firstElementChild;
    if (!inner) return;
    actionsHost.replaceWith(inner);
    document.querySelectorAll('[data-accounts-actions]').forEach((el) => {
        const key = el.getAttribute('data-accounts-actions');
        el.hidden = key !== meta.actions;
    });
    const bankSync = document.getElementById('fn-btn-accounts-bank-sync');
    if (bankSync) bankSync.hidden = meta.actions !== 'ledger';

    const { applyCapabilityGates } = await import('../capUi.js');
    applyCapabilityGates(document.getElementById('fn-accounts-header-actions') || document);
}

export async function injectFinanceModals({ ledgerOnly = false, bankRecon = false } = {}) {
    let host = document.getElementById('finance-app-modals');
    if (!host) {
        host = document.createElement('div');
        host.id = 'finance-app-modals';
        document.body.appendChild(host);
    }
    const parts = [];
    if (ledgerOnly) {
        const { default: ledgerLineModalHtml } = await import('./html/_ledger-line-modal.html?raw');
        parts.push(ledgerLineModalHtml);
    } else {
        const [
            { default: cashModalHtml },
            { default: ledgerLineModalHtml },
            { default: ledgerViewModalHtml },
            { default: quickCaptureHtml },
        ] = await Promise.all([
            import('./html/_cash-modal.html?raw'),
            import('./html/_ledger-line-modal.html?raw'),
            import('./html/_ledger-view-modal.html?raw'),
            import('./html/_quick-capture.html?raw'),
        ]);
        parts.push(cashModalHtml, ledgerLineModalHtml, ledgerViewModalHtml, quickCaptureHtml);
    }
    if (bankRecon) {
        const { default: bankReconModalsHtml } = await import('./html/_bank-recon-modals.html?raw');
        // Own sub-container so the bank-recon page can reset this DOM per mount —
        // its init binds modal elements directly and must not double-bind.
        parts.push(`<div id="finance-bank-recon-modals">${bankReconModalsHtml}</div>`);
    }
    const { default: receiptViewerHtml } = await import('./html/_receipt-viewer-modal.html?raw');
    parts.push(receiptViewerHtml);
    host.innerHTML = parts.join('\n');
}

/** Delegated toggle for [data-fa-info] info buttons — wired once per page load. */
function wireInfoTips() {
    if (document.documentElement.dataset.faInfoWired === '1') return;
    document.documentElement.dataset.faInfoWired = '1';
    document.addEventListener('click', (e) => {
        const legendBtn = e.target.closest('[data-fa-legend-toggle]');
        if (legendBtn) {
            e.preventDefault();
            const canvas = document.getElementById('fn-fa-combined-chart');
            const chart = canvas && window.Chart?.getChart(canvas);
            if (!chart) return;
            const legend = chart.options.plugins.legend;
            legend.display = !legend.display;
            legendBtn.setAttribute('aria-expanded', legend.display ? 'true' : 'false');
            legendBtn.title = legend.display ? 'Hide legend' : 'Show legend';
            chart.update();
            return;
        }
        const btn = e.target.closest('[data-fa-info]');
        if (btn) {
            e.preventDefault();
            e.stopPropagation();
            const tip = document.getElementById(btn.getAttribute('aria-controls'));
            if (!tip) return;
            const open = tip.hidden;
            document.querySelectorAll('.fa-info-tip:not([hidden])').forEach((t) => {
                t.hidden = true;
                t.style.transform = '';
                document.querySelector(`[data-fa-info][aria-controls="${t.id}"]`)?.setAttribute('aria-expanded', 'false');
            });
            tip.hidden = !open;
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (open) {
                // Keep the tip on-screen when the button sits near an edge.
                const r = tip.getBoundingClientRect();
                if (r.right > window.innerWidth - 8) {
                    const shift = r.right - (window.innerWidth - 8);
                    tip.style.transform = `translateX(-${Math.ceil(shift)}px)`;
                }
            }
            return;
        }
        if (e.target.closest('.fa-info-tip')) return;
        document.querySelectorAll('.fa-info-tip:not([hidden])').forEach((t) => {
            t.hidden = true;
            t.style.transform = '';
            document.querySelector(`[data-fa-info][aria-controls="${t.id}"]`)?.setAttribute('aria-expanded', 'false');
        });
    });
}

/**
 * Boot auth → paint shell + page HTML → optional modals.
 * Does not load feature modules or page data APIs.
 */
export async function mountFinancePage({
    page,
    fragmentHtml,
    withModals = false,
    withBankReconModals = false,
} = {}) {
    document.documentElement.dataset.financeApp = '1';
    const status = document.querySelector('#app-shell-page .finance-mpa-status, #app-shell-root .finance-mpa-status');
    if (status) status.textContent = 'Loading…';

    const ctx = await bootFinanceApp({ page });
    if (!ctx) {
        try {
            const { hideNavProgress } = await import('../appShell/navProgress.js');
            hideNavProgress();
        } catch { /* ignore */ }
        return null;
    }

    const meta = PAGE_META[page] || { title: 'Finance', subtitle: '', route: 'fn-ledger' };

    mountAppShell({
        activeRoute: meta.route,
        moduleLabel: 'Finance-New',
        pageLabel: meta.title,
        onApartmentChange: (id) => switchFinanceApartment(id),
    });

    const pageHtml = `${buildPageChrome(page, meta)}\n<div class="app-shell-page-body">${fragmentHtml}</div>`;
    setAppShellPageContent(pageHtml);

    document.querySelectorAll('#app-shell-page [id^="fn-subview-"]').forEach((el) => {
        el.style.display = 'block';
    });

    await injectHeaderActions(meta);
    placeReportsSettingsInHeader();
    wireInfoTips();

    if (withModals || withBankReconModals) {
        await injectFinanceModals({
            ledgerOnly: withBankReconModals && !withModals,
            bankRecon: withBankReconModals,
        });
    }

    return ctx;
}

export { PAGE_META };


/** Reset bank-recon modal DOM to pristine unbound state (per shell mount). */
export async function refreshBankReconModals() {
    const host = document.getElementById('finance-bank-recon-modals');
    if (!host) return;
    const { default: bankReconModalsHtml } = await import('./html/_bank-recon-modals.html?raw');
    host.innerHTML = bankReconModalsHtml;
}

/* ---------------------------------------------------------------------------
 * Finance shell (soft navigation) support.
 * bootFinanceShellOnce() runs once per document lifetime; mountFinancePageContent()
 * runs per in-shell navigation and rebuilds only the page chrome + fragment.
 * ------------------------------------------------------------------------- */

let shellBootPromise = null;

/**
 * One-time finance shell boot: auth, app shell chrome, full modal set.
 * Returns the workspace ctx, or null when redirecting to login.
 */
export function bootFinanceShellOnce() {
    if (!shellBootPromise) {
        shellBootPromise = (async () => {
            const ctx = await bootFinanceApp({ page: 'shell' });
            if (!ctx) return null;
            mountAppShell({
                activeRoute: 'fn-ledger',
                moduleLabel: 'Finance-New',
                pageLabel: 'Finance',
                onApartmentChange: (id) => switchFinanceApartment(id),
            });
            await injectFinanceModals({ bankRecon: true });
            wireInfoTips();
            return ctx;
        })().catch((err) => {
            shellBootPromise = null;
            throw err;
        });
    }
    return shellBootPromise;
}

/**
 * Per-navigation content mount: rebuild page chrome + fragment inside the
 * persistent shell. Destroys outgoing Chart.js instances so reports charts do
 * not leak across soft navigations.
 */
export async function mountFinancePageContent({ page, fragmentHtml } = {}) {
    const host = document.getElementById('app-shell-page');
    if (host) {
        host.querySelectorAll('canvas').forEach((canvas) => {
            try {
                const chart = window.Chart?.getChart(canvas);
                chart?.destroy();
            } catch { /* ignore */ }
        });
    }

    const meta = PAGE_META[page] || { title: 'Finance', subtitle: '', route: 'fn-ledger' };
    document.documentElement.dataset.financePage = page || '';

    const pageHtml = `${buildPageChrome(page, meta)}\n<div class="app-shell-page-body">${fragmentHtml}</div>`;
    setAppShellPageContent(pageHtml);

    document.querySelectorAll('#app-shell-page [id^="fn-subview-"]').forEach((el) => {
        el.style.display = 'block';
    });

    await injectHeaderActions(meta);
    placeReportsSettingsInHeader();

    // Keep sidebar highlight + topbar labels in sync with the active page.
    try {
        const { setActiveNavRoute } = await import('../appShell/nav.js');
        setActiveNavRoute?.(meta.route);
    } catch { /* ignore */ }
    const pageEl = document.getElementById('topbar-nav-page');
    if (pageEl) pageEl.textContent = meta.title || 'Finance';
    document.title = `${meta.title || 'Finance'} · CommunityHub`;

    return meta;
}

export { buildPageChrome };
