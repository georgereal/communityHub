import { attachResponseHelpers, parseQuery, readBody } from './httpUtils.js';
import { matchApiRouteDefinition } from './apiRouteDefs.js';

export async function invokeApiRoute(req, res, definition, handler) {
    if (typeof handler !== 'function') {
        throw Object.assign(new Error(`API handler for ${definition.key} is not a function`), { status: 500 });
    }

    req.query = { ...parseQuery(req.url || ''), ...(req.query || {}) };
    res.setHeader('Cache-Control', 'no-store');
    await readBody(req);
    await handler(req, attachResponseHelpers(res, req));
}

export async function routeApiWithHandlers(req, res, pathname, handlers) {
    const definition = matchApiRouteDefinition(pathname);
    if (!definition) return false;
    await invokeApiRoute(req, res, definition, handlers[definition.key]);
    return true;
}
