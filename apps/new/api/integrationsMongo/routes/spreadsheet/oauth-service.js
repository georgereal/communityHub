/**
 * POST /api/integrations/spreadsheet/oauth-service — service-account OAuth
 * helpers for background spreadsheet sync (Google exchange + disconnect).
 * Microsoft service connect uses the oauth-microsoft route.
 */
import { integrationsHandler } from '../../http.js';
import { SPREADSHEET_EDIT_PERMS } from '../../permissions.js';
import { badRequest } from '../../errors.js';
import { COL_OAUTH_APPS, COL_SERVICE_ACCOUNTS } from '../../spreadsheetStore.js';

async function upsertServiceAccount(db, { apartment_id, provider, userId, tokenJson, accountEmail, scopes }) {
    const expiresAt = tokenJson.expires_in
        ? new Date(Date.now() + tokenJson.expires_in * 1000).toISOString()
        : null;

    await db.collection(COL_SERVICE_ACCOUNTS).updateOne(
        { apartment_id, provider },
        {
            $set: {
                apartment_id,
                provider,
                account_email: accountEmail,
                access_token: tokenJson.access_token,
                refresh_token: tokenJson.refresh_token || null,
                token_expires_at: expiresAt,
                scopes,
                provider_account_id: accountEmail,
                account_meta: { background_capable: true, service_account: true },
                connected_by: userId,
                updated_at: new Date().toISOString(),
            },
            $setOnInsert: { created_at: new Date().toISOString() },
        },
        { upsert: true },
    );
}

export const handle = integrationsHandler({
    perms: SPREADSHEET_EDIT_PERMS,
    op: 'spreadsheet.oauthService',
    collection: 'service_accounts',
    run: async ({ method, body, apartmentId, user, db }) => {
        if (method !== 'POST') {
            throw Object.assign(new Error('Method not allowed'), { status: 405 });
        }
        const { action, provider } = body;

        if (action === 'disconnect') {
            if (!provider || !['GOOGLE', 'MICROSOFT'].includes(provider)) {
                throw badRequest('provider must be GOOGLE or MICROSOFT.');
            }
            await db.collection(COL_SERVICE_ACCOUNTS).deleteOne({ apartment_id: apartmentId, provider });
            return {};
        }

        if (action === 'google_exchange') {
            const { code, redirect_uri, code_verifier } = body;
            if (!code || !redirect_uri) {
                throw badRequest('code and redirect_uri are required.');
            }

            const app = await db.collection(COL_OAUTH_APPS).findOne({ apartment_id: apartmentId, provider: 'GOOGLE' });
            if (!app?.client_id) {
                throw badRequest('Google OAuth app is not configured.');
            }

            const params = {
                client_id: app.client_id,
                code,
                redirect_uri,
                grant_type: 'authorization_code',
            };
            if (code_verifier) params.code_verifier = code_verifier;
            if (app.client_secret) params.client_secret = app.client_secret;

            const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams(params),
            });
            const tokenJson = await tokenRes.json();
            if (!tokenRes.ok) {
                throw badRequest(tokenJson.error_description || tokenJson.error || 'Token exchange failed.');
            }

            if (!tokenJson.refresh_token) {
                throw badRequest('Google did not return a refresh token. Disconnect the app in Google Account settings and connect again with consent.');
            }

            let accountEmail = null;
            try {
                const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
                    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
                });
                if (profileRes.ok) {
                    const profile = await profileRes.json();
                    accountEmail = profile.email || null;
                }
            } catch {
                // optional
            }

            await upsertServiceAccount(db, {
                apartment_id: apartmentId,
                provider: 'GOOGLE',
                userId: user.id,
                tokenJson,
                accountEmail,
                scopes: 'https://www.googleapis.com/auth/spreadsheets',
            });

            return { account_email: accountEmail };
        }

        throw badRequest('Unknown action.');
    },
});
