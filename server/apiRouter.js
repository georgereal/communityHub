import financeApi from '../apps/new/api/finance/router.js';
import propertyApi from '../apps/new/api/property-router.js';
import integrationsApi from '../apps/new/api/integrations-router.js';
import activityApi from '../apps/new/api/activity-router.js';
import authApi from '../apps/new/api/auth-router.js';
import identityApi from '../apps/new/api/identity-router.js';
import storageApi from '../apps/new/api/storage.js';
import passbookWebhookApi from '../apps/new/api/passbook-webhook.js';
import billParseWebhookApi from '../apps/new/api/bill-parse-webhook.js';
import legacyExternalConnectionsApi from '../apps/new/api/external-connections.js';
import legacyPassbookJobsApi from '../apps/new/api/passbook-jobs.js';
import legacyPassbookParseApi from '../apps/new/api/passbook-parse.js';
import legacyExternalProxyApi from '../apps/new/api/external-proxy.js';
import legacyOauthMicrosoftApi from '../packages/server/oauth-microsoft.js';
import legacyOauthServiceApi from '../packages/server/oauth-service.js';
import { routeApiWithHandlers } from './apiRouterCore.js';

const API_HANDLERS = Object.freeze({
    finance: financeApi,
    property: propertyApi,
    integrations: integrationsApi,
    activity: activityApi,
    auth: authApi,
    identity: identityApi,
    storage: storageApi,
    passbookWebhook: passbookWebhookApi,
    billParseWebhook: billParseWebhookApi,
    legacyExternalConnections: legacyExternalConnectionsApi,
    legacyPassbookJobs: legacyPassbookJobsApi,
    legacyPassbookParse: legacyPassbookParseApi,
    legacyExternalProxy: legacyExternalProxyApi,
    legacyOauthMicrosoft: legacyOauthMicrosoftApi,
    legacyOauthService: legacyOauthServiceApi,
});

export async function routeApi(req, res, pathname) {
    return routeApiWithHandlers(req, res, pathname, API_HANDLERS);
}
