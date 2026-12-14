/**
 * POST /api/integrations/spreadsheet/oauth-microsoft — exchange a Microsoft
 * authorization code for tokens (server-side only; uses the client secret) and
 * store the refresh token for background spreadsheet sync.
 */
import { integrationsHandler } from '../../http.js';
import { SPREADSHEET_EDIT_PERMS } from '../../permissions.js';
import { badRequest } from '../../errors.js';
import { COL_OAUTH_APPS, COL_SETTINGS, COL_USER_OAUTH } from '../../spreadsheetStore.js';

export const handle = integrationsHandler({
    perms: SPREADSHEET_EDIT_PERMS,
    op: 'spreadsheet.oauthMicrosoft',
    collection: 'user_oauth_tokens',
    run: async ({ method, body, apartmentId, user, db }) => {
        if (method !== 'POST') {
            throw Object.assign(new Error('Method not allowed'), { status: 405 });
        }
        const { code, redirect_uri, code_verifier } = body;
        if (!code || !redirect_uri) {
            throw badRequest('code and redirect_uri are required.');
        }

        const app = await db.collection(COL_OAUTH_APPS).findOne({ apartment_id: apartmentId, provider: 'MICROSOFT' });
        if (!app?.client_id || !app?.client_secret) {
            throw badRequest('Microsoft OAuth app or client secret is not configured. Save Client ID and Secret in Admin first.');
        }

        const tokenParams = new URLSearchParams({
            client_id: app.client_id,
            client_secret: app.client_secret,
            code,
            redirect_uri,
            grant_type: 'authorization_code',
            scope: 'Files.ReadWrite User.Read offline_access',
        });
        if (code_verifier) tokenParams.set('code_verifier', code_verifier);

        const tokenRes = await fetch(
            `https://login.microsoftonline.com/${app.tenant_id || 'common'}/oauth2/v2.0/token`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: tokenParams,
            },
        );
        const tokenJson = await tokenRes.json();
        if (!tokenRes.ok) {
            const msg = tokenJson.error_description || tokenJson.error || 'Token exchange failed.';
            const hint = /public clients can't send a client secret/i.test(msg)
                ? ' In Azure → App registrations → Authentication, add the redirect URI under **Web** (not Single-page application). Remove it from SPA if listed there, then try again.'
                : '';
            throw badRequest(msg + hint);
        }

        if (!tokenJson.refresh_token) {
            throw badRequest('Microsoft did not return a refresh token. Re-connect and accept all permissions (offline_access).');
        }

        let accountEmail = null;
        try {
            const profileRes = await fetch('https://graph.microsoft.com/v1.0/me', {
                headers: { Authorization: `Bearer ${tokenJson.access_token}` },
            });
            if (profileRes.ok) {
                const profile = await profileRes.json();
                accountEmail = profile.mail || profile.userPrincipalName || null;
            }
        } catch {
            // optional
        }

        const expiresAt = tokenJson.expires_in
            ? new Date(Date.now() + tokenJson.expires_in * 1000).toISOString()
            : null;

        await db.collection(COL_USER_OAUTH).updateOne(
            { user_id: user.id, apartment_id: apartmentId, provider: 'MICROSOFT' },
            {
                $set: {
                    user_id: user.id,
                    apartment_id: apartmentId,
                    provider: 'MICROSOFT',
                    account_email: accountEmail,
                    access_token: tokenJson.access_token,
                    refresh_token: tokenJson.refresh_token,
                    token_expires_at: expiresAt,
                    scopes: 'Files.ReadWrite User.Read offline_access',
                    provider_account_id: accountEmail,
                    account_meta: { background_capable: true, web_oauth: true },
                    updated_at: new Date().toISOString(),
                },
                $setOnInsert: { created_at: new Date().toISOString() },
            },
            { upsert: true },
        );

        await db.collection(COL_SETTINGS).updateOne(
            { apartment_id: apartmentId },
            { $set: { last_synced_by: user.id, updated_at: new Date().toISOString() } },
            { upsert: true },
        );

        return {
            account_email: accountEmail,
            background_capable: true,
        };
    },
});
