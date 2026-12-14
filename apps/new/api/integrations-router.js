/**
 * Integrations domain router — external provider credentials, Evolyx OCR,
 * bill parsing, and ledger spreadsheet sync.
 *
 * Legacy exact-path aliases are declared explicitly in server/apiRouteDefs.js.
 * Public Evolyx callback remains POST /api/passbook-webhook (Mongo-backed).
 */
import { handle as connections } from './integrationsMongo/routes/connections.js';
import { handle as proxy } from './integrationsMongo/routes/proxy.js';
import { handle as passbookJobs } from './integrationsMongo/routes/passbook/jobs.js';
import { handle as passbookJobImported } from './integrationsMongo/routes/passbook/jobs/[id]/imported.js';
import { handle as billParseJobs } from './integrationsMongo/routes/billparse/jobs.js';
import { handle as spreadsheetBoot } from './integrationsMongo/routes/spreadsheet/boot.js';
import { handle as spreadsheetSettings } from './integrationsMongo/routes/spreadsheet/settings.js';
import { handle as spreadsheetOAuthApps } from './integrationsMongo/routes/spreadsheet/oauth-apps.js';
import { handle as spreadsheetOAuthConnections } from './integrationsMongo/routes/spreadsheet/oauth-connections.js';
import { handle as spreadsheetRuns } from './integrationsMongo/routes/spreadsheet/runs.js';
import { handle as spreadsheetOAuthMicrosoft } from './integrationsMongo/routes/spreadsheet/oauth-microsoft.js';
import { handle as spreadsheetOAuthService } from './integrationsMongo/routes/spreadsheet/oauth-service.js';
import { pathPartsAfterPrefix } from '../../../packages/server/httpRequest.js';

function pathPartsFromReq(req) {
    return pathPartsAfterPrefix(req, '/api/integrations/');
}

function resolveIntegrationsRoute(parts) {
    const [a, b, c, d] = parts;
    if (a === 'connections' && !b) return { handler: connections };
    if (a === 'proxy' && !b) return { handler: proxy };
    if (a === 'passbook' && b === 'jobs' && c && d === 'imported') {
        return { handler: passbookJobImported, id: c };
    }
    if (a === 'passbook' && b === 'jobs' && c && !d) {
        return { handler: passbookJobs, id: c };
    }
    if (a === 'passbook' && b === 'jobs' && !c) return { handler: passbookJobs };
    if (a === 'billparse' && b === 'jobs' && c && !d) {
        return { handler: billParseJobs, id: c };
    }
    if (a === 'billparse' && b === 'jobs' && !c) return { handler: billParseJobs };
    if (a === 'spreadsheet' && b === 'boot' && !c) return { handler: spreadsheetBoot };
    if (a === 'spreadsheet' && b === 'settings' && !c) return { handler: spreadsheetSettings };
    if (a === 'spreadsheet' && b === 'oauth-apps' && !c) return { handler: spreadsheetOAuthApps };
    if (a === 'spreadsheet' && b === 'oauth-connections' && !c) {
        return { handler: spreadsheetOAuthConnections };
    }
    if (a === 'spreadsheet' && b === 'runs' && !c) return { handler: spreadsheetRuns };
    if (a === 'spreadsheet' && b === 'oauth-microsoft' && !c) {
        return { handler: spreadsheetOAuthMicrosoft };
    }
    if (a === 'spreadsheet' && b === 'oauth-service' && !c) {
        return { handler: spreadsheetOAuthService };
    }
    return null;
}

export default async function handler(req, res) {
    const parts = pathPartsFromReq(req);
    const route = resolveIntegrationsRoute(parts);
    if (!route) {
        return res.status(404).json({
            error: `No route for /api/integrations/${parts.join('/')}`,
        });
    }
    if (route.id) {
        req.query = { ...(req.query || {}), id: route.id };
        req.__routeId = route.id;
    }
    return route.handler(req, res);
}
