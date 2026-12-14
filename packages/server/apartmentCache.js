/**
 * In-process per-apartment read cache for the long-running Node server.
 *
 * Why: finance/property MPAs hard-navigate between pages, so every page load
 * re-fetches the same boot/config/summary packs. Those packs are identical for
 * all users of an apartment and change only through mutations — which all
 * funnel through this same process, giving a reliable invalidation point.
 *
 * Semantics:
 * - cachedApartmentRead() dedupes in-flight loads: concurrent misses share one
 *   loader promise instead of stamping the database in parallel.
 * - invalidateApartmentCache() drops every namespace for the apartment; call it
 *   after any successful mutation for that apartment.
 * - TTL is only a backstop for writes that bypass the server (scripts, direct
 *   Mongo edits). Keep it short; correctness relies on mutation invalidation.
 */
const store = new Map(); // key -> { value, expiresAt, promise }

const DEFAULT_TTL_MS = 60_000;

function key(apartmentId, namespace) {
    return `${apartmentId}:${namespace}`;
}

export async function cachedApartmentRead(apartmentId, namespace, loader, { ttlMs = DEFAULT_TTL_MS } = {}) {
    if (!apartmentId) return loader();
    const k = key(apartmentId, namespace);
    const hit = store.get(k);
    if (hit && hit.value !== undefined && hit.expiresAt > Date.now()) {
        return hit.value;
    }
    if (hit?.promise) return hit.promise;

    const promise = Promise.resolve()
        .then(loader)
        .then((value) => {
            store.set(k, { value, expiresAt: Date.now() + ttlMs });
            return value;
        })
        .finally(() => {
            const cur = store.get(k);
            if (cur?.promise === promise) {
                if (cur.value === undefined) store.delete(k);
                else store.set(k, { value: cur.value, expiresAt: cur.expiresAt });
            }
        });

    store.set(k, { promise });
    return promise;
}

export function invalidateApartmentCache(apartmentId) {
    if (!apartmentId) return;
    const prefix = `${apartmentId}:`;
    for (const k of store.keys()) {
        if (k.startsWith(prefix)) store.delete(k);
    }
}

/** Test/ops introspection only. */
export function apartmentCacheSize() {
    return store.size;
}
