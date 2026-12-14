/**
 * Ledger list filters + pagination — shared by loadLedger / export / unmatched-bank.
 */
import { dayKey } from '../money.js';
import { computeLedgerRunningBalances } from './ledgerBalances.js';
import { compareLineOrder, linePassbookBalance } from '../../../../../packages/shared/bankStatementOrdering.js';
import { cachedApartmentRead } from '../../../../../packages/server/apartmentCache.js';

function aptFilter(apartmentId) {
    return { apartment_id: apartmentId };
}

function escapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function monthBounds(year, month) {
    const y = Number(year);
    const m = Number(month);
    if (!Number.isFinite(y) || !Number.isFinite(m) || m < 0 || m > 11) return null;
    const start = `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const endDate = new Date(y, m + 1, 0);
    const end = `${endDate.getFullYear()}-${String(endDate.getMonth() + 1).padStart(2, '0')}-${String(endDate.getDate()).padStart(2, '0')}`;
    return { start, end };
}

const MONTH_TOKENS = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
    apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
    aug: 8, august: 8, sep: 9, sept: 9, september: 9,
    oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const pad2 = (n) => String(Number(n)).padStart(2, '0');

/** ISO `yyyy-mm-dd` / `yyyy/mm/dd`, or day-first `dd-mm-yyyy` / `dd/mm/yyyy`. */
const parseIsoLikeDate = (tok) => {
    let m = tok.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    m = tok.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
    if (m) return `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`;
    return null;
};

const nextDayISO = (iso) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
};

/**
 * One date-ish search term → range bounds. Handles exact dates, month names
 * with optional year ("nov", "nov 2026", "november 26"), bare years ("2026").
 * Returns { gte, lt } (lt exclusive) or { anyYearMonth } for year-less months.
 */
const dateTermBounds = (term) => {
    const t = String(term || '').trim().toLowerCase();
    if (!t) return null;
    const iso = parseIsoLikeDate(t);
    if (iso) return { gte: iso, lt: nextDayISO(iso) };
    if (/^\d{4}$/.test(t)) return { gte: `${t}-01-01`, lt: `${Number(t) + 1}-01-01` };
    const mm = t.match(/^([a-z]+)(?:[\s,]+(\d{2,4}))?$/);
    if (mm && MONTH_TOKENS[mm[1]]) {
        const month = MONTH_TOKENS[mm[1]];
        if (!mm[2]) return { anyYearMonth: month };
        let year = Number(mm[2]);
        if (year < 100) year += 2000;
        return month === 12
            ? { gte: `${year}-12-01`, lt: `${year + 1}-01-01` }
            : { gte: `${year}-${pad2(month)}-01`, lt: `${year}-${pad2(month + 1)}-01` };
    }
    return null;
};

/**
 * Date clauses for the free-text ledger search — unioned with the text match,
 * so "nov" finds both November entries and descriptions containing the text.
 * Ranges: "01-11-2026 to 30-11-2026" or "2026-11-01..2026-11-30".
 */
function parseLedgerDateQuery(q) {
    const s = String(q || '').trim();
    if (!s) return [];
    const parts = s.split(/\s+to\s+|\.\./i).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 2) {
        const a = dateTermBounds(parts[0]);
        const b = dateTermBounds(parts[1]);
        if (a?.gte && b?.lt) return [{ date: { $gte: a.gte, $lt: b.lt } }];
        return [];
    }
    const single = dateTermBounds(s);
    if (!single) return [];
    if (single.anyYearMonth) {
        return [{ date: { $regex: `^\\d{4}-${pad2(single.anyYearMonth)}-` } }];
    }
    return [{ date: { $gte: single.gte, $lt: single.lt } }];
}

/**
 * Build Mongo filter for paginated ledger list / export.
 * @param {string} apartmentId
 * @param {Record<string, unknown>} body
 */
export function buildLedgerListFilter(apartmentId, body = {}) {
    const filter = { ...aptFilter(apartmentId) };

    const includeExcluded = body.include_excluded === true
        || body.include_excluded === '1'
        || body.includeExcluded === true;
    if (!includeExcluded) {
        filter.excluded_from_ledger = { $ne: true };
    }

    const type = body.type || body.pivot_type;
    if (type === 'IN' || type === 'OUT') filter.type = type;

    const wallet = body.wallet || body.pivot_wallet;
    if (wallet === 'BANK' || wallet === 'CASH') {
        if (wallet === 'BANK') filter.wallet = 'BANK';
        else {
            filter.$and = filter.$and || [];
            filter.$and.push({
                $or: [
                    { wallet: 'CASH' },
                    { wallet: { $exists: false } },
                    { wallet: null },
                    { wallet: '' },
                ],
            });
        }
    }

    const cat = String(body.cat || '').trim();
    if (cat) filter.cat = cat;

    const txnId = body.transaction_id || body.transactionId;
    if (txnId) filter.id = String(txnId);
    const txnIds = body.transaction_ids;
    if (!txnId && txnIds) {
        const ids = String(txnIds).split(',').map((s) => s.trim()).filter(Boolean);
        if (ids.length) filter.id = { $in: ids };
    }

    let dateFrom = body.date_from || body.dateFrom || null;
    let dateTo = body.date_to || body.dateTo || null;

    if (body.pivot_year != null && body.pivot_month != null) {
        const bounds = monthBounds(body.pivot_year, body.pivot_month);
        if (bounds) {
            dateFrom = bounds.start;
            dateTo = bounds.end;
        }
    }

    // Exact calendar day (same-day reorder peers)
    const day = body.date || body.day;
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(String(day))) {
        dateFrom = String(day).slice(0, 10);
        dateTo = dateFrom;
    }

    if (dateFrom || dateTo) {
        filter.date = {};
        if (dateFrom) filter.date.$gte = String(dateFrom).slice(0, 10);
        if (dateTo) filter.date.$lte = String(dateTo).slice(0, 10);
    }

    const pivotKey = body.pivot_key || body.key;
    const dimension = body.pivot_dimension || body.dimension || 'cat';
    if (pivotKey && pivotKey !== '__other__') {
        if (dimension === 'sub_category') {
            if (pivotKey === '(none)') {
                filter.$and = filter.$and || [];
                filter.$and.push({
                    $or: [
                        { sub_category: { $exists: false } },
                        { sub_category: null },
                        { sub_category: '' },
                    ],
                });
            } else {
                filter.sub_category = pivotKey;
            }
        } else if (dimension === 'vendor') {
            if (pivotKey === '(none)') {
                filter.$and = filter.$and || [];
                filter.$and.push({
                    $or: [
                        { vendor_name: { $exists: false } },
                        { vendor_name: null },
                        { vendor_name: '' },
                    ],
                });
            } else {
                filter.vendor_name = pivotKey;
            }
        } else if (dimension === 'wallet_cat') {
            if (String(pivotKey).includes('|')) {
                const [w, ...rest] = String(pivotKey).split('|');
                const catKey = rest.join('|');
                if (w === 'BANK') filter.wallet = 'BANK';
                else {
                    filter.$and = filter.$and || [];
                    filter.$and.push({
                        $or: [
                            { wallet: 'CASH' },
                            { wallet: { $exists: false } },
                            { wallet: null },
                            { wallet: '' },
                        ],
                    });
                }
                if (catKey) filter.cat = catKey;
            } else if (pivotKey === 'BANK' || pivotKey === 'CASH') {
                // group row — wallet only already handled above if pivot_wallet set
                if (pivotKey === 'BANK') filter.wallet = 'BANK';
            } else {
                filter.cat = pivotKey;
            }
        } else {
            filter.cat = pivotKey;
        }
    }

    const sourceScope = body.source_scope || body.sourceScope;
    if (sourceScope === 'sheet') {
        filter.$and = filter.$and || [];
        filter.$and.push({
            $or: [
                { external_sync_key: { $exists: true, $nin: [null, ''] } },
                { sync_hash: { $exists: true, $nin: [null, ''] } },
            ],
        });
        filter.exclude_from_reports = { $ne: true };
    } else if (sourceScope === 'excluded-reports') {
        filter.exclude_from_reports = true;
    } else if (sourceScope === 'manual') {
        filter.exclude_from_reports = { $ne: true };
        filter.$and = filter.$and || [];
        filter.$and.push({
            $and: [
                {
                    $or: [
                        { external_sync_key: { $exists: false } },
                        { external_sync_key: null },
                        { external_sync_key: '' },
                    ],
                },
                {
                    $or: [
                        { sync_hash: { $exists: false } },
                        { sync_hash: null },
                        { sync_hash: '' },
                    ],
                },
            ],
        });
        // "bank" scope needs matched statement ids — handled by caller when needed
    }

    const q = String(body.q || '').trim();
    if (q) {
        // Search understands three shapes beyond plain substring text:
        //  * wildcards — `*` / `?` become regex wildcards ("bes*dd")
        //  * month names — "nov", "november 2026", "nov 26" match entry dates
        //  * explicit dates / ranges — "2026-11-13", "13-11-2026",
        //    "01-11-2026 to 30-11-2026" (also ".."), ISO or dd-mm-yyyy.
        // Dates are ISO strings, so prefix regexes and lexicographic range
        // comparisons are correct. All of these union with the text match.
        const hasWildcard = /[*?]/.test(q);
        const regexSrc = hasWildcard
            ? escapeRe(q).replace(/\\\*/g, '.*').replace(/\\\?/g, '.')
            : escapeRe(q);
        const re = { $regex: regexSrc, $options: 'i' };
        const textOr = [
            { description: re },
            { vendor_name: re },
            { vendor_invoice: re },
            { bank_reference: re },
            { sub_category: re },
            { cat: re },
            { wallet: re },
        ];
        parseLedgerDateQuery(q).forEach((clause) => textOr.push(clause));
        // Numeric queries also match amount substring ("81" → 81500).
        const amtQ = q.replace(/[^\d.]/g, '');
        if (amtQ) {
            textOr.push({
                $expr: {
                    $regexMatch: {
                        input: { $toString: '$amount' },
                        regex: escapeRe(amtQ),
                    },
                },
            });
        }
        filter.$and = filter.$and || [];
        filter.$and.push({ $or: textOr });
    }

    const noVouchers = body.no_vouchers === true
        || body.no_vouchers === '1'
        || body.no_vouchers === 'true'
        || body.noVouchers === true;
    if (noVouchers) {
        filter.$and = filter.$and || [];
        filter.$and.push({
            $or: [
                { voucherIds: { $exists: false } },
                { voucherIds: { $size: 0 } },
            ],
        });
    }

    // Excel-style column filters from the ledger UI (passbook/bills stay client-side).
    const and = () => { filter.$and = filter.$and || []; return filter.$and; };
    const pushOr = (ors) => { if (ors.length) and().push({ $or: ors }); };
    const textRe = (s) => ({ $regex: escapeRe(String(s).trim()), $options: 'i' });

    const colDate = String(body.col_date || '').trim();
    if (colDate) {
        // `date` is stored as ISO string/Date — normalize to string and substring-match.
        and().push({
            $expr: {
                $regexMatch: {
                    input: { $toString: '$date' },
                    regex: escapeRe(colDate),
                    options: 'i',
                },
            },
        });
    }

    const colDesc = String(body.col_description || '').trim();
    if (colDesc) {
        const re = textRe(colDesc);
        pushOr([{ description: re }, { bank_reference: re }, { vendor_invoice: re }]);
    }

    const colType = String(body.col_type || '').trim().toLowerCase();
    if (colType) {
        // Client joins tokens: 'income'|'expense' 'no reports' 'reconciled'.
        // 'reconciled' can't be evaluated server-side — skip it (client post-filter).
        const wantsIn = colType.includes('income');
        const wantsOut = colType.includes('expense');
        if (wantsIn && !wantsOut) filter.type = 'IN';
        else if (wantsOut && !wantsIn) filter.type = 'OUT';
        if (colType.includes('no report')) filter.exclude_from_reports = true;
    }

    const colCat = String(body.col_cat || '').trim();
    if (colCat) {
        const re = textRe(colCat);
        pushOr([{ cat: re }, { sub_category: re }, { vendor_name: re }]);
    }

    const colWallet = String(body.col_wallet || '').trim();
    if (colWallet) {
        const re = textRe(colWallet);
        pushOr([{ wallet: re }]);
    }

    let colAmount = null;
    if (body.col_amount) {
        try { colAmount = typeof body.col_amount === 'string' ? JSON.parse(body.col_amount) : body.col_amount; } catch { colAmount = null; }
    }
    if (colAmount && colAmount.kind === 'number') {
        const v = parseFloat(colAmount.value);
        const v2 = parseFloat(colAmount.value2);
        // Signed amount: IN → +amount, OUT → −amount.
        const signed = { $cond: [{ $eq: ['$type', 'IN'] }, '$amount', { $multiply: ['$amount', -1] }] };
        const op = colAmount.op;
        const exprs = [];
        // eq matches the displayed magnitude — "equals 1" should hit a −₹1 expense too.
        const absSigned = { $abs: signed };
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

    return filter;
}

export function ledgerListPaging(body = {}, { defaultLimit = 50, maxLimit = 200 } = {}) {
    const limit = Math.min(Math.max(Number(body.limit) || defaultLimit, 1), maxLimit);
    const offset = Math.max(Number(body.offset) || 0, 0);
    return { limit, offset };
}

const BALANCE_TOLERANCE = 0.01;

/** Slim projection for the enrichment pass — everything the ledger table
 * needs from statement lines, none of the narration bulk. */
const ENRICH_IMPORT_PROJECTION = {
    id: 1,
    created_at: 1,
    file_name: 1,
    'lines.id': 1,
    'lines.transaction_id': 1,
    'lines.match_status': 1,
    'lines.balance': 1,
    'lines.credit': 1,
    'lines.debit': 1,
    'lines.line_date': 1,
    'lines.line_order': 1,
    'lines.order_source': 1,
    'lines.source_row_index': 1,
    'lines.import_id': 1,
};

/**
 * Join ledger rows to their matched bank statement lines server-side, with
 * the same live opening-balance walk the client used to run — so the ledger
 * page never needs the bank_imports pack (PATTERNS.md §19 companion).
 *
 * Ported from the client annotateStatementLineBalances(): persisted
 * computed_balance goes stale after manual reordering, so the walk is always
 * live from the opening baseline over lines in compareLineOrder order.
 */
function enrichRowsWithStatementLines(entries, imports, config) {
    const lines = [];
    const importById = new Map();
    for (const imp of imports || []) {
        importById.set(imp.id, imp);
        for (const line of imp.lines || []) {
            if (!line.import_id) line.import_id = imp.id;
            lines.push(line);
        }
    }
    if (!lines.length) return;
    lines.sort((a, b) => compareLineOrder(a, b, importById));

    const bank = config?.bankAccount || {};
    const openingRaw = bank.opening_balance;
    const opening = openingRaw != null && openingRaw !== '' && !Number.isNaN(parseFloat(openingRaw))
        ? parseFloat(openingRaw)
        : null;
    const openingDate = bank.opening_balance_date ? String(bank.opening_balance_date).slice(0, 10) : null;

    const computedById = new Map();
    if (opening != null) {
        let running = opening;
        for (const line of lines) {
            const onOrAfter = !openingDate || String(line.line_date || '') >= openingDate;
            if (!onOrAfter) continue;
            running += parseFloat(line.credit || 0) - parseFloat(line.debit || 0);
            computedById.set(line.id, running);
        }
    }

    const byTxnId = new Map();
    for (const line of lines) {
        if (line.transaction_id) byTxnId.set(String(line.transaction_id), line);
    }

    for (const t of entries) {
        const line = byTxnId.get(String(t.id || t._id || ''));
        if (!line) continue;
        const onOrAfter = !openingDate || String(line.line_date || '') >= openingDate;
        let computedBalance = null;
        let passbookMismatch = false;
        if (opening != null && onOrAfter) {
            computedBalance = computedById.has(line.id)
                ? computedById.get(line.id)
                : (line.computed_balance != null && line.computed_balance !== ''
                    ? parseFloat(line.computed_balance)
                    : null);
            const passbookBal = linePassbookBalance(line);
            if (computedBalance != null && passbookBal != null
                && Math.abs(computedBalance - passbookBal) > BALANCE_TOLERANCE) {
                passbookMismatch = true;
            }
        }
        t.bank_line = {
            matched: line.match_status === 'MATCHED' || !!line.transaction_id,
            line_id: line.id,
            line_date: line.line_date || null,
            line_order: line.line_order ?? null,
            order_source: line.order_source || null,
            source_row_index: line.source_row_index ?? null,
            passbook_balance: linePassbookBalance(line),
            computed_balance: computedBalance,
            passbook_mismatch: passbookMismatch,
        };
    }
}

/**
 * Paginated ledger list.
 */
export async function loadLedgerPage(db, apartmentId, body = {}) {
    const filter = buildLedgerListFilter(apartmentId, body);
    const { limit, offset } = ledgerListPaging(body);

    // source_scope=bank: rows matched on statement — need matched ids from imports
    if ((body.source_scope || body.sourceScope) === 'bank') {
        const matchedIds = await collectMatchedTxnIds(db, apartmentId);
        filter.id = { $in: matchedIds.length ? matchedIds : ['__none__'] };
        filter.exclude_from_reports = { $ne: true };
        // exclude sheet-synced
        filter.$and = filter.$and || [];
        filter.$and.push({
            $and: [
                {
                    $or: [
                        { external_sync_key: { $exists: false } },
                        { external_sync_key: null },
                        { external_sync_key: '' },
                    ],
                },
                {
                    $or: [
                        { sync_hash: { $exists: false } },
                        { sync_hash: null },
                        { sync_hash: '' },
                    ],
                },
            ],
        });
    } else if ((body.source_scope || body.sourceScope) === 'omitted') {
        // excluded OR unstructured manual — approximate as exclude_from_reports OR (no sheet keys)
        // Keep simple: exclude_from_reports OR no sync keys (manual-ish)
        delete filter.exclude_from_reports;
        filter.$or = [
            { exclude_from_reports: true },
            {
                $and: [
                    {
                        $or: [
                            { external_sync_key: { $exists: false } },
                            { external_sync_key: null },
                            { external_sync_key: '' },
                        ],
                    },
                    {
                        $or: [
                            { sync_hash: { $exists: false } },
                            { sync_hash: null },
                            { sync_hash: '' },
                        ],
                    },
                ],
            },
        ];
    }

    const col = db.collection('ledger_entries');

    // Column sort — whitelist. Default stays date desc (passbook order);
    // amount sorts signed (IN positive / OUT negative), bills sorts by the
    // number of linked voucher ids, passbook by stored running balance.
    const sortField = String(body.sort || '').toLowerCase();
    const sortDir = String(body.sort_dir || '').toLowerCase() === 'asc' ? 1 : -1;
    const SIMPLE_SORTS = {
        cat: 'cat',
        wallet: 'wallet',
        description: 'description',
        type: 'type',
        passbook: 'running_balance_after',
    };

    let entriesPromise;
    if (sortField === 'amount' || sortField === 'bills' || sortField === 'files') {
        if (sortField === 'files') {
            // Attachment count: ledger row's own receipt/proof files plus the
            // attachment arrays of linked non-void vouchers. Expense-plan
            // attachments live in the config doc and are not counted here —
            // rows whose only files are plan attachments sort as zero.
            entriesPromise = col.aggregate([
                { $match: filter },
                {
                    $lookup: {
                        from: 'vouchers',
                        let: { txnId: { $ifNull: ['$id', '$_id'] } },
                        pipeline: [
                            {
                                $match: {
                                    $expr: {
                                        $and: [
                                            { $eq: ['$transaction_id', '$$txnId'] },
                                            { $ne: ['$status', 'void'] },
                                        ],
                                    },
                                },
                            },
                            { $project: { n: { $size: { $ifNull: ['$attachment_urls', []] } } } },
                        ],
                        as: '__ldocs',
                    },
                },
                {
                    $addFields: {
                        __sortval: {
                            $add: [
                                { $size: { $ifNull: ['$receipt_urls', []] } },
                                { $size: { $ifNull: ['$bank_proof_urls', []] } },
                                { $cond: [{ $gt: ['$receipt_url', null] }, 1, 0] },
                                { $sum: '$__ldocs.n' },
                            ],
                        },
                    },
                },
                { $sort: { __sortval: sortDir, date: -1, created_at: -1 } },
                { $skip: offset },
                { $limit: limit },
                { $project: { __sortval: 0, __ldocs: 0 } },
            ]).toArray();
        } else {
            const sortExpr = sortField === 'amount'
                ? { $cond: [{ $eq: ['$type', 'IN'] }, '$amount', { $multiply: [{ $ifNull: ['$amount', 0] }, -1] }] }
                : { $size: { $ifNull: ['$voucherIds', []] } };
            entriesPromise = col.aggregate([
                { $match: filter },
                { $addFields: { __sortval: sortExpr } },
                { $sort: { __sortval: sortDir, date: -1, created_at: -1 } },
                { $skip: offset },
                { $limit: limit },
                { $project: { __sortval: 0 } },
            ]).toArray();
        }
    } else if (sortField === 'date' || !sortField) {
        entriesPromise = col.find(filter)
            .sort({ date: sortDir, created_at: sortDir })
            .skip(offset).limit(limit).toArray();
    } else if (SIMPLE_SORTS[sortField]) {
        entriesPromise = col.find(filter)
            .sort({ [SIMPLE_SORTS[sortField]]: sortDir, date: -1, created_at: -1 })
            .skip(offset).limit(limit).toArray();
    } else {
        entriesPromise = col.find(filter)
            .sort({ date: -1, created_at: -1 })
            .skip(offset).limit(limit).toArray();
    }

    // Entries, count, boot config, and slim statement imports are independent
    // — fire them together instead of paying a round trip per stage.
    const configPromise = db.collection('finance_config').findOne(aptFilter(apartmentId));
    const importsPromise = db.collection('bank_imports')
        .find(aptFilter(apartmentId))
        .project(ENRICH_IMPORT_PROJECTION)
        .toArray();
    const [total, entries, configDoc, imports] = await Promise.all([
        col.countDocuments(filter),
        entriesPromise,
        configPromise,
        importsPromise,
    ]);

    const config = configDoc || {};
    enrichRowsWithStatementLines(entries, imports, config);
    const lb = config.ledgerBalance || {};

    // Paginated rows rely on stored running_balance_after for the calculated
    // column — recompute live when it is stale or was never recalculated.
    const bankRowsMissingBalance = entries.some((t) =>
        String(t.wallet || '').toUpperCase() === 'BANK'
        && !t.excluded_from_ledger
        && (t.running_balance_after == null || t.running_balance_after === ''));
    if ((lb.needsRecalc === true || bankRowsMissingBalance)
        && config.bankAccount?.opening_balance != null) {
        try {
            // The full-collection walk only changes on mutations, which already
            // invalidate the apartment cache — without this, a stuck needsRecalc
            // flag makes every infinite-scroll page and filter change rescan
            // the entire ledger + imports.
            const { byId } = await cachedApartmentRead(
                apartmentId,
                'finance:ledgerRunningBalances',
                () => computeLedgerRunningBalances(db, apartmentId, config),
            );
            for (const t of entries) {
                const id = String(t._id || t.id);
                if (byId.has(id)) t.running_balance_after = byId.get(id);
            }
        } catch (err) {
            console.warn('[finance/ledger] live balance overlay failed:', err?.message || err);
        }
    }

    // Pool attachments of linked vouchers onto each row. The ledger MPA never
    // loads the vouchers collection client-side, so the attachment graph there
    // has nothing to traverse — this enrichment is what makes the paperclip
    // count and the files viewer work on ledger rows (PATTERNS.md §19).
    const pageTxnIds = [...new Set(entries.map((t) => String(t.id || t._id || '')).filter(Boolean))];
    if (pageTxnIds.length) {
        const linkedDocs = await db.collection('vouchers').find({
            ...aptFilter(apartmentId),
            transaction_id: { $in: pageTxnIds },
            status: { $ne: 'void' },
        }).project({ transaction_id: 1, attachment_urls: 1 }).toArray();
        const attachKeyOf = (entry) => {
            if (!entry) return null;
            if (typeof entry === 'object' && entry.key) return String(entry.key).replace(/^r2:/, '');
            if (typeof entry === 'string') return entry.replace(/^r2:/, '');
            return null;
        };
        const byTxn = new Map();
        linkedDocs.forEach((doc) => {
            const key = String(doc.transaction_id || '');
            if (!key) return;
            if (!byTxn.has(key)) byTxn.set(key, { entries: [], seen: new Set() });
            const bucket = byTxn.get(key);
            (doc.attachment_urls || []).forEach((entry) => {
                const k = attachKeyOf(entry);
                if (k && bucket.seen.has(k)) return;
                if (k) bucket.seen.add(k);
                bucket.entries.push(entry);
            });
        });
        entries.forEach((t) => {
            const pooled = byTxn.get(String(t.id || t._id || ''));
            if (pooled?.entries.length) t.linked_attachments = pooled.entries;
        });
    }

    return {
        entries,
        total,
        offset,
        limit,
        hasMore: offset + entries.length < total,
        ledgerBalance: {
            needsRecalc: lb.needsRecalc === true,
            dirtyFromDate: lb.dirtyFromDate || null,
            lastRecalcAt: lb.lastRecalcAt || null,
            closing: lb.closing != null && !Number.isNaN(parseFloat(lb.closing))
                ? parseFloat(lb.closing)
                : null,
        },
    };
}

async function collectMatchedTxnIds(db, apartmentId) {
    const imports = await db.collection('bank_imports')
        .find(aptFilter(apartmentId))
        .project({ 'lines.match_status': 1, 'lines.transaction_id': 1 })
        .toArray();
    const ids = new Set();
    for (const imp of imports || []) {
        for (const line of imp.lines || []) {
            if (line.match_status === 'MATCHED' && line.transaction_id) {
                ids.add(String(line.transaction_id));
            }
        }
    }
    return [...ids];
}

/**
 * BANK ledger rows not matched on any statement line — for bank recon UI.
 */
export async function loadUnmatchedBankLedger(db, apartmentId, body = {}) {
    const matchedIds = await collectMatchedTxnIds(db, apartmentId);
    const filter = {
        ...aptFilter(apartmentId),
        wallet: 'BANK',
        excluded_from_ledger: { $ne: true },
    };
    if (matchedIds.length) {
        filter.id = { $nin: matchedIds };
    }
    const type = body.type;
    if (type === 'IN' || type === 'OUT') filter.type = type;

    const limit = Math.min(Math.max(Number(body.limit) || 500, 1), 2000);
    const entries = await db.collection('ledger_entries')
        .find(filter)
        .project({
            id: 1,
            date: 1,
            amount: 1,
            type: 1,
            cat: 1,
            description: 1,
            vendor_name: 1,
            wallet: 1,
            bank_reference: 1,
            bank_payment_type: 1,
            excluded_from_ledger: 1,
        })
        .sort({ date: -1, created_at: -1 })
        .limit(limit)
        .toArray();

    return {
        entries,
        total: entries.length,
        matchedCount: matchedIds.length,
    };
}

/**
 * Export filtered ledger (higher cap). Same filters as list.
 */
export async function exportLedgerPage(db, apartmentId, body = {}) {
    return loadLedgerPage(db, apartmentId, {
        ...body,
        limit: Math.min(Math.max(Number(body.limit) || 5000, 1), 10000),
        offset: Math.max(Number(body.offset) || 0, 0),
    });
}

export { dayKey, collectMatchedTxnIds };
