import financeApi from '../apps/new/api/finance/router.js';
import propertyApi from '../apps/new/api/property-router.js';
import integrationsApi from '../apps/new/api/integrations-router.js';
import activityApi from '../apps/new/api/activity-router.js';
import authApi from '../apps/new/api/auth-router.js';
import identityApi from '../apps/new/api/identity-router.js';
import storageApi from '../apps/new/api/storage.js';
import passbookWebhookApi from '../apps/new/api/passbook-webhook.js';
import billParseWebhookApi from '../apps/new/api/bill-parse-webhook.js';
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
});

export async function routeApi(req, res, pathname) {
    return routeApiWithHandlers(req, res, pathname, API_HANDLERS);
}
