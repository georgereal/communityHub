/**
 * Finance-New read API — remodeled Mongo collections (communityHub).
 * POST { action, apartment_id, ... }
 */
import crypto from 'node:crypto';
import { requireAnyApartmentPermission } from '../../../packages/server/serverAuth.js';
import { readJsonBody } from '../../../packages/server/httpRequest.js';
import { getMongoDb } from '../../../packages/server/mongoClient.js';
import { logMongoApi } from '../../../packages/server/mongoLog.js';
import {
    exportLedgerPage,
    loadLedgerPage,
    loadUnmatchedBankLedger,
} from './financeMongo/services/ledgerList.js';

const VIEW_PERMS = ['accounts.view', 'accounts.edit', 'accounts.bills_entry'];

function aptFilter(apartmentId) {
    return { apartment_id: apartmentId };
}

/**
 * Master category list (finance_categories collection). Seeds rows for
 * categories already in use on ledger entries / vouchers so the dropdowns
 * share one list on every page without loading those packs.
 */
async function loadMasterCategories(db, apartmentId) {
    const col = db.collection('finance_categories');
    const [stored, ledgerIn, ledgerOut, voucherIn, voucherOut] = await Promise.all([
        col.find(aptFilter(apartmentId)).toArray(),
        db.collection('ledger_entries').distinct('cat', { ...aptFilter(apartmentId), type: 'IN' }),
        db.collection('ledger_entries').distinct('cat', { ...aptFilter(apartmentId), type: 'OUT' }),
        db.collection('vouchers').distinct('cat', { ...aptFilter(apartmentId), kind: 'IN' }),
        db.collection('vouchers').distinct('cat', { ...aptFilter(apartmentId), kind: 'OUT' }),
    ]);

    const seen = new Set(stored.map((c) => `${c.type}|${String(c.name || '').toLowerCase()}`));
    const missing = [];
    const addUsed = (names, type) => {
        for (const name of names || []) {
            const clean = String(name || '').trim();
            if (!clean) continue;
            const key = `${type}|${clean.toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            missing.push({
                id: crypto.randomUUID(),
                apartment_id: apartmentId,
                name: clean,
                type,
                source: 'in_use',
                created_at: new Date().toISOString(),
            });
        }
    };
    addUsed(ledgerIn, 'IN');
    addUsed(ledgerOut, 'OUT');
    addUsed(voucherIn, 'IN');
    addUsed(voucherOut, 'OUT');
    if (missing.length) await col.insertMany(missing, { ordered: false });

    return [...stored, ...missing].map(({ _id, ...rest }) => rest);
}

async function boot(db, apartmentId) {
    // Config + master categories only. Collection counts were dropped — they
    // cost five count scans per cold boot and fed nothing but a legacy debug
    // status string.
    const [config, categories] = await Promise.all([
        db.collection('finance_config').findOne(aptFilter(apartmentId)),
        loadMasterCategories(db, apartmentId),
    ]);

    return {
        categories,
        config: config || {
            apartment_id: apartmentId,
            bankAccount: null,
            vendors: [],
            subCategories: [],
            chargeHeads: [],
            penaltyRules: [],
            classificationRules: [],
            chartOfAccounts: [],
            expensePlanItems: [],
            expensePlanRecurring: [],
        },
    };
}

async function loadLedger(db, apartmentId, body = {}) {
    return loadLedgerPage(db, apartmentId, body);
}

function roundMoney(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function isCashNotes(notes) {
    const n = String(notes || '');
    return /Payment:\s*Cash/i.test(n) || n.trim().toLowerCase() === 'cash';
}

async function listVouchers(db, apartmentId, body = {}) {
    const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 200);
    const offset = Math.max(Number(body.offset) || 0, 0);
    const filter = { ...aptFilter(apartmentId) };
    if (body.kind === 'IN' || body.kind === 'OUT') filter.kind = body.kind;
    if (body.status && body.status !== 'all') {
        if (Array.isArray(body.status)) filter.status = { $in: body.status };
        else filter.status = body.status;
    }
    if (body.pay === 'cash') {
        filter.$or = [
            { notes: { $regex: 'Payment:\\s*Cash', $options: 'i' } },
            { notes: { $in: ['cash', 'Cash'] } },
        ];
    } else if (body.pay === 'cheque') {
        filter.notes = { $regex: 'Payment:\\s*Cheque|CHQ|CHEQUE', $options: 'i' };
    }
    if (body.unlinked === true || body.unlinked === '1' || body.unlinked === 'true') {
        filter.status = { $nin: ['linked', 'void'] };
        filter.$and = filter.$and || [];
        filter.$and.push({
            $or: [
                { transaction_id: { $exists: false } },
                { transaction_id: null },
                { transaction_id: '' },
            ],
        });
    }
    if (body.q) {
        const q = String(body.q).trim();
        if (q) {
            const textOr = [
                { vendor_name: { $regex: q, $options: 'i' } },
                { description: { $regex: q, $options: 'i' } },
                { cat: { $regex: q, $options: 'i' } },
                { notes: { $regex: q, $options: 'i' } },
            ];
            // Numeric queries also match amount substring ("81" → 81500).
            const amtQ = q.replace(/[^\d.]/g, '');
            if (amtQ) {
                textOr.push({
                    $expr: {
                        $regexMatch: {
                            input: { $toString: '$amount' },
                            regex: amtQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
                        },
                    },
                });
            }
            if (filter.$or) filter.$and = [{ $or: filter.$or }, { $or: textOr }];
            else filter.$or = textOr;
        }
    }
    const ids = body.ids || body.document_ids;
    if (Array.isArray(ids) && ids.length) {
        filter.id = { $in: ids.map(String) };
    } else if (typeof ids === 'string' && ids.trim()) {
        filter.id = { $in: ids.split(',').map((s) => s.trim()).filter(Boolean) };
    }
    const txnIds = body.transaction_ids || body.transactionIds;
    if (txnIds && !Array.isArray(txnIds)) {
        filter.transaction_id = { $in: String(txnIds).split(',').map((s) => s.trim()).filter(Boolean) };
    } else if (Array.isArray(txnIds) && txnIds.length) {
        filter.transaction_id = { $in: txnIds.map(String) };
    }

    // Excel-style column filters from the Bills & receipts UI.
    const and = () => { filter.$and = filter.$and || []; return filter.$and; };
    const pushOr = (ors) => { if (ors.length) and().push({ $or: ors }); };
    const textRe = (s) => ({ $regex: String(s).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' });

    const colDate = String(body.col_date || '').trim();
    if (colDate) {
        and().push({
            $expr: {
                $regexMatch: {
                    input: { $toString: '$doc_date' },
                    regex: String(colDate).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
                    options: 'i',
                },
            },
        });
    }

    const colParticulars = String(body.col_particulars || '').trim();
    if (colParticulars) {
        const re = textRe(colParticulars);
        pushOr([{ description: re }, { vendor_name: re }]);
    }

    const colCat = String(body.col_cat || '').trim();
    if (colCat) {
        const re = textRe(colCat);
        pushOr([{ cat: re }, { sub_category: re }, { vendor_name: re }]);
    }

    const colKind = String(body.col_kind || '').trim().toLowerCase();
    if (colKind) {
        const wantsIn = colKind.includes('in') || colKind.includes('receipt');
        const wantsOut = colKind.includes('out') || colKind.includes('expense') || colKind.includes('bill');
        if (wantsIn && !wantsOut) filter.kind = 'IN';
        else if (wantsOut && !wantsIn) filter.kind = 'OUT';
    }

    const colStatus = String(body.col_status || '').trim().toLowerCase();
    if (colStatus === 'unlinked') {
        // Semantic value from the status column pick-list — same negative-link
        // query as the unlinked param (no transaction_id, status not linked/void).
        filter.status = { $nin: ['linked', 'void'] };
        filter.$and = filter.$and || [];
        filter.$and.push({
            $or: [
                { transaction_id: { $exists: false } },
                { transaction_id: null },
                { transaction_id: '' },
            ],
        });
    } else if (colStatus && ['unpaid', 'paid', 'linked', 'void', 'open'].includes(colStatus)) {
        filter.status = colStatus;
    }

    const colWallet = String(body.col_wallet || '').trim().toUpperCase();
    if (colWallet === 'CASH' || colWallet === 'BANK') {
        // The filter must mirror the wallet-column display precedence exactly
        // (PATTERNS.md §24): payment_mode → payment notes → linked ledger wallet.
        // Note shapes in use: "Cheque: <no>", "Online: <ref>", "Payment: Online",
        // "Payment: Cash", bare "cash".
        const BANK_NOTES_RE = 'Cheque:|^Online:|Payment:\\s*Online';
        const CASH_NOTES_RE = 'Payment:\\s*Cash|^cash$';
        const ANY_EVIDENCE_RE = `${BANK_NOTES_RE}|${CASH_NOTES_RE}`;
        const noStampedMode = { payment_mode: { $nin: ['BANK', 'CASH'] } };
        // Vouchers linked to ledger entries carry no payment note of their own —
        // the wallet evidence lives on the ledger line. Resolve those ids first,
        // but only for docs with no overriding notes/stamped mode (display precedence).
        const linkedIds = await db.collection('ledger_entries').distinct('id', {
            ...aptFilter(apartmentId),
            wallet: { $regex: `^${colWallet}$`, $options: 'i' },
        });
        const linkedClause = linkedIds.length
            ? [{
                ...noStampedMode,
                notes: { $not: { $regex: ANY_EVIDENCE_RE, $options: 'im' } },
                transaction_id: { $in: linkedIds.map(String) },
            }]
            : [];
        if (colWallet === 'BANK') {
            pushOr([
                { payment_mode: 'BANK' },
                { ...noStampedMode, notes: { $regex: BANK_NOTES_RE, $options: 'im' } },
                ...linkedClause,
            ]);
        } else {
            pushOr([
                { payment_mode: 'CASH' },
                { ...noStampedMode, notes: { $regex: CASH_NOTES_RE, $options: 'im' } },
                ...linkedClause,
            ]);
        }
    }

    let colAmount = null;
    if (body.col_amount) {
        try { colAmount = typeof body.col_amount === 'string' ? JSON.parse(body.col_amount) : body.col_amount; } catch { colAmount = null; }
    }
    if (colAmount && colAmount.kind === 'number') {
        const v = parseFloat(colAmount.value);
        const v2 = parseFloat(colAmount.value2);
        // Signed amount: IN → +amount, OUT → −amount.
        const signed = { $cond: [{ $eq: ['$kind', 'IN'] }, '$amount', { $multiply: ['$amount', -1] }] };
        // eq matches the displayed magnitude — "equals 1" hits a −₹1 expense too.
        const absSigned = { $abs: signed };
        const op = colAmount.op;
        const exprs = [];
        if (op === 'eq' && Number.isFinite(v)) exprs.push({ $gte: [absSigned, Math.abs(v) - 0.005] }, { $lte: [absSigned, Math.abs(v) + 0.005] });
        else if (op === 'gt' && Number.isFinite(v)) exprs.push({ $gt: [signed, v] });
        else if (op === 'gte' && Number.isFinite(v)) exprs.push({ $gte: [signed, v] });
        else if (op === 'lt' && Number.isFinite(v)) exprs.push({ $lt: [signed, v] });
        else if (op === 'lte' && Number.isFinite(v)) exprs.push({ $lte: [signed, v] });
        else if (op === 'between' && (Number.isFinite(v) || Number.isFinite(v2))) {
            const lo = Number.isFinite(v) && Number.isFinite(v2) ? Math.min(v, v2) : (Number.isFinite(v) ? v : -Infinity);
            const hi = Number.isFinite(v) && Number.isFinite(v2) ? Math.max(v, v2) : (Number.isFinite(v2) ? v2 : Infinity);
            exprs.push({ $gte: [signed, lo] }, { $lte: [signed, hi] });
        }
        exprs.forEach((e) => and().push({ $expr: e }));
    }

    // Column sort — whitelist of real fields; date desc remains the default.
    const SORT_FIELDS = {
        doc_date: 'doc_date',
        date: 'doc_date',
        kind: 'kind',
        cat: 'cat',
        particulars: 'vendor_name',
        vendor: 'vendor_name',
        amount: 'amount',
        status: 'status',
        wallet: 'payment_mode',
        payment: 'payment_mode',
    };
    const sortField = SORT_FIELDS[String(body.sort || '').toLowerCase()];
    const sortDir = String(body.sort_dir || '').toLowerCase() === 'asc' ? 1 : -1;
    const sortSpec = !sortField
        ? { doc_date: -1, created_at: -1 }
        : sortField === 'doc_date'
            ? { doc_date: sortDir, created_at: -1 }
            : { [sortField]: sortDir, doc_date: -1, created_at: -1 };

    const col = db.collection('vouchers');
    const [total, rows] = await Promise.all([
        col.countDocuments(filter),
        col.find(filter).sort(sortSpec).skip(offset).limit(limit).toArray(),
    ]);
    return {
        rows,
        documents: rows,
        total,
        offset,
        limit,
        hasMore: offset + rows.length < total,
    };
}

/**
 * Bills page KPIs + cash-float / commitments working set (Mongo vouchers + funding ledger ids).
 * Shape matches classic financeDocumentsAggregates — no client paging fallback required.
 */
async function voucherAggregates(db, apartmentId) {
    const vouchers = db.collection('vouchers');
    const match = { apartment_id: apartmentId, status: { $ne: 'void' } };

    const [facetRows, fundingTxns] = await Promise.all([
        vouchers.aggregate([
            { $match: match },
            {
                $facet: {
                    byKindStatus: [
                        {
                            $group: {
                                _id: { kind: '$kind', status: '$status' },
                                count: { $sum: 1 },
                                amount: { $sum: '$amount' },
                            },
                        },
                    ],
                    totals: [
                        { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: '$amount' } } },
                    ],
                    slim: [
                        { $project: { amount: 1, status: 1, kind: 1 } },
                    ],
                    cashDocs: [
                        {
                            $match: {
                                $or: [
                                    { notes: { $regex: 'Payment:\\s*Cash', $options: 'i' } },
                                    { notes: { $in: ['cash', 'Cash'] } },
                                ],
                            },
                        },
                    ],
                    openDocs: [
                        { $match: { status: { $in: ['unpaid', 'paid', 'open'] } } },
                    ],
                },
            },
        ]).toArray(),
        db.collection('ledger_entries').find({
            apartment_id: apartmentId,
            // Both directions load: OUT rows feed funding (petty-cash withdrawals),
            // IN rows feed deposits (petty-cash credits reducing the kitty).
            excluded_from_ledger: { $ne: true },
        }, {
            projection: {
                id: 1,
                cat: 1,
                wallet: 1,
                type: 1,
                amount: 1,
                date: 1,
                description: 1,
                vendor_name: 1,
                bank_reference: 1,
                is_cash_float: 1,
                exclude_from_cash_float: 1,
            },
        }).toArray(),
    ]);

    const facet = facetRows[0] || {
        byKindStatus: [],
        totals: [],
        slim: [],
        cashDocs: [],
        openDocs: [],
    };

    const fundingIds = [...new Set(
        (fundingTxns || [])
            .filter((t) => {
                if (t.type === 'IN') return false;
                if (t.exclude_from_cash_float) return false;
                if (t.is_cash_float) return true;
                return String(t.wallet || '').toUpperCase() === 'BANK'
                    && String(t.cat || '').trim().toLowerCase() === 'petty cash';
            })
            .map((r) => r.id)
            .filter(Boolean)
            .map(String),
    )];

    // Full funding entry details (amount, date) — returned so the frontend
    // can compute cash-float totals even when entries fall outside the
    // 50-item ledger page loaded into fnFinances().txns.
    const fundingEntries = (fundingTxns || [])
        .filter((t) => {
            if (t.type === 'IN') return false;
            if (t.exclude_from_cash_float) return false;
            if (t.is_cash_float) return true;
            return String(t.wallet || '').toUpperCase() === 'BANK'
                && String(t.cat || '').trim().toLowerCase() === 'petty cash';
        })
        .map((t) => ({
            id: String(t.id || ''),
            type: t.type,
            cat: t.cat,
            wallet: t.wallet,
            amount: parseFloat(t.amount) || 0,
            date: t.date ? String(t.date).slice(0, 10) : null,
            description: t.description || null,
            vendor_name: t.vendor_name || null,
            bank_reference: t.bank_reference || null,
            is_cash_float: !!t.is_cash_float,
            exclude_from_cash_float: !!t.exclude_from_cash_float,
        }))
        .filter((e) => e.id);

    // Petty-cash credits: bank deposits that shrink the kitty. Mirrors fundingEntries
    // so the client pool math is correct even when deposits fall outside the
    // 50-row ledger page. A row is a deposit when cat is Petty Cash or it carries
    // the explicit float mark.
    const depositEntries = (fundingTxns || [])
        .filter((t) => {
            if (t.type !== 'IN') return false;
            if (String(t.wallet || '').toUpperCase() !== 'BANK') return false;
            if (t.exclude_from_cash_float) return false;
            if (t.is_cash_float) return true;
            return String(t.cat || '').trim().toLowerCase() === 'petty cash';
        })
        .map((t) => ({
            id: String(t.id || ''),
            type: t.type,
            cat: t.cat,
            wallet: t.wallet,
            amount: parseFloat(t.amount) || 0,
            date: t.date ? String(t.date).slice(0, 10) : null,
            description: t.description || null,
            vendor_name: t.vendor_name || null,
            bank_reference: t.bank_reference || null,
            is_cash_float: !!t.is_cash_float,
            exclude_from_cash_float: !!t.exclude_from_cash_float,
        }))
        .filter((e) => e.id);

    let fundingLinked = [];
    if (fundingIds.length) {
        fundingLinked = await vouchers.find({
            ...match,
            transaction_id: { $in: fundingIds },
        }).toArray();
    }

    let unpaidOutAmt = 0;
    let paidOutAmt = 0;
    let linkedOutAmt = 0;
    let unpaidOutCount = 0;
    let paidOutCount = 0;
    let linkedOutCount = 0;
    for (const row of facet.slim || []) {
        if (row.kind !== 'OUT') continue;
        const amt = roundMoney(row.amount);
        const st = String(row.status || '').toLowerCase();
        if (st === 'unpaid' || st === 'open') {
            unpaidOutAmt += amt;
            unpaidOutCount += 1;
        } else if (st === 'paid') {
            paidOutAmt += amt;
            paidOutCount += 1;
        } else if (st === 'linked') {
            linkedOutAmt += amt;
            linkedOutCount += 1;
        }
    }

    const byId = new Map();
    for (const doc of [...(facet.cashDocs || []), ...(facet.openDocs || []), ...fundingLinked]) {
        if (doc?.id) byId.set(String(doc.id), doc);
    }

    const fundingBillTotals = {};
    let linkedCashAmt = 0;
    let linkedCashCount = 0;
    let openCashAmt = 0;
    let openCashCount = 0;
    for (const doc of byId.values()) {
        if (doc.kind !== 'OUT' || !isCashNotes(doc.notes)) continue;
        const amt = roundMoney(doc.amount);
        const st = String(doc.status || '').toLowerCase();
        const linked = st === 'linked' || !!doc.transaction_id;
        if (linked && doc.transaction_id) {
            linkedCashAmt += amt;
            linkedCashCount += 1;
            const key = String(doc.transaction_id);
            fundingBillTotals[key] = roundMoney((fundingBillTotals[key] || 0) + amt);
        } else if (st === 'paid' || st === 'open') {
            openCashAmt += amt;
            openCashCount += 1;
        }
    }

    const cashDocumentIds = (facet.cashDocs || []).map((d) => d.id).filter(Boolean);
    const openDocumentIds = (facet.openDocs || []).map((d) => d.id).filter(Boolean);

    return {
        byKindStatus: (facet.byKindStatus || []).map((r) => ({
            kind: r._id?.kind,
            status: r._id?.status,
            count: r.count,
            amount: r.amount,
        })),
        totals: facet.totals?.[0] || { count: 0, amount: 0 },
        summary: {
            total: (facet.slim || []).length,
            unpaidOutAmt: roundMoney(unpaidOutAmt),
            paidOutAmt: roundMoney(paidOutAmt),
            linkedOutAmt: roundMoney(linkedOutAmt),
            unpaidOutCount,
            paidOutCount,
            linkedOutCount,
            linkedCashAmt: roundMoney(linkedCashAmt),
            linkedCashCount,
            openCashAmt: roundMoney(openCashAmt),
            openCashCount,
        },
        documents: [...byId.values()],
        cashDocumentIds,
        openDocumentIds,
        fundingTransactionIds: fundingIds,
        fundingBillTotals,
        fundingEntries,
        depositEntries,
    };
}

async function loadBankImports(db, apartmentId) {
    const imports = await db.collection('bank_imports')
        .find(aptFilter(apartmentId))
        .sort({ created_at: -1 })
        .toArray();
    return { imports };
}

async function loadBilling(db, apartmentId) {
    const [duesInvoices, billingGroups, billingBatches] = await Promise.all([
        db.collection('dues_invoices').find(aptFilter(apartmentId)).sort({ due_date: 1 }).toArray(),
        db.collection('billing_groups').find(aptFilter(apartmentId)).sort({ sort_order: 1 }).toArray(),
        db.collection('billing_batches').find(aptFilter(apartmentId)).sort({ created_at: -1 }).toArray(),
    ]);
    return { duesInvoices, billingGroups, billingBatches };
}

// --- NoBroker column filter/sort engine --------------------------------------
// The invoices-raised table is fully server-side: Mongo scopes the apartment
// and applies the slim projection, then this layer applies the exact filter
// expression semantics the client used to implement (ported verbatim) plus the
// fixed sort and pagination. At hundreds-to-thousands of rows per apartment the
// in-memory pass is trivially cheap, and it avoids translating the expression
// grammar into lossy Mongo operators.

const nbMonthLabel = (iso) => {
    if (!iso) return '—';
    const d = new Date(`${String(iso).slice(0, 10)}T12:00:00`);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 7);
    return d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });
};

const nbChargeAmount = (row, head) => {
    const charges = row.charges && typeof row.charges === 'object' ? row.charges : {};
    return parseFloat(charges[head]) || 0;
};

function nbColumnValue(row, key) {
    if (key === 'billing_month') return nbMonthLabel(row.billing_month);
    if (key === 'unit_number') return row.unit_number || '';
    if (key === 'invoice_number') return row.invoice_number || '';
    if (key === 'total_raised') return parseFloat(row.total_raised) || 0;
    if (key === 'resident_name') return row.resident_name ? String(row.resident_name) : '';
    if (key === 'occupancy_status') return row.occupancy_status || '';
    if (key === 'start_period_date' || key === 'end_period_date' || key === 'invoice_date' || key === 'due_date') {
        return row[key] || '';
    }
    if (key === 'source_file') return row.source_file || '';
    if (key.startsWith('charge:')) return nbChargeAmount(row, key.slice('charge:'.length));
    if (key.startsWith('raw:')) {
        const field = key.slice('raw:'.length);
        const v = row.raw?.[field];
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (v == null || v === '') return '';
        const asNum = parseFloat(String(v).replace(/[,₹\s]/g, ''));
        if (Number.isFinite(asNum) && String(v).trim() !== '') return asNum;
        return String(v);
    }
    return row[key] ?? '';
}

/**
 * Match typed filter against a cell — ported verbatim from the client.
 * Numbers: `0`, `=0`, `>1000`, `>=500`, `<100`, `<=50`, `!=0`, `100-500`
 * Text: case-insensitive contains (use `=` for exact).
 */
function nbMatchesFilter(expr, value) {
    const raw = String(expr ?? '').trim();
    if (!raw) return true;

    const asNumber = (v) => {
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        const n = parseFloat(String(v ?? '').replace(/[,₹\s]/g, ''));
        return Number.isFinite(n) ? n : null;
    };

    const range = raw.match(/^(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)$/);
    if (range) {
        const lo = parseFloat(range[1]);
        const hi = parseFloat(range[2]);
        const n = asNumber(value);
        if (n == null) return false;
        return n >= Math.min(lo, hi) && n <= Math.max(lo, hi);
    }

    const cmp = raw.match(/^(>=|<=|!=|<>|>|<|=)\s*(-?\d+(?:\.\d+)?)$/);
    if (cmp) {
        const op = cmp[1] === '<>' ? '!=' : cmp[1];
        const target = parseFloat(cmp[2]);
        const n = asNumber(value);
        if (n == null) return false;
        if (op === '>=') return n >= target;
        if (op === '<=') return n <= target;
        if (op === '>') return n > target;
        if (op === '<') return n < target;
        if (op === '!=') return n !== target;
        return n === target;
    }

    // Bare number → equals (so "0" finds zeros)
    if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
        const target = parseFloat(raw);
        const n = asNumber(value);
        if (n == null) return false;
        return Math.abs(n - target) < 0.0005;
    }

    const text = String(value ?? '').toLowerCase();
    const q = raw.toLowerCase();
    if (q.startsWith('=')) return text === q.slice(1).trim();
    return text.includes(q);
}

const nbFixedSort = (a, b) =>
    String(b.billing_month || '').localeCompare(String(a.billing_month || ''))
    || String(a.unit_number || '').localeCompare(String(b.unit_number || ''), undefined, { numeric: true })
    || String(a.invoice_number || '').localeCompare(String(b.invoice_number || ''));

async function listNobroker(db, apartmentId, body = {}) {
    const unitNumber = String(body.unit_number || '').trim().toUpperCase();
    const filter = aptFilter(apartmentId);
    if (unitNumber) {
        const escaped = unitNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.unit_number = { $regex: `^${escaped}$`, $options: 'i' };
    }
    const col = db.collection('nobroker_invoices');
    // raw_keys mode: distinct keys across raw snapshots + charge heads — powers
    // the invoices-raised column picker without shipping any row data.
    if (String(body.raw_keys || '') === '1') {
        const [rawGrouped, chargeGrouped] = await Promise.all([
            col.aggregate([
                { $match: filter },
                { $project: { keys: { $objectToArray: { $ifNull: ['$raw', {}] } } } },
                { $unwind: '$keys' },
                { $group: { _id: '$keys.k' } },
                { $sort: { _id: 1 } },
            ]).toArray(),
            col.aggregate([
                { $match: filter },
                { $project: { keys: { $objectToArray: { $ifNull: ['$charges', {}] } } } },
                { $unwind: '$keys' },
                { $group: { _id: '$keys.k' } },
                { $sort: { _id: 1 } },
            ]).toArray(),
        ]);
        return {
            rawKeys: rawGrouped.map((g) => g._id).filter(Boolean),
            chargeHeads: chargeGrouped.map((g) => g._id).filter(Boolean),
        };
    }
    // id mode: single row with raw — the row details modal lazy-fetch.
    const rowId = String(body.id || '').trim();
    if (rowId) {
        const row = await col.findOne({ ...aptFilter(apartmentId), _id: rowId });
        return { rows: row ? [row] : [], total: row ? 1 : 0, offset: 0, limit: 1 };
    }

    const max = unitNumber ? 5000 : 500;
    const limit = Math.min(Math.max(Number(body.limit) || (unitNumber ? 2000 : 100), 1), max);
    const offset = Math.max(Number(body.offset) || 0, 0);

    // Column filters arrive as f_<colkey> entries in body.filters.
    const filters = body.filters && typeof body.filters === 'object' ? body.filters : {};
    const activeFilters = Object.entries(filters)
        .map(([key, expr]) => [String(key), String(expr ?? '').trim()])
        .filter(([, expr]) => expr);
    const hasRawFilter = activeFilters.some(([key]) => key.startsWith('raw:'));

    // Pivot drilldown handoff from the reports page.
    const drill = {
        charge: String(body.drill_charge || '').trim(),
        month: String(body.drill_month || '').trim(),
        from: String(body.drill_from || '').trim(),
        to: String(body.drill_to || '').trim(),
    };
    const drillActive = drill.charge || drill.month || drill.from || drill.to;

    const includeRaw = String(body.include_raw || '') === '1';
    const needRaw = includeRaw || hasRawFilter;
    const projection = needRaw ? undefined : { raw: 0 };

    // One code path for all cases: scan the apartment's rows in memory (slim
    // projection keeps this small), apply drilldown + expression filters, sort
    // with the exact fixed ordering, then slice. Mongo can't replicate the
    // numeric-aware unit collation, and the scan is a few ms at this scale.
    const all = await col.find(filter, { projection }).sort({ billing_month: -1 }).toArray();
    const total = all.length;
    let list = all;
    if (drillActive) {
        list = list.filter((row) => {
            const month = String(row.billing_month || '').slice(0, 7);
            if (drill.month && month !== drill.month) return false;
            if (drill.from && month < drill.from) return false;
            if (drill.to && month > drill.to) return false;
            if (drill.charge && nbChargeAmount(row, drill.charge) === 0) return false;
            return true;
        });
    }
    if (activeFilters.length) {
        list = list.filter((row) =>
            activeFilters.every(([key, expr]) => nbMatchesFilter(expr, nbColumnValue(row, key))),
        );
    }
    list.sort(nbFixedSort);
    const filteredTotal = list.length;
    const sumRaised = list.reduce((sum, row) => sum + (parseFloat(row.total_raised) || 0), 0);
    const rows = list.slice(offset, offset + limit);
    if (!needRaw) rows.forEach((row) => { delete row.raw; });
    return { rows, total, filteredTotal, sumRaised, offset, limit };
}

export async function runFinanceMongoRead(action, { db, apartmentId, body = {} }) {
    switch (action) {
        case 'boot':
            return boot(db, apartmentId);
        case 'loadLedger':
            return loadLedger(db, apartmentId, body);
        case 'exportLedger':
            return exportLedgerPage(db, apartmentId, body);
        case 'unmatchedBankLedger':
            return loadUnmatchedBankLedger(db, apartmentId, body);
        case 'listVouchers':
            return listVouchers(db, apartmentId, body);
        case 'voucherAggregates':
            return voucherAggregates(db, apartmentId);
        case 'loadBankImports':
            return loadBankImports(db, apartmentId);
        case 'loadBilling':
            return loadBilling(db, apartmentId);
        case 'listNobroker':
            return listNobroker(db, apartmentId, body);
        default:
            throw Object.assign(new Error(`Unknown action: ${action}`), { status: 400 });
    }
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }
    const started = Date.now();
    let apartmentId = null;
    let userId = null;
    let action = null;
    try {
        const body = await readJsonBody(req);
        action = body.action;
        const auth = await requireAnyApartmentPermission(req, body.apartment_id, VIEW_PERMS);
        apartmentId = auth.apartmentId;
        userId = auth.user?.id || null;
        const db = await getMongoDb();
        const result = await runFinanceMongoRead(action, { db, apartmentId, body });
        logMongoApi({
            method: 'POST',
            path: '/api/finance-mongo',
            op: action,
            userId,
            apartmentId,
            ms: Date.now() - started,
        });
        return res.status(200).json({ ok: true, ...result });
    } catch (err) {
        logMongoApi({
            method: 'POST',
            path: '/api/finance-mongo',
            op: action,
            userId,
            apartmentId,
            ms: Date.now() - started,
            error: err.message || 'Finance Mongo request failed.',
        });
        const status = err.status || 500;
        return res.status(status).json({ error: err.message || 'Finance Mongo request failed.' });
    }
}
