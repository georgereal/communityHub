#!/usr/bin/env node
/**
 * Backfill resident_name on nobroker_invoices rows from the raw spreadsheet snapshot.
 *
 * Newer imports denormalize resident_name at import time using RESIDENT_ALIASES,
 * but rows imported before that logic (or from sheets where the resident column
 * wasn't detected) carry the name only in `raw` (e.g. "Account Name"). Since the
 * API now excludes `raw` from list responses by default, the name must live on
 * the normalized field. This script applies the exact same alias extraction as
 * the import path.
 *
 * Usage:
 *   node scripts/backfill-nobroker-resident-names.mjs --dry-run
 *   node scripts/backfill-nobroker-resident-names.mjs --apply
 *   node scripts/backfill-nobroker-resident-names.mjs --apply --apartment <uuid>
 */
import { MongoClient } from 'mongodb';
import { loadServerEnv } from '../server/loadEnv.js';
import { getMongoClientOptions, getMongoEnv } from '../packages/server/mongoClient.js';

const RESIDENT_ALIASES = [
    'resident name', 'user full name', 'owner name', 'tenant name', 'resident',
    'primary owner', 'member name', 'customer name', 'bill to name', 'occupant name',
    'owner', 'tenant', 'name of resident', 'resident full name', 'primary resident',
    'bill to', 'customer', 'account name',
];

const normHeader = (v) =>
    String(v ?? '')
        .replace(/\u00a0/g, ' ')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .toLowerCase()
        .replace(/[#./\\()%]+/g, ' ')
        .replace(/[\s_]+/g, ' ')
        .trim();

const pickFromRawByAliases = (raw, aliases) => {
    if (!raw || typeof raw !== 'object') return null;
    const entries = Object.entries(raw);
    for (const a of aliases) {
        const na = normHeader(a);
        for (const [k, v] of entries) {
            if (v == null || v === '') continue;
            if (normHeader(k) === na) return String(v).trim();
        }
    }
    for (const a of aliases) {
        const na = normHeader(a);
        if (na.length < 4) continue;
        for (const [k, v] of entries) {
            if (v == null || v === '') continue;
            const nk = normHeader(k);
            if (nk.includes(na) || na.includes(nk)) return String(v).trim();
        }
    }
    return null;
};

function parseArgs(argv) {
    const out = { apply: false, apartment: null };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--apply') out.apply = true;
        else if (arg === '--dry-run') out.apply = false;
        else if (arg === '--apartment') {
            out.apartment = argv[i + 1] || null;
            i += 1;
        } else if (arg.startsWith('--apartment=')) {
            out.apartment = arg.slice('--apartment='.length) || null;
        }
    }
    return out;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    loadServerEnv();

    const { uri, dbName } = getMongoEnv();
    const client = await MongoClient.connect(uri, getMongoClientOptions());
    try {
        const db = client.db(dbName);
        const col = db.collection('nobroker_invoices');
        const filter = {
            ...(args.apartment ? { apartment_id: args.apartment } : {}),
            $or: [
                { resident_name: null },
                { resident_name: '' },
                { resident_name: { $exists: false } },
            ],
        };
        const rows = await col.find(filter, {
            projection: { apartment_id: 1, billing_month: 1, unit_number: 1, raw: 1 },
        }).toArray();

        const updates = [];
        let noNameInRaw = 0;
        for (const row of rows) {
            const name = pickFromRawByAliases(row.raw, RESIDENT_ALIASES);
            if (name) {
                updates.push({
                    updateOne: {
                        filter: { _id: row._id },
                        update: { $set: { resident_name: name } },
                    },
                });
            } else {
                noNameInRaw += 1;
            }
        }

        console.log(`rows missing resident_name: ${rows.length}`);
        console.log(`recoverable from raw:       ${updates.length}`);
        console.log(`no name anywhere in raw:    ${noNameInRaw}`);
        if (updates.length) {
            const sample = rows.find((r) => pickFromRawByAliases(r.raw, RESIDENT_ALIASES));
            console.log(`sample: unit ${sample?.unit_number} ${String(sample?.billing_month).slice(0, 7)} → "${pickFromRawByAliases(sample?.raw, RESIDENT_ALIASES)}"`);
        }

        if (!args.apply) {
            console.log('\ndry run — pass --apply to write.');
            return;
        }
        if (!updates.length) {
            console.log('nothing to write.');
            return;
        }
        const result = await col.bulkWrite(updates, { ordered: false });
        console.log(`\napplied: matched ${result.matchedCount}, modified ${result.modifiedCount}`);
    } finally {
        await client.close();
    }
}

main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
});
