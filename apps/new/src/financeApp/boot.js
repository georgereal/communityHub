/**
 * Finance MPA boot — cookie session + cached workspace chrome.
 */
import { readFinanceCtx, clearFinanceCtx } from './session.js';
import { goToLogin } from '../authRedirect.js';
import { restoreMpaNavPref } from '../appShell/navPref.js';
import { hydrateWorkspaceSession } from '../appShell/workspaceBoot.js';

export async function bootFinanceApp(opts = {}) {
    document.documentElement.dataset.financeApp = '1';
    document.documentElement.dataset.financePage = opts.page || '';
    restoreMpaNavPref();

    // No auth-session preflight: the JWT cookie rides on every /api call and
    // workspace-boot validates it server-side — a 401 there is the auth failure.
    const hint = readFinanceCtx();
    let ctx;
    try {
        ({ ctx } = await hydrateWorkspaceSession({ apartmentHint: hint?.apartmentId || null }));
    } catch (err) {
        if (err?.status === 401 || err?.status === 403) {
            goToLogin('Sign in required.', {
                next: `${window.location.pathname}${window.location.search || ''}`,
            });
            return null;
        }
        throw err;
    }
    document.documentElement.dataset.financePage = opts.page || '';

    try {
        const { clearWrongShellLatch } = await import('../appShell/forceDocumentNav.js');
        clearWrongShellLatch();
    } catch { /* ignore */ }

    const { initFinancePackCache } = await import('../financeNew/packCache.js');
    initFinancePackCache(ctx.apartmentId);

    return ctx;
}

export async function switchFinanceApartment(apartmentId) {
    if (!apartmentId) return;
    const prev = readFinanceCtx();
    try {
        const { clearFinancePackCache } = await import('../financeNew/packCache.js');
        clearFinancePackCache(prev?.apartmentId);
        clearFinancePackCache(apartmentId);
    } catch { /* ignore */ }
    await hydrateWorkspaceSession({ apartmentHint: apartmentId, force: true });
    window.location.reload();
}

export { clearFinanceCtx, readFinanceCtx };
