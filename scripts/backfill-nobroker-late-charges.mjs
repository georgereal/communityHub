#!/usr/bin/env node
/**
 * Backfill current-period late-payment/fine columns into nobroker_invoices.charges.
 *
 * Older imports preserved DPC/LPC and cheque-dishonour columns in `raw` but
 * excluded them from `charges`. This script canonicalizes those current-period
 * columns without importing arrears, interest, taxes, totals, or balances.
 *
 * Usage:
 *   node scripts/backfill-nobroker-late-charges.mjs --dry-run
 *   node scripts/backfill-nobroker-late-charges.mjs --apply
 *   node scripts/backfill-nobroker-late-charges.mjs --apply --apartment <uuid>
 */
import { MongoClient } from 'mongodb';
import { loadServerEnv } from '../server/loadEnv.js';
import { getMongoClientOptions, getMongoEnv } from '../packages/server/mongoClient.js';

const LATE_PAYMENT_LABEL = 'Late payment charges';
const CHEQUE_DISHONOUR_LABEL = 'Cheque Dishonour Charges';

const normHeader = (value) =>
    String(value ?? '')
        .replace(/\u00a0/g, ' ')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .toLowerCase()
        .replace(/[#./\\()%]+/g, ' ')
        .replace(/[\s_]+/g, ' ')
        .trim();

const parseAmount = (value) => {
    if (value == null || value === '') return 0;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const n = parseFloat(String(value).replace(/[,₹\s]/g, ''));
    return Number.isFinite(n) ? n : 0;
};

const roundMoney = (n) => Math.round((Number(n) || 0) * 100) / 100;

const CHARGE_BACKFILLS = [
    {
        label: LATE_PAYMENT_LABEL,
        aliases: new Set([
            'dpc lpc',
            'dpc',
            'lpc',
            'late payment charge',
            'late payment charges',
            'late fee',
            'late fees',
        ].map(normHeader)),
    },
    {
        label: CHEQUE_DISHONOUR_LABEL,
        aliases: new Set([
            'cheque dishonour charge',
            'cheque dishonour charges',
        ].map(normHeader)),
    },
];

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

const rawEntriesForAliases = (raw, aliases) =>
    Object.entries(raw || {}).filter(([key]) => aliases.has(normHeader(key)));

function reconcileCharge(charges, raw, spec) {
    const existingKeys = Object.keys(charges).filter((key) => spec.aliases.has(normHeader(key)));
    const existingTotal = existingKeys.reduce((sum, key) => sum + parseAmount(charges[key]), 0);
    const rawEntries = rawEntriesForAliases(raw, spec.aliases);
    const hasRaw = rawEntries.length > 0;
    const rawTotal = rawEntries.reduce((sum, [, value]) => sum + parseAmount(value), 0);

    let nextAmount = existingTotal;
    let shouldWrite = false;

    if (hasRaw) {
        nextAmount = rawTotal;
        shouldWrite = Math.abs(rawTotal) > 0.001 || existingKeys.length > 0;
    } else if (existingKeys.some((key) => key !== spec.label) || existingKeys.length > 1) {
        shouldWrite = true;
    }

    const differs = Math.abs((parseAmount(charges[spec.label]) || 0) - nextAmount) > 0.001
        || existingKeys.some((key) => key !== spec.label)
        || existingKeys.length > 1;
    if (!shouldWrite || !differs) return { changed: false, amount: existingTotal };

    existingKeys.forEach((key) => {
        delete charges[key];
    });
    charges[spec.label] = roundMoney(nextAmount);
    return { changed: true, amount: rawEntries.length ? rawTotal : existingTotal };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    loadServerEnv();

    const { uri, dbName } = getMongoEnv();
    const client = await MongoClient.connect(uri, getMongoClientOptions());
    try {
        const db = client.db(dbName);
        const col = db.collection('nobroker_invoices');
        const filter = args.apartment ? { apartment_id: args.apartment } : {};
        const rows = await col.find(filter, {
            projection: {
                apartment_id: 1,
                billing_month: 1,
                charges: 1,
                raw: 1,
                total_raised: 1,
            },
        }).toArray();

        const updates = [];
        const byMonth = new Map();
        const existingByMonth = new Map();
        let lateRows = 0;
        let lateTotal = 0;
        let existingLateRows = 0;
        let existingLateTotal = 0;

        for (const row of rows) {
            const existingLate = parseAmount(row.charges?.[LATE_PAYMENT_LABEL]) || 0;
            if (Math.abs(existingLate) > 0.001) {
                existingLateRows += 1;
                existingLateTotal += existingLate;
                const month = String(row.billing_month || '').slice(0, 7) || '(unknown)';
                existingByMonth.set(month, (existingByMonth.get(month) || 0) + existingLate);
            }

            const charges = { ...(row.charges || {}) };
            let changed = false;
            let rowLate = 0;

            for (const spec of CHARGE_BACKFILLS) {
                const result = reconcileCharge(charges, row.raw || {}, spec);
                if (result.changed) changed = true;
                if (spec.label === LATE_PAYMENT_LABEL) {
                    rowLate = parseAmount(charges[spec.label]) || 0;
                }
            }

            const totalRaised = roundMoney(
                Object.values(charges).reduce((sum, value) => sum + parseAmount(value), 0),
            );
            if (Math.abs((parseAmount(row.total_raised) || 0) - totalRaised) > 0.001) {
                changed = true;
            }
            if (!changed) continue;

            updates.push({
                updateOne: {
                    filter: { _id: row._id },
                    update: {
                        $set: {
                            charges,
                            total_raised: totalRaised,
                        },
                    },
                },
            });

            if (Math.abs(rowLate) > 0.001) {
                lateRows += 1;
                lateTotal += rowLate;
                const month = String(row.billing_month || '').slice(0, 7) || '(unknown)';
                const cur = byMonth.get(month) || { rows: 0, total: 0 };
                cur.rows += 1;
                cur.total += rowLate;
                byMonth.set(month, cur);
            }
        }

        console.log(`${args.apply ? 'Applying' : 'Dry run'}: ${updates.length} invoice row(s) need updates.`);
        console.log(`Existing late payment charges: ${existingLateRows} row(s), ₹${roundMoney(existingLateTotal).toLocaleString('en-IN')}.`);
        for (const [month, total] of [...existingByMonth.entries()].sort()) {
            console.log(`  existing ${month}: ₹${roundMoney(total).toLocaleString('en-IN')}`);
        }
        if (lateRows) {
            console.log(`Late payment charges in updated rows: ${lateRows} row(s), ₹${roundMoney(lateTotal).toLocaleString('en-IN')}.`);
            for (const [month, stat] of [...byMonth.entries()].sort()) {
                console.log(`  updated ${month}: ${stat.rows} row(s), ₹${roundMoney(stat.total).toLocaleString('en-IN')}`);
            }
        }

        if (args.apply && updates.length) {
            for (let i = 0; i < updates.length; i += 500) {
                await col.bulkWrite(updates.slice(i, i + 500), { ordered: false });
            }
            console.log(`Backfill applied to ${updates.length} invoice row(s).`);
        } else if (!args.apply) {
            console.log('No writes performed. Re-run with --apply to update Mongo.');
        }
    } finally {
        await client.close();
    }
}

main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
});
