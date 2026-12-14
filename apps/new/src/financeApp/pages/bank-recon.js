/**
 * Finance MPA — Bank reconciliation
 * Does not pull finances.js on boot — header Add buttons lazy-load modals.
 */
import fragmentHtml from '../html/bank-recon.html?raw';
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
                setStatus('Loading bank reconciliation…');
        const { loadAccountsBankRecon } = await import('../../financeNew/load.js');
        await loadAccountsBankRecon();

        const { initAccountsPageChrome } = await import('../../financeNew/accountsChrome.js');
        initAccountsPageChrome('bank-recon');

        // Reset modal DOM first — initBankReconciliationUi binds modal elements
        // directly and must wire fresh nodes on every shell mount.
        const { refreshBankReconModals } = await import('../mount.js');
        await refreshBankReconModals();
        const m = await import('../../financeNew/bankReconciliation.js');
        m.initBankReconciliationUi?.();
        m.renderBankReconciliation?.();

        document.querySelector('.finance-mpa-status')?.remove();
    } catch (err) {
        console.error('[finance/bank-recon]', err);
        const host = document.getElementById('app-shell-page') || document.getElementById('app-shell-root');
        if (host) {
            host.innerHTML = `<p class="finance-mpa-status" role="alert">${esc(err.message || 'Failed to load bank reconciliation.')}</p>`;
        }
    }
}

