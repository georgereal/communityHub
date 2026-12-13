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

export function attachResponseHelpers(res) {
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
            res.end(JSON.stringify(data));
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
