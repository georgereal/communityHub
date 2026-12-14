export function readBody(req) {
    return new Promise((resolveBody, reject) => {
        if (req.body !== undefined) return resolveBody();
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString();
            if (!raw) {
                req.body = undefined;
                return resolveBody();
            }
            try {
                req.body = JSON.parse(raw);
            } catch {
                req.body = raw;
            }
            resolveBody();
        });
        req.on('error', reject);
    });
}

import { gzipSync } from 'node:zlib';

const GZIP_MIN_BYTES = 1024;

export function attachResponseHelpers(res, req) {
    if (typeof res.status !== 'function') {
        res.status = (code) => {
            res.statusCode = code;
            return res;
        };
    }
    if (typeof res.json !== 'function') {
        res.json = (data) => {
            if (!res.getHeader('Content-Type')) {
                res.setHeader('Content-Type', 'application/json');
            }
            const body = JSON.stringify(data);
            // gzip large JSON when the client accepts it — repetitive row keys
            // compress 5-10x. Caddy passes Content-Encoding through untouched.
            const acceptsGzip = (req?.headers?.['accept-encoding'] || '').includes('gzip');
            if (acceptsGzip && body.length >= GZIP_MIN_BYTES) {
                const zipped = gzipSync(Buffer.from(body));
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
                res.setHeader('Content-Length', zipped.length);
                res.end(zipped);
                return res;
            }
            res.end(body);
            return res;
        };
    }
    return res;
}

export function parseQuery(url) {
    try {
        const parsed = new URL(url, 'http://localhost');
        const query = {};
        for (const [key, value] of parsed.searchParams.entries()) {
            if (query[key] === undefined) query[key] = value;
            else if (Array.isArray(query[key])) query[key].push(value);
            else query[key] = [query[key], value];
        }
        return query;
    } catch {
        return {};
    }
}
