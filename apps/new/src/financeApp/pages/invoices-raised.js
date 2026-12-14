/**
 * Finance MPA — Invoices raised
 */
import fragmentHtml from '../html/invoices-raised.html?raw';
export { fragmentHtml };

function setStatus(msg) {
    const el = document.querySelector('#app-shell-page .finance-mpa-status, #app-shell-root .finance-mpa-status');
    if (el) el.textContent = msg;
}

function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function mount(ctx) {
    try {
                setStatus('Loading invoices…');
        // Boot pack only (config/categories) — invoice rows are server-paginated
        // by the page itself; no full-history preload.
        const { ensureBootMapped } = await import('../../financeNew/load.js');
        await ensureBootMapped();

        const { initAccountsPageChrome } = await import('../../financeNew/accountsChrome.js');
        initAccountsPageChrome('invoices-raised');

        const { initInvoicesRaisedPage, renderInvoicesRaisedPage } = await import('../../financeNew/invoicesRaisedPage.js');
        initInvoicesRaisedPage();
        renderInvoicesRaisedPage();

        document.querySelector('.finance-mpa-status')?.remove();
    } catch (err) {
        console.error('[finance/invoices-raised]', err);
        const host = document.getElementById('app-shell-page') || document.getElementById('app-shell-root');
        if (host) {
            host.innerHTML = `<p class="finance-mpa-status" role="alert">${esc(err.message || 'Failed to load invoices.')}</p>`;
        }
    }
}

