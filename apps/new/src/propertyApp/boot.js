/**
 * Property-New MPA boot — cookie session + cached workspace chrome.
 */
import { clearMpaCtx } from '../appShell/mpaSession.js';
import { goToLogin } from '../authRedirect.js';
import { hydrateWorkspaceSession } from '../appShell/workspaceBoot.js';

export async function bootPropertyApp({ page = '', route = 'pn-residents' } = {}) {
    // No auth-session preflight: the JWT cookie rides on every /api call and
    // workspace-boot validates it server-side — a 401 there is the auth failure.
    let ctx;
    try {
        ({ ctx } = await hydrateWorkspaceSession());
    } catch (err) {
        if (err?.status === 401 || err?.status === 403) {
            goToLogin('Sign in required.', {
                next: `${window.location.pathname}${window.location.search || ''}`,
            });
            return null;
        }
        throw err;
    }

    document.documentElement.dataset.mpaApp = '1';
    document.documentElement.dataset.propertyApp = '1';
    document.documentElement.dataset.propertyPage = page;
    return { ctx, route };
}

export async function switchPropertyApartment(apartmentId) {
    if (!apartmentId) return;
    await hydrateWorkspaceSession({ apartmentHint: apartmentId, force: true });
    window.location.reload();
}

export { clearMpaCtx };
