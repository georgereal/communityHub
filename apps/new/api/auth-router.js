/**
 * Auth domain router — Mongo password login plus Firebase/app session cookie.
 */
import authSession from '../../../packages/server/auth-session.js';
import authPassword from '../../../packages/server/auth-password.js';

function authPathFromReq(req) {
    try {
        const raw = req.url || '';
        const u = new URL(raw.startsWith('http') ? raw : `http://local${raw}`);
        const path = u.pathname.replace(/\/+$/, '');
        if (path.endsWith('/auth-session') || path.endsWith('/auth/session')) return 'session';
        if (path.endsWith('/auth-password') || path.endsWith('/auth/password')) return 'password';
        const prefix = '/api/auth/';
        if (path.startsWith(prefix)) return path.slice(prefix.length).split('/').filter(Boolean)[0] || '';
    } catch { /* ignore */ }
    return '';
}

export default async function handler(req, res) {
    const path = authPathFromReq(req);
    if (path === 'session' || path === 'auth-session') {
        return authSession(req, res);
    }
    if (path === 'password' || path === 'auth-password') {
        return authPassword(req, res);
    }
    return res.status(404).json({
        error: `No route for auth path "${path || '(empty)'}". Use /api/auth-session or /api/auth-password.`,
    });
}
