import { propertyHandler } from '../http.js';
import { VIEW_PERMS } from '../permissions.js';
import { loadPropertyState } from '../service.js';
import { cachedApartmentRead } from '../../../../../packages/server/apartmentCache.js';

export const handle = propertyHandler({
    perms: VIEW_PERMS,
    op: 'state',
    run: ({ apartmentId }) =>
        cachedApartmentRead(apartmentId, 'property:state', () => loadPropertyState(apartmentId)),
});
