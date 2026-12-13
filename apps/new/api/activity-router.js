/**
 * Activity domain router — society-wide audit events across modules.
 *
 * Resources:
 *   GET  /api/activity/events?apartment_id=&entity_type=&action=&limit=
 *   POST /api/activity/events
 */
import { handle as events } from './activityMongo/routes/events.js';
import { pathPartsAfterPrefix } from '../../../packages/server/httpRequest.js';

function pathPartsFromReq(req) {
    return pathPartsAfterPrefix(req, '/api/activity/');
}

function resolveActivityRoute(parts) {
    const [a, b] = parts;
    if (a === 'events' && !b) return { handler: events };
    return null;
}

export default async function handler(req, res) {
    const parts = pathPartsFromReq(req);
    const route = resolveActivityRoute(parts);
    if (!route) {
        return res.status(404).json({
            error: `No route for /api/activity/${parts.join('/')}`,
        });
    }
    return route.handler(req, res);
}
