import { resolve } from 'node:path';
import { matchApiRouteDefinition } from './server/apiRouteDefs.js';
import { invokeApiRoute } from './server/apiRouterCore.js';

/**
 * Run the same explicit API route table during Vite dev.
 * Vite's SSR loader is used only for implementation hot-reloading; route matching
 * is shared with production in server/apiRouteDefs.js.
 */
export function viteApiDevPlugin(env = {}) {
    for (const [key, value] of Object.entries(env)) {
        if (value != null && value !== '' && process.env[key] == null) {
            process.env[key] = value;
        }
    }

    return {
        name: 'vite-api-dev',
        configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
                const pathname = req.url?.split('?')[0] || '';
                if (!pathname.startsWith('/api/')) return next();

                const definition = matchApiRouteDefinition(pathname);
                if (!definition) return next();

                try {
                    const modulePath = resolve(process.cwd(), definition.module);
                    const mod = await server.ssrLoadModule(modulePath);
                    await invokeApiRoute(req, res, definition, mod.default);
                    if (!res.writableEnded) {
                        res.statusCode = 500;
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify({ error: 'API handler did not send a response.' }));
                    }
                } catch (err) {
                    console.error(`[vite-api-dev] ${pathname}`, err);
                    if (!res.writableEnded) {
                        res.statusCode = 500;
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify({ error: err.message || 'API handler failed.' }));
                    }
                }
            });
        },
    };
}
