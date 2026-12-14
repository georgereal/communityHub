/**
 * Shared MongoDB client for the long-running Node server.
 *
 * The process keeps one client on globalThis so requests reuse the pool. Keep
 * maxPoolSize intentionally small unless Atlas capacity is reviewed.
 */
import { MongoClient } from 'mongodb';

const globalKey = '__communityHubMongo';

function requireEnv(name) {
    const value = (process.env[name] || '').trim();
    if (!value) {
        throw Object.assign(new Error(`Missing environment variable ${name}.`), { status: 500 });
    }
    return value;
}

export function getMongoEnv() {
    return {
        uri: requireEnv('MONGODB_URI'),
        dbName: requireEnv('MONGODB_DB_NAME'),
    };
}

/**
 * Options shared by the native driver and Mongoose.
 * Idle lifetime stays long so the server does not reconnect on every request.
 * Selection and connect fail in a few seconds so a dead Atlas handshake does not
 * pin requests indefinitely.
 *
 * Pool sizing: this is a single long-running Node process (Hetzner), so the
 * pool must serve concurrent in-flight requests in parallel. maxPoolSize 1
 * (a serverless-era constraint) serializes every Mongo round trip in the
 * process behind one socket — each Atlas RTT is ~25ms and a finance page load
 * issues 20+ queries across concurrent endpoints, which then take seconds.
 * 10 connections per process is trivially within Atlas capacity.
 */
export function getMongoClientOptions() {
    return {
        maxPoolSize: 10,
        minPoolSize: 2,
        maxIdleTimeMS: 600_000,
        serverSelectionTimeoutMS: 4_000,
        connectTimeoutMS: 5_000,
        retryWrites: true,
    };
}

export async function getMongoClient() {
    const g = globalThis[globalKey] || (globalThis[globalKey] = { client: null, connecting: null });
    if (g.client) return g.client;

    if (!g.connecting) {
        const { uri } = getMongoEnv();
        g.connecting = MongoClient.connect(uri, getMongoClientOptions()).then((client) => {
            g.client = client;
            g.connecting = null;
            return client;
        }).catch((err) => {
            g.connecting = null;
            throw err;
        });
    }
    return g.connecting;
}

export async function getMongoDb() {
    const client = await getMongoClient();
    return client.db(getMongoEnv().dbName);
}
