export const API_ROUTE_DEFINITIONS = Object.freeze([
    {
        key: 'passbookWebhook',
        exact: ['/api/passbook-webhook'],
        module: 'apps/new/api/passbook-webhook.js',
    },
    {
        key: 'billParseWebhook',
        exact: ['/api/bill-parse-webhook'],
        module: 'apps/new/api/bill-parse-webhook.js',
    },
    {
        key: 'storage',
        exact: ['/api/storage'],
        module: 'apps/new/api/storage.js',
    },
    {
        key: 'auth',
        exact: ['/api/auth-session', '/api/auth-password'],
        prefixes: ['/api/auth'],
        module: 'apps/new/api/auth-router.js',
    },
    {
        key: 'identity',
        exact: [
            '/api/rbac-mongo',
            '/api/dashboard-summary',
            '/api/new/workspace-boot',
        ],
        prefixes: ['/api/identity'],
        module: 'apps/new/api/identity-router.js',
    },
    {
        key: 'finance',
        prefixes: ['/api/finance'],
        module: 'apps/new/api/finance/router.js',
    },
    {
        key: 'property',
        prefixes: ['/api/property'],
        module: 'apps/new/api/property-router.js',
    },
    {
        key: 'integrations',
        prefixes: ['/api/integrations'],
        module: 'apps/new/api/integrations-router.js',
    },
    {
        key: 'activity',
        prefixes: ['/api/activity'],
        module: 'apps/new/api/activity-router.js',
    },
]);

export function matchesApiRouteDefinition(definition, pathname) {
    const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
    if (definition.exact?.includes(normalized)) return true;
    return (definition.prefixes || []).some((prefix) => (
        normalized === prefix || normalized.startsWith(`${prefix}/`)
    ));
}

export function matchApiRouteDefinition(pathname, definitions = API_ROUTE_DEFINITIONS) {
    return definitions.find((definition) => matchesApiRouteDefinition(definition, pathname)) || null;
}
