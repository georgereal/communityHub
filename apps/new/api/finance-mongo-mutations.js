/**
 * Finance-New Mongo mutations — classic action names from finance-mutations.js
 * plus tableWrite for billing/helpers that used supabase.from directly.
 */
import crypto from 'node:crypto';
import {
    requireAnyApartmentPermission,
    requireApartmentPermission,
    requireApartmentCrud,
    userHasPermission,
} from '../../../packages/server/serverAuth.js';
import { readJsonBody } from '../../../packages/server/httpRequest.js';
import { getMongoDb } from '../../../packages/server/mongoClient.js';
import { logMongoApi } from '../../../packages/server/mongoLog.js';
import { loadBankLedgerChronological } from './financeMongo/services/ledgerBalances.js';
import {
    isR2Configured,
    r2PutObject,
    r2DeleteObjects,
    buildFinanceDocObjectKey,
    buildExpensePlanObjectKey,
    extForRecordMime,
    attachmentObjectKey,
    isAllowedFinanceDocObjectKey,
} from '../../../packages/server/r2Storage.js';

const VIEW_PERMS = ['accounts.view', 'accounts.edit', 'accounts.bills_entry'];
const BILLS_WRITE = ['accounts.edit', 'accounts.bills_entry'];
const roundMoney = (n) => Math.round((Number(n) || 0) * 100) / 100;
const apt = (apartmentId) => ({ apartment_id: apartmentId });
const nowIso = () => new Date().toISOString();
const uid = () => crypto.randomUUID();

function normalizeKeptAttachments(kept = []) {
    return (kept || [])
        .map((entry) => {
            if (entry && typeof entry === 'object' && entry.key) {
                const key = String(entry.key).trim();
                if (!isAllowedFinanceDocObjectKey(key)) return null;
                const purpose = String(entry.purpose || '').toLowerCase() === 'payment' ? 'payment' : 'bill';
                return {
                    key,
                    contentType: String(entry.contentType || 'application/octet-stream'),
                    originalName: String(entry.originalName || '').slice(0, 512),
                    bytes: Number(entry.bytes) || 0,
                    uploadedAt: entry.uploadedAt || nowIso(),
                    purpose,
                };
            }
            const key = attachmentObjectKey(entry);
            if (!key || !isAllowedFinanceDocObjectKey(key)) return null;
            return {
                key,
                contentType: 'application/octet-stream',
                originalName: key.split('/').pop() || key,
                bytes: 0,
                uploadedAt: nowIso(),
                purpose: 'bill',
            };
        })
        .filter(Boolean);
}

async function uploadFinanceDocFilesToR2(apartmentId, files = [], { kind } = {}) {
    if (!files.length) return [];
    if (!isR2Configured()) {
        throw Object.assign(
            new Error('Object storage is not configured (set R2 credentials and bucket).'),
            { status: 503 },
        );
    }
    const uploaded = [];
    for (const file of files) {
        const mime = String(file.mimeType || 'application/octet-stream').toLowerCase();
        const ext = extForRecordMime(mime);
        if (!ext) {
            throw Object.assign(
                new Error('Only images (JPEG, PNG, WebP, GIF) or PDF files are supported for document attachments.'),
                { status: 400 },
            );
        }
        const body = Buffer.from(String(file.base64 || ''), 'base64');
        const key = buildFinanceDocObjectKey({
            orgName: apartmentId,
            kind: kind === 'IN' ? 'IN' : 'OUT',
            mimeOrExt: mime,
        });
        // eslint-disable-next-line no-await-in-loop
        await r2PutObject({ key, body, contentType: mime });
        const purpose = String(file.purpose || '').toLowerCase() === 'payment' ? 'payment' : 'bill';
        uploaded.push({
            key,
            contentType: mime,
            originalName: String(file.name || '').slice(0, 512),
            bytes: body.length,
            uploadedAt: nowIso(),
            purpose,
        });
    }
    return uploaded;
}

function normalizeExpensePlanAttachments(kept = []) {
    return (kept || [])
        .map((entry) => {
            if (entry && typeof entry === 'object' && entry.key) {
                const key = String(entry.key).trim();
                if (!isAllowedFinanceDocObjectKey(key)) return null;
                return {
                    key,
                    contentType: String(entry.contentType || 'application/octet-stream'),
                    originalName: String(entry.originalName || '').slice(0, 512),
                    bytes: Number(entry.bytes) || 0,
                    uploadedAt: entry.uploadedAt || nowIso(),
                    purpose: 'proposal',
                };
            }
            const key = attachmentObjectKey(entry);
            if (!key || !isAllowedFinanceDocObjectKey(key)) return null;
            return {
                key,
                contentType: 'application/octet-stream',
                originalName: key.split('/').pop() || key,
                bytes: 0,
                uploadedAt: nowIso(),
                purpose: 'proposal',
            };
        })
        .filter(Boolean);
}

async function uploadExpensePlanFilesToR2(apartmentId, files = []) {
    if (!files.length) return [];
    if (!isR2Configured()) {
        throw Object.assign(
            new Error('Object storage is not configured (set R2 credentials and bucket).'),
            { status: 503 },
        );
    }
    const uploaded = [];
    for (const file of files) {
        const mime = String(file.mimeType || 'application/octet-stream').toLowerCase();
        const ext = extForRecordMime(mime);
        if (!ext) {
            throw Object.assign(
                new Error('Only images (JPEG, PNG, WebP, GIF) or PDF files are supported for proposal/invoice attachments.'),
                { status: 400 },
            );
        }
        const body = Buffer.from(String(file.base64 || ''), 'base64');
        const key = buildExpensePlanObjectKey({
            orgName: apartmentId,
            mimeOrExt: mime,
        });
        // eslint-disable-next-line no-await-in-loop
        await r2PutObject({ key, body, contentType: mime });
        uploaded.push({
            key,
            contentType: mime,
            originalName: String(file.name || '').slice(0, 512),
            bytes: body.length,
            uploadedAt: nowIso(),
            purpose: 'proposal',
        });
    }
    return uploaded;
}

async function mergeExpensePlanAttachments(db, apartmentId, planId, existingAttachments, body) {
    const previous = Array.isArray(existingAttachments) ? existingAttachments : [];
    const hasKeep = Object.prototype.hasOwnProperty.call(body, 'keepAttachments')
        || Object.prototype.hasOwnProperty.call(body, 'keepAttachmentPaths');
    const kept = normalizeExpensePlanAttachments(
        hasKeep
            ? (body.keepAttachments || body.keepAttachmentPaths || [])
            : (body.attachment_urls || previous),
    );
    let uploaded = [];
    if (body.newAttachmentFiles?.length) {
        uploaded = await uploadExpensePlanFilesToR2(apartmentId, body.newAttachmentFiles);
    }
    const keepKeys = new Set(kept.map((a) => a.key));
    const removeFromBody = (body.removeAttachments || [])
        .map((a) => (a && typeof a === 'object' ? a.key : attachmentObjectKey(a)))
        .filter((k) => k && isAllowedFinanceDocObjectKey(k));
    const removedByOmit = previous
        .map((a) => attachmentObjectKey(a))
        .filter((k) => k && isAllowedFinanceDocObjectKey(k) && !keepKeys.has(k));
    const removeKeys = [...new Set([...removeFromBody, ...removedByOmit])];
    const deletable = await unreferencedKeys(db, apartmentId, removeKeys, { planId });
    if (deletable.length && isR2Configured()) {
        try { await r2DeleteObjects(deletable); } catch { /* keep save even if R2 delete fails */ }
    }
    return [...kept, ...uploaded];
}

/**
 * Keys that no other bill or plan record still references. A file shared by a plan and a bill
 * is only deleted from R2 when the last reference goes away.
 */
async function unreferencedKeys(db, apartmentId, keys, { voucherId = null, planId = null } = {}) {
    const clean = [...new Set((keys || []).filter(Boolean))];
    if (!clean.length) return [];
    const taken = new Set();
    const docs = await db.collection('vouchers').find({ ...apt(apartmentId), attachment_urls: { $exists: true } }).toArray();
    for (const d of docs) {
        if (voucherId && String(d._id) === String(voucherId)) continue;
        for (const a of d.attachment_urls || []) taken.add(attachmentObjectKey(a));
    }
    const cfg = await ensureConfig(db, apartmentId);
    for (const p of [...(cfg.expensePlanItems || []), ...(cfg.expensePlanRecurring || [])]) {
        if (planId && String(p.id) === String(planId)) continue;
        for (const a of p.attachment_urls || []) taken.add(attachmentObjectKey(a));
    }
    return clean.filter((k) => !taken.has(k));
}

async function deleteExpensePlanAttachmentKeys(db, apartmentId, attachments = [], planId = null) {
    const keys = (attachments || [])
        .map((a) => attachmentObjectKey(a))
        .filter((k) => k && isAllowedFinanceDocObjectKey(k));
    const deletable = await unreferencedKeys(db, apartmentId, keys, { planId });
    if (deletable.length && isR2Configured()) {
        try { await r2DeleteObjects(deletable); } catch { /* best-effort */ }
    }
}

/**
 * Give a bill that has no documents the plan's document references (same R2 keys),
 * so the invoice stays reachable from the bill. Bills that already have documents are left alone.
 */
async function copyPlanDocsToBill(db, apartmentId, docId, planRef) {
    if (!planRef || !docId) return null;
    const doc = await db.collection('vouchers').findOne({ _id: String(docId), ...apt(apartmentId) });
    if (!doc || (doc.attachment_urls || []).length) return doc;
    const cfg = await ensureConfig(db, apartmentId);
    const plan = planRef.kind === 'oneoff'
        ? (cfg.expensePlanItems || []).find((x) => String(x.id) === String(planRef.item_id))
        : (cfg.expensePlanRecurring || []).find((x) => String(x.id) === String(planRef.item_id));
    const planDocs = (plan?.attachment_urls || [])
        .filter((a) => { const k = attachmentObjectKey(a); return k && isAllowedFinanceDocObjectKey(k); });
    if (!planDocs.length) return doc;
    const next = { ...doc, attachment_urls: planDocs.map((a) => (a && typeof a === 'object' ? { ...a } : a)), updated_at: nowIso() };
    await db.collection('vouchers').replaceOne({ _id: String(docId) }, next);
    return next;
}

/** Record the bill on a one-off plan item (plan → bill link) and copy the plan's documents onto it. */
async function linkExpensePlanItemDoc(db, apartmentId, body) {
    const id = body.item_id || body.id;
    if (!id) throw Object.assign(new Error('id required.'), { status: 400 });
    const docId = body.finance_document_id ? String(body.finance_document_id) : null;
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanItems || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Plan item not found.'), { status: 404 });
    list[idx] = { ...list[idx], finance_document_id: docId };
    const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
    if (docId) await copyPlanDocsToBill(db, apartmentId, docId, { kind: 'oneoff', item_id: String(id) });
    return { ok: true, item: list[idx], config };
}

async function ensureConfig(db, apartmentId) {
    const col = db.collection('finance_config');
    let cfg = await col.findOne(apt(apartmentId));
    if (!cfg) {
        cfg = {
            _id: apartmentId,
            apartment_id: apartmentId,
            bankAccount: null,
            ledgerBalance: { needsRecalc: false, dirtyFromDate: null, lastRecalcAt: null },
            vendors: [],
            subCategories: [],
            chargeHeads: [],
            penaltyRules: [],
            classificationRules: [],
            chartOfAccounts: [],
            expensePlanItems: [],
            expensePlanRecurring: [],
            _schema: 'v2',
            _remodeledAt: new Date(),
        };
        await col.insertOne(cfg);
    }
    return cfg;
}

async function saveConfig(db, apartmentId, patch) {
    await ensureConfig(db, apartmentId);
    await db.collection('finance_config').updateOne(apt(apartmentId), {
        $set: { ...patch, _remodeledAt: new Date(), _schema: 'v2' },
    });
    return db.collection('finance_config').findOne(apt(apartmentId));
}

const dayKey = (value) => {
    const raw = String(value || '');
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return match ? `${match[1]}-${match[2]}-${match[3]}` : raw.slice(0, 10);
};

const minDay = (a, b) => {
    if (!a) return b || null;
    if (!b) return a;
    return a < b ? a : b;
};

const txnMovement = (t) => {
    const amt = parseFloat(t.amount) || 0;
    return t.type === 'IN' ? amt : -amt;
};

const isBankTxn = (t) => String(t?.wallet || '').toUpperCase() === 'BANK';
const isActiveLedgerTxn = (t) => !t?.excluded_from_ledger;

async function markLedgerBalanceDirty(db, apartmentId, fromDate = null, { recalc = true } = {}) {
    const cfg = await ensureConfig(db, apartmentId);
    const prev = cfg.ledgerBalance || {};
    const next = {
        needsRecalc: true,
        dirtyFromDate: minDay(prev.dirtyFromDate || null, fromDate ? dayKey(fromDate) : null),
        lastRecalcAt: prev.lastRecalcAt || null,
        updated_at: nowIso(),
    };
    if (!recalc) {
        await saveConfig(db, apartmentId, { ledgerBalance: next });
        return next;
    }
    // Balances are maintained inline: the recalc is incremental (seeds from the
    // last trusted row before dirtyFromDate), so a mutation only rewrites the
    // rows after its change point. The dirty window is passed in memory — no
    // intermediate config write — and the final ledgerBalance state is persisted
    // once by the recalc itself. Only when recalc cannot run at all (e.g.
    // opening balance not set) is the dirty marker written as a recovery flag.
    try {
        const result = await recalculateLedgerBalances(db, apartmentId, {
            dirtyFromOverride: next.dirtyFromDate,
            configOverride: cfg,
        });
        return result.ledgerBalance || next;
    } catch {
        await saveConfig(db, apartmentId, { ledgerBalance: next });
        return next;
    }
}

/**
 * Persist running_balance_after on BANK ledger rows.
 * Incremental: seed from last trusted balance before dirtyFromDate, then rewrite forward.
 */
async function recalculateLedgerBalances(db, apartmentId, body = {}) {
    const cfg = body.configOverride || await ensureConfig(db, apartmentId);
    const openingAmt = cfg.bankAccount?.opening_balance;
    const openingDate = dayKey(cfg.bankAccount?.opening_balance_date);
    if (openingAmt == null || Number.isNaN(parseFloat(openingAmt))) {
        throw Object.assign(new Error('Set bank opening balance before recalculating ledger balances.'), { status: 400 });
    }

    const dirtySource = body.dirtyFromOverride !== undefined
        ? body.dirtyFromOverride
        : cfg.ledgerBalance?.dirtyFromDate;
    const full = body.full === true || !dirtySource;
    const dirtyFrom = full
        ? (openingDate || null)
        : minDay(dirtySource, openingDate);

    const { entries, sortDay } = await loadBankLedgerChronological(db, apartmentId);
    let running = parseFloat(openingAmt);
    let startIdx = 0;

    if (!full && dirtyFrom) {
        // Seed from last row strictly before dirtyFrom that already has a balance.
        for (let i = 0; i < entries.length; i += 1) {
            const day = sortDay(entries[i]);
            if (openingDate && day < openingDate) continue;
            if (day < dirtyFrom) {
                if (entries[i].running_balance_after != null
                    && !Number.isNaN(parseFloat(entries[i].running_balance_after))) {
                    running = parseFloat(entries[i].running_balance_after);
                } else {
                    running += txnMovement(entries[i]);
                }
                startIdx = i + 1;
                continue;
            }
            startIdx = i;
            break;
        }
    }

    let updated = 0;
    const ops = [];
    for (let i = 0; i < entries.length; i += 1) {
        const t = entries[i];
        const day = sortDay(t);
        if (openingDate && day < openingDate) {
            if (t.running_balance_after != null) {
                ops.push({
                    updateOne: {
                        filter: { _id: t._id },
                        update: { $set: { running_balance_after: null, updated_at: nowIso() } },
                    },
                });
                updated += 1;
            }
            continue;
        }
        if (i < startIdx) continue;
        running += txnMovement(t);
        const next = roundMoney(running);
        if (t.running_balance_after == null || Math.abs(parseFloat(t.running_balance_after) - next) > 0.001) {
            ops.push({
                updateOne: {
                    filter: { _id: t._id },
                    update: { $set: { running_balance_after: next, updated_at: nowIso() } },
                },
            });
            updated += 1;
        } else {
            // Keep running in sync even if write skipped
            running = parseFloat(t.running_balance_after);
        }
    }

    if (ops.length) {
        // Chunk bulkWrite to avoid huge payloads
        for (let i = 0; i < ops.length; i += 500) {
            // eslint-disable-next-line no-await-in-loop
            await db.collection('ledger_entries').bulkWrite(ops.slice(i, i + 500), { ordered: false });
        }
    }

    // Clear balances on non-BANK / excluded rows that still have a stale value
    await db.collection('ledger_entries').updateMany(
        {
            ...apt(apartmentId),
            running_balance_after: { $ne: null },
            $or: [
                { wallet: { $ne: 'BANK' } },
                { excluded_from_ledger: true },
            ],
        },
        { $set: { running_balance_after: null, updated_at: nowIso() } },
    );

    const ledgerBalance = {
        needsRecalc: false,
        dirtyFromDate: null,
        lastRecalcAt: nowIso(),
        closing: roundMoney(running),
        updated_at: nowIso(),
    };
    const config = await saveConfig(db, apartmentId, { ledgerBalance });
    return {
        ok: true,
        updated,
        fromDate: dirtyFrom,
        full,
        closing: ledgerBalance.closing,
        ledgerBalance,
        config: stripMongo(config),
    };
}

function titleCaseVendorName(name) {
    const ACRONYMS = new Set(['llp', 'pvt', 'ltd', 'llc', 'opc', 'gst', 'dg', 'upi', 'neft', 'rtgs', 'imps', 'bescom', 'bwssb', 'act']);
    const raw = String(name || '').trim().replace(/\s+/g, ' ');
    if (!raw) return '';
    return raw.split(/(\s+|-)/).map((part) => {
        if (!part || /^\s+$/.test(part) || part === '-') return part;
        const lower = part.toLowerCase();
        const bare = lower.replace(/\./g, '');
        if (ACRONYMS.has(bare)) return bare.toUpperCase();
        if (/^\d+[a-z]+$/i.test(part)) {
            return part.replace(/^(\d+)([a-z]+)$/i, (_, n, letters) => n + letters.toUpperCase());
        }
        return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    }).join('');
}

async function touchVendor(db, apartmentId, name) {
    if (!name) return;
    const titled = titleCaseVendorName(name);
    if (!titled) return;
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.vendors || [])];
    const idx = list.findIndex((v) => String(v.name || '').toLowerCase() === titled.toLowerCase());
    if (idx >= 0) {
        list[idx] = {
            ...list[idx],
            name: titled,
            use_count: (list[idx].use_count || 0) + 1,
            last_used_at: nowIso(),
        };
    } else {
        list.push({
            id: uid(),
            apartment_id: apartmentId,
            name: titled,
            notes: null,
            contact_phone: null,
            contact_email: null,
            use_count: 1,
            last_used_at: nowIso(),
        });
    }
    await saveConfig(db, apartmentId, { vendors: list });
}

function stripMongo(doc) {
    if (!doc) return doc;
    const { _schema, _remodeledAt, _migratedAt, ...rest } = doc;
    return rest;
}

async function findLine(db, apartmentId, lineId) {
    const imports = await db.collection('bank_imports').find(apt(apartmentId)).toArray();
    for (const imp of imports) {
        const line = (imp.lines || []).find((l) => String(l.id || l._id) === String(lineId));
        if (line) return { imp, line };
    }
    return null;
}

async function updateLine(db, apartmentId, lineId, patch, { hit: presetHit = null } = {}) {
    const hit = presetHit || await findLine(db, apartmentId, lineId);
    if (!hit) throw Object.assign(new Error('Bank line not found.'), { status: 404 });
    // Positional arrayFilters update — rewrites one array element instead of the
    // entire (potentially hundreds-of-lines) import document.
    const setOps = { _remodeledAt: new Date() };
    for (const [k, v] of Object.entries(patch)) {
        setOps[`lines.$[elem].${k}`] = v;
    }
    await db.collection('bank_imports').updateOne(
        { _id: hit.imp._id },
        { $set: setOps },
        { arrayFilters: [{ $or: [{ 'elem.id': String(lineId) }, { 'elem._id': String(lineId) }] }] },
    );
    return { ...hit.line, ...patch };
}

async function saveTransaction(db, apartmentId, body) {
    const txn = body.transaction || {};
    const id = txn.id || uid();
    const amount = roundMoney(txn.amount);
    if (!(amount > 0)) throw Object.assign(new Error('Enter a valid amount.'), { status: 400 });
    if (!txn.date) throw Object.assign(new Error('Date is required.'), { status: 400 });
    const existing = await db.collection('ledger_entries').findOne({ _id: String(id), ...apt(apartmentId) });
    const doc = {
        ...(existing || {}),
        ...txn,
        _id: String(id),
        id,
        apartment_id: apartmentId,
        type: txn.type === 'IN' ? 'IN' : 'OUT',
        wallet: (txn.wallet || 'CASH').toUpperCase() === 'BANK' ? 'BANK' : 'CASH',
        amount,
        date: String(txn.date).slice(0, 10),
        voucherIds: existing?.voucherIds || [],
        bankLineRefs: existing?.bankLineRefs || [],
        maintenancePayments: Array.isArray(body.allocations)
            ? body.allocations.filter((a) => parseFloat(a.amount || 0) > 0).map((a) => ({
                allocationId: uid(),
                invoiceId: a.invoice_id,
                amount: roundMoney(a.amount),
            }))
            : (existing?.maintenancePayments || []),
        _schema: 'v2',
        _remodeledAt: new Date(),
        updated_at: nowIso(),
    };
    if (!existing) doc.created_at = nowIso();
    await db.collection('ledger_entries').replaceOne({ _id: String(id) }, doc, { upsert: true });

    // Ledger edit is the source of truth — propagate a changed amount down to
    // linked bills and through them to expense plans (one-way only).
    let config = null;
    const prevAmt = existing ? roundMoney(Math.abs(parseFloat(existing.amount) || 0)) : null;
    if (prevAmt != null && prevAmt !== amount && Array.isArray(doc.voucherIds) && doc.voucherIds.length) {
        for (const vid of doc.voucherIds) {
            // eslint-disable-next-line no-await-in-loop
            const vdoc = await db.collection('vouchers').findOne({ _id: String(vid), ...apt(apartmentId) });
            if (!vdoc) continue;
            const next = { ...vdoc, amount, updated_at: nowIso() };
            // eslint-disable-next-line no-await-in-loop
            await db.collection('vouchers').replaceOne({ _id: String(vid) }, next);
            const planRef = await findExpensePlanRef(db, apartmentId, next);
            if (planRef) {
                // eslint-disable-next-line no-await-in-loop
                const res = await applyExpensePlanActual(db, apartmentId, planRef, { amount });
                if (res?.config) config = res.config;
            }
        }
    }

    // Sync allocations onto dues invoices
    if (txn.cat === 'Maintenance Collection' && Array.isArray(body.allocations)) {
        for (const a of body.allocations) {
            if (!(parseFloat(a.amount || 0) > 0) || !a.invoice_id) continue;
            await db.collection('dues_invoices').updateOne(
                { _id: String(a.invoice_id), ...apt(apartmentId) },
                {
                    $pull: { payments: { transaction_id: id } },
                },
            );
            await db.collection('dues_invoices').updateOne(
                { _id: String(a.invoice_id), ...apt(apartmentId) },
                {
                    $push: {
                        payments: {
                            id: uid(),
                            transaction_id: id,
                            amount: roundMoney(a.amount),
                            created_at: nowIso(),
                        },
                    },
                },
            );
        }
    }

    if (doc.vendor_name) await touchVendor(db, apartmentId, doc.vendor_name);

    // Only amount / type / wallet / date / exclusion change running balances.
    // Description, category, vendor, etc. must not force Recalculate.
    const balanceSnap = (t) => (t ? {
        amount: roundMoney(t.amount),
        type: t.type === 'IN' ? 'IN' : 'OUT',
        wallet: String(t.wallet || 'CASH').toUpperCase() === 'BANK' ? 'BANK' : 'CASH',
        date: String(t.date || '').slice(0, 10),
        excluded_from_ledger: !!t.excluded_from_ledger,
    } : null);
    const beforeBal = balanceSnap(existing);
    const afterBal = balanceSnap(doc);
    const balanceFieldsChanged = !beforeBal
        || ['amount', 'type', 'wallet', 'date', 'excluded_from_ledger']
            .some((k) => beforeBal[k] !== afterBal[k]);
    const touchesBankLedger = isBankTxn(doc) || isBankTxn(existing);
    let ledgerBalance = null;
    if (balanceFieldsChanged && touchesBankLedger && !body._deferRecalc) {
        ledgerBalance = await markLedgerBalanceDirty(
            db,
            apartmentId,
            minDay(existing?.date, doc.date),
        );
    }
    return {
        ok: true,
        transaction: stripMongo(doc),
        entry: stripMongo(doc),
        ledgerBalance,
        config,
    };
}

async function deleteTransaction(db, apartmentId, body) {
    const id = body.transaction_id || body.id;
    if (!id) throw Object.assign(new Error('transaction_id required.'), { status: 400 });
    const existing = await db.collection('ledger_entries').findOne({ _id: String(id), ...apt(apartmentId) });
    await db.collection('vouchers').updateMany(
        { ...apt(apartmentId), $or: [{ transaction_id: id }, { ledgerEntryId: id }] },
        { $set: { transaction_id: null, ledgerEntryId: null, status: 'paid' } },
    );
    const imports = await db.collection('bank_imports').find(apt(apartmentId)).toArray();
    for (const imp of imports) {
        let changed = false;
        const lines = (imp.lines || []).map((l) => {
            if (String(l.transaction_id) !== String(id)) return l;
            changed = true;
            return {
                ...l, transaction_id: null, match_status: 'UNMATCHED', matched_at: null, matched_by: null,
            };
        });
        if (changed) {
            await db.collection('bank_imports').updateOne({ _id: imp._id }, { $set: { lines } });
        }
    }
    await db.collection('dues_invoices').updateMany(
        apt(apartmentId),
        { $pull: { payments: { transaction_id: id } } },
    );
    await db.collection('ledger_entries').deleteOne({ _id: String(id), ...apt(apartmentId) });
    let ledgerBalance = null;
    if (existing && isBankTxn(existing) && isActiveLedgerTxn(existing) && !body._deferRecalc) {
        ledgerBalance = await markLedgerBalanceDirty(db, apartmentId, existing.date);
    }
    return { ok: true, ledgerBalance, deletedDate: existing?.date || null, wasBank: !!(existing && isBankTxn(existing) && isActiveLedgerTxn(existing)) };
}

async function deleteTransactions(db, apartmentId, body) {
    const ids = [...new Set((body.transaction_ids || []).filter(Boolean))];
    let dirtyFrom = null;
    for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        const res = await deleteTransaction(db, apartmentId, { transaction_id: id, _deferRecalc: true });
        if (res?.wasBank) dirtyFrom = minDay(dirtyFrom, res.deletedDate);
    }
    // Single incremental recalc from the earliest deleted BANK row.
    if (dirtyFrom) await markLedgerBalanceDirty(db, apartmentId, dirtyFrom);
    return { ok: true, deleted: ids.length };
}

function resolveVoucherStatus(doc, transactionId) {
    if (doc.status === 'void') return 'void';
    if (transactionId) return 'linked';
    if (['paid', 'unpaid', 'linked'].includes(doc.status)) return doc.status;
    return 'unpaid';
}

function paymentNotesFromLedgerTxn(txn) {
    if (!txn) return null;
    const wallet = String(txn.wallet || '').toUpperCase();
    const type = txn.type;
    const cat = String(txn.cat || '');
    const ref = String(txn.bank_reference || txn.cheque_no || '').trim();
    const date = String(txn.date || '').slice(0, 10);
    const paidOn = date ? `\nPaid on: ${date}` : '';
    const hay = `${ref} ${txn.description || ''}`.toLowerCase();
    const fromWallet = wallet !== 'BANK' || (cat === 'Petty Cash' && type === 'IN');
    if (fromWallet) return `Payment: Cash${paidOn}`;
    if (/upi|neft|imps|rtgs|online/.test(hay)) {
        return `Online: ${ref || String(txn.description || 'Bank').slice(0, 48)}${paidOn}`;
    }
    if (ref) return `Cheque: ${ref}${paidOn}`;
    if (wallet === 'BANK') return `Online: ${String(txn.description || 'Bank').slice(0, 48)}${paidOn}`;
    return `Payment: Cash${paidOn}`;
}

function notesNeedPaymentMode(notes) {
    const text = String(notes || '').trim();
    if (!text) return true;
    if (/Payment:\s*Unpaid/i.test(text)) return true;
    if (/^Cheque:\s*/i.test(text) || /^Online:\s*/i.test(text) || /Payment:\s*Cash/i.test(text)) return false;
    return true;
}

async function saveFinanceDocument(db, apartmentId, userId, body) {
    const raw = body.document || {};
    const id = raw.id || uid();
    const kind = raw.kind === 'IN' ? 'IN' : 'OUT';
    const amount = roundMoney(raw.amount);
    if (!(amount > 0)) throw Object.assign(new Error('Enter a valid amount.'), { status: 400 });
    if (!raw.doc_date && !raw.date) throw Object.assign(new Error('Date is required.'), { status: 400 });
    const existing = await db.collection('vouchers').findOne({ _id: String(id), ...apt(apartmentId) });
    const prevTxn = existing?.transaction_id || existing?.ledgerEntryId || null;

    // Office staff (accounts.bills_entry without accounts.edit) capture documents;
    // reconciliation belongs to the manager. They cannot set or change ledger links,
    // and cannot edit a document once it is linked.
    const canManage = await userHasPermission(null, userId, apartmentId, 'accounts.edit', { mongoOnly: true });
    if (!canManage) {
        if (existing && prevTxn) {
            throw Object.assign(new Error('This document is linked to the ledger — only an accounts manager can edit it.'), { status: 403 });
        }
        if (raw.transaction_id || raw.ledgerEntryId) {
            throw Object.assign(new Error('Linking documents to the ledger requires an accounts manager.'), { status: 403 });
        }
    }
    const transactionId = canManage
        ? (raw.transaction_id || raw.ledgerEntryId || null)
        : prevTxn;
    const kept = normalizeKeptAttachments(
        body.keepAttachments || body.keepAttachmentPaths || raw.attachment_urls || existing?.attachment_urls || [],
    );
    let uploaded = [];
    if (body.newAttachmentFiles?.length) {
        uploaded = await uploadFinanceDocFilesToR2(apartmentId, body.newAttachmentFiles, { kind });
    }
    const removeList = body.removeAttachments || [];
    const removeKeys = removeList
        .map((a) => (a && typeof a === 'object' ? a.key : attachmentObjectKey(a)))
        .filter((k) => k && isAllowedFinanceDocObjectKey(k));
    const deletable = await unreferencedKeys(db, apartmentId, removeKeys, { voucherId: id });
    if (deletable.length && isR2Configured()) {
        try { await r2DeleteObjects(deletable); } catch { /* keep save even if R2 delete fails */ }
    }
    const doc = {
        ...(existing || {}),
        ...raw,
        _id: String(id),
        id,
        apartment_id: apartmentId,
        kind,
        doc_date: String(raw.doc_date || raw.date).slice(0, 10),
        amount,
        transaction_id: transactionId,
        ledgerEntryId: transactionId,
        status: resolveVoucherStatus(raw, transactionId),
        attachment_urls: [...kept, ...uploaded],
        source: raw.source === 'excel' ? 'excel' : (raw.source || 'manual'),
        vendor_name: raw.vendor_name ? titleCaseVendorName(raw.vendor_name) : (raw.vendor_name ?? existing?.vendor_name ?? null),
        expense_plan_item_id: raw.expense_plan_item_id || existing?.expense_plan_item_id || null,
        expense_plan_recurring_id: raw.expense_plan_recurring_id || existing?.expense_plan_recurring_id || null,
        expense_plan_date: raw.expense_plan_date || existing?.expense_plan_date || null,
        updated_at: nowIso(),
        _schema: 'v2',
        _remodeledAt: new Date(),
    };
    if (!existing) {
        doc.created_at = nowIso();
        doc.created_by = userId || null;
    }
    await db.collection('vouchers').replaceOne({ _id: String(id) }, doc, { upsert: true });
    if (prevTxn && prevTxn !== transactionId) {
        await db.collection('ledger_entries').updateOne({ _id: String(prevTxn) }, { $pull: { voucherIds: id } });
    }
    if (transactionId) {
        await db.collection('ledger_entries').updateOne({ _id: String(transactionId) }, { $addToSet: { voucherIds: id } });
    }
    if (doc.vendor_name) await touchVendor(db, apartmentId, doc.vendor_name);
    // Bill edit → update the expense plan's amount (plan never writes to ledger).
    const planRef = await findExpensePlanRef(db, apartmentId, doc);
    let config = null;
    if (planRef) {
        const res = await applyExpensePlanActual(db, apartmentId, planRef, { amount: doc.amount });
        config = res?.config || null;
    }
    return { ok: true, document: stripMongo(doc), config };
}

async function deleteFinanceDocument(db, apartmentId, body) {
    const id = body.document_id || body.id;
    const existing = await db.collection('vouchers').findOne({ _id: String(id), ...apt(apartmentId) });
    if (!existing) throw Object.assign(new Error('Voucher not found.'), { status: 404 });
    const txnId = existing.transaction_id || existing.ledgerEntryId;
    if (txnId) {
        await db.collection('ledger_entries').updateOne({ _id: String(txnId) }, { $pull: { voucherIds: id } });
    }
    // If this bill originated from a plan, clear the plan's doc ref (status untouched).
    const planRef = await findExpensePlanRef(db, apartmentId, existing);
    let config = null;
    if (planRef) {
        const cfg = await ensureConfig(db, apartmentId);
        if (planRef.kind === 'oneoff') {
            const list = [...(cfg.expensePlanItems || [])];
            const idx = list.findIndex((x) => String(x.id) === String(planRef.item_id)
                && String(x.finance_document_id || '') === String(id));
            if (idx >= 0) {
                const next = { ...list[idx] };
                delete next.finance_document_id;
                list[idx] = next;
                config = await saveConfig(db, apartmentId, { expensePlanItems: list });
            }
        } else if (planRef.kind === 'recurring') {
            const list = [...(cfg.expensePlanRecurring || [])];
            const idx = list.findIndex((x) => String(x.id) === String(planRef.item_id));
            if (idx >= 0) {
                const prev = list[idx];
                const financeDocLinks = { ...(prev.occurrence_finance_docs || {}) };
                if (String(financeDocLinks[planRef.plan_date] || '') === String(id)) {
                    delete financeDocLinks[planRef.plan_date];
                    list[idx] = { ...prev, occurrence_finance_docs: financeDocLinks };
                    config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
                }
            }
        }
    }
    await db.collection('vouchers').deleteOne({ _id: String(id) });
    return { ok: true, config };
}

/**
 * Merge duplicate bill/receipt rows into one survivor. Attachments coalesce
 * (files are never deleted — they move to the survivor), text fields come from
 * the survivor plus caller overrides, and a single ledger link (if any row is
 * linked) transfers to the survivor. Merged rows are deleted.
 */
async function mergeFinanceDocuments(db, apartmentId, userId, body) {
    const survivorId = String(body.survivor_id || '');
    const mergeIds = (body.merge_ids || []).map(String).filter((x) => x && x !== survivorId);
    if (!survivorId || !mergeIds.length) {
        throw Object.assign(new Error('survivor_id and merge_ids required.'), { status: 400 });
    }
    const allIds = [survivorId, ...mergeIds];
    const docs = await db.collection('vouchers')
        .find({ _id: { $in: allIds }, ...apt(apartmentId) })
        .toArray();
    if (docs.length !== allIds.length) {
        throw Object.assign(new Error('One or more documents were not found.'), { status: 404 });
    }
    const survivor = docs.find((d) => String(d._id) === survivorId);
    const merged = docs.filter((d) => String(d._id) !== survivorId);

    if (merged.some((d) => (d.kind === 'IN' ? 'IN' : 'OUT') !== (survivor.kind === 'IN' ? 'IN' : 'OUT'))) {
        throw Object.assign(new Error('Bills and receipts cannot be merged together.'), { status: 400 });
    }

    const links = [...new Set(docs.map((d) => d.transaction_id || d.ledgerEntryId).filter(Boolean).map(String))];
    if (links.length > 1) {
        throw Object.assign(
            new Error('These rows are linked to different ledger entries — unlink them first, then merge.'),
            { status: 400 },
        );
    }
    const txnId = links[0] || null;

    // Coalesce attachments — dedupe by object key / url, survivor's first.
    const seen = new Set();
    const attachments = [];
    for (const d of [survivor, ...merged]) {
        for (const a of d.attachment_urls || []) {
            const key = (a && typeof a === 'object' ? a.key : null) || (typeof a === 'string' ? a : null) || JSON.stringify(a);
            if (seen.has(key)) continue;
            seen.add(key);
            attachments.push(a);
        }
    }

    const ov = body.overrides || {};
    const allowed = ['doc_date', 'amount', 'vendor_name', 'cat', 'sub_category', 'description', 'notes'];
    const next = { ...survivor, updated_at: nowIso() };
    for (const k of allowed) {
        if (ov[k] !== undefined) next[k] = ov[k];
    }
    if (ov.amount !== undefined) {
        const amt = roundMoney(ov.amount);
        if (!(amt > 0)) throw Object.assign(new Error('Enter a valid amount.'), { status: 400 });
        next.amount = amt;
    }
    if (ov.vendor_name) next.vendor_name = titleCaseVendorName(ov.vendor_name);
    next.attachment_urls = attachments;
    next.transaction_id = txnId;
    next.ledgerEntryId = txnId;
    next.status = resolveVoucherStatus(next, txnId);
    next.merged_document_ids = [...new Set([...(survivor.merged_document_ids || []), ...mergeIds])];

    // Retarget plan refs from merged rows onto the survivor when it has none of
    // its own; otherwise clear them (same cleanup as deleteFinanceDocument).
    let config = null;
    const survivorPlan = await findExpensePlanRef(db, apartmentId, survivor);
    for (const d of merged) {
        const planRef = await findExpensePlanRef(db, apartmentId, d);
        if (!planRef) continue;
        // eslint-disable-next-line no-await-in-loop
        const cfg = config || await ensureConfig(db, apartmentId);
        if (planRef.kind === 'oneoff') {
            const list = [...(cfg.expensePlanItems || [])];
            const idx = list.findIndex((x) => String(x.id) === String(planRef.item_id)
                && String(x.finance_document_id || '') === String(d._id));
            if (idx >= 0) {
                const item = { ...list[idx] };
                if (!survivorPlan) {
                    item.finance_document_id = survivorId;
                    next.expense_plan_item_id = planRef.item_id;
                    next.expense_plan_date = planRef.plan_date || null;
                } else {
                    delete item.finance_document_id;
                }
                list[idx] = item;
                config = { ...cfg, expensePlanItems: list };
            }
        } else if (planRef.kind === 'recurring') {
            const list = [...(cfg.expensePlanRecurring || [])];
            const idx = list.findIndex((x) => String(x.id) === String(planRef.item_id));
            if (idx >= 0) {
                const prev = list[idx];
                const links2 = { ...(prev.occurrence_finance_docs || {}) };
                if (String(links2[planRef.plan_date] || '') === String(d._id)) {
                    if (!survivorPlan) {
                        links2[planRef.plan_date] = survivorId;
                        next.expense_plan_recurring_id = planRef.item_id;
                        next.expense_plan_date = planRef.plan_date || null;
                    } else {
                        delete links2[planRef.plan_date];
                    }
                    list[idx] = { ...prev, occurrence_finance_docs: links2 };
                    config = { ...cfg, expensePlanRecurring: list };
                }
            }
        }
    }
    if (config) {
        await saveConfig(db, apartmentId, config);
    }

    // Ledger back-references: drop merged ids, ensure survivor is present.
    if (txnId) {
        await db.collection('ledger_entries').updateOne(
            { _id: String(txnId) },
            { $pull: { voucherIds: { $in: mergeIds } } },
        );
        await db.collection('ledger_entries').updateOne(
            { _id: String(txnId) },
            { $addToSet: { voucherIds: survivorId } },
        );
    }

    await db.collection('vouchers').replaceOne({ _id: survivorId }, next);
    await db.collection('vouchers').deleteMany({ _id: { $in: mergeIds }, ...apt(apartmentId) });
    return { ok: true, document: next, merged: mergeIds.length };
}

async function linkFinanceDocuments(db, apartmentId, body) {
    const txnId = body.transaction_id;
    const ids = body.document_ids || [];
    if (!txnId || !ids.length) throw Object.assign(new Error('transaction_id and document_ids required.'), { status: 400 });
    const txn = await db.collection('ledger_entries').findOne({ _id: String(txnId), ...apt(apartmentId) });
    if (!txn) throw Object.assign(new Error('Ledger row not found.'), { status: 404 });
    const inferredNotes = paymentNotesFromLedgerTxn(txn);
    const txnAmt = roundMoney(Math.abs(parseFloat(txn.amount) || 0));
    // Petty Cash funding buckets / bank deposits host many bills — each bill
    // keeps its own amount. Only a 1:1 payment (single bill ↔ single OUT
    // payment) mirrors the ledger amount onto the bill.
    const isFundingTxn = String(txn.type || '').toUpperCase() === 'OUT'
        && (txn.is_cash_float === true
            || String(txn.cat || '').trim().toLowerCase() === 'petty cash');
    // …and only a txn not already hosting other bills can be 1:1 at all — once
    // voucherIds is non-empty the row is a shared payment by definition, and
    // mirroring would overwrite each bill's true amount with the full payment.
    const mirrorTxnAmount = ids.length === 1
        && String(txn.type || '').toUpperCase() === 'OUT'
        && !isFundingTxn
        && !(Array.isArray(txn.voucherIds) && txn.voucherIds.length);
    const documents = [];
    let config = null;
    for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await db.collection('vouchers').findOne({ _id: String(id), ...apt(apartmentId) });
        if (!existing) continue;
        const next = {
            ...existing,
            transaction_id: txnId,
            ledgerEntryId: txnId,
            status: 'linked',
            updated_at: nowIso(),
        };
        // Ledger is the actuals source of truth — mirror its amount on the bill.
        if (mirrorTxnAmount && txnAmt > 0 && roundMoney(existing.amount) !== txnAmt) next.amount = txnAmt;
        if (inferredNotes && notesNeedPaymentMode(existing.notes)) {
            next.notes = inferredNotes;
        } else if (inferredNotes && existing.notes && !/Paid on:/i.test(String(existing.notes))) {
            const date = String(txn.date || '').slice(0, 10);
            if (date) next.notes = `${String(existing.notes).trim()}\nPaid on: ${date}`;
        }
        // eslint-disable-next-line no-await-in-loop
        await db.collection('vouchers').replaceOne({ _id: String(id) }, next);
        const docsRef = await findExpensePlanRef(db, apartmentId, next);
        if (docsRef) await copyPlanDocsToBill(db, apartmentId, id, docsRef);
        // Plan origin → mark plan done + propagate the actual amount.
        const planRef = await findExpensePlanRef(db, apartmentId, next);
        if (planRef) {
            // eslint-disable-next-line no-await-in-loop
            const res = await applyExpensePlanActual(db, apartmentId, planRef, {
                transactionId: txnId,
                amount: next.amount,
            });
            if (res?.config) config = res.config;
        }
        documents.push(stripMongo(next));
    }
    await db.collection('ledger_entries').updateOne(
        { _id: String(txnId) },
        { $addToSet: { voucherIds: { $each: ids.map(String) } } },
    );
    if (body.cash_desk_deposit != null) {
        await db.collection('ledger_entries').updateOne(
            { _id: String(txnId) },
            { $set: { cash_desk_deposit: body.cash_desk_deposit === true } },
        );
    }
    const transaction = await db.collection('ledger_entries').findOne({ _id: String(txnId) });
    return {
        ok: true, documents, count: documents.length, transaction: stripMongo(transaction), cash_desk_deposit: body.cash_desk_deposit, config,
    };
}

async function unlinkFinanceDocuments(db, apartmentId, body) {
    const ids = body.document_ids || [];
    const documents = [];
    let config = null;
    for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await db.collection('vouchers').findOne({ _id: String(id), ...apt(apartmentId) });
        if (!existing) continue;
        const txnId = existing.transaction_id || existing.ledgerEntryId;
        existing.transaction_id = null;
        existing.ledgerEntryId = null;
        existing.status = 'paid';
        // eslint-disable-next-line no-await-in-loop
        await db.collection('vouchers').replaceOne({ _id: String(id) }, existing);
        if (txnId) {
            // eslint-disable-next-line no-await-in-loop
            await db.collection('ledger_entries').updateOne({ _id: String(txnId) }, { $pull: { voucherIds: id } });
            // Bill detached from ledger → reopen the plan if it was completed via this txn.
            const planRef = await findExpensePlanRef(db, apartmentId, existing);
            if (planRef) {
                // eslint-disable-next-line no-await-in-loop
                const res = await reopenExpensePlanActual(db, apartmentId, planRef, txnId);
                if (res?.config) config = res.config;
            }
        }
        documents.push(stripMongo(existing));
    }
    return { ok: true, documents, count: documents.length, config };
}

async function importFinanceDocuments(db, apartmentId, userId, body) {
    const rows = body.rows || [];
    const documents = [];
    for (const row of rows) {
        const notes = String(row.notes || '');
        const reviewedStatus = row.status === 'paid' || row.status === 'unpaid' ? row.status : null;
        // eslint-disable-next-line no-await-in-loop
        const res = await saveFinanceDocument(db, apartmentId, userId, {
            document: {
                ...row,
                doc_date: row.doc_date || row.date,
                source: 'excel',
                source_file: body.source_file || null,
                status: reviewedStatus || (/Payment:\s*Unpaid/i.test(notes) ? 'unpaid' : 'paid'),
            },
        });
        documents.push(res.document);
    }
    return { ok: true, count: documents.length, documents };
}

async function syncFinanceDocumentCategories(db, apartmentId, body) {
    const ids = body.document_ids || [];
    const documents = [];
    const transactions = [];
    for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        const doc = await db.collection('vouchers').findOne({ _id: String(id), ...apt(apartmentId) });
        if (!doc?.transaction_id) continue;
        // eslint-disable-next-line no-await-in-loop
        const txn = await db.collection('ledger_entries').findOne({ _id: String(doc.transaction_id) });
        if (!txn) continue;
        const patch = { cat: doc.cat || txn.cat, sub_category: doc.sub_category || txn.sub_category };
        // eslint-disable-next-line no-await-in-loop
        await db.collection('ledger_entries').updateOne({ _id: txn._id }, { $set: patch });
        documents.push(stripMongo(doc));
        transactions.push(stripMongo({ ...txn, ...patch }));
    }
    return {
        ok: true, documents, transactions, count: documents.length, ledger_updated: transactions.length,
    };
}

async function setCashFloatFlag(db, apartmentId, body) {
    const id = body.transaction_id;
    const isCashFloat = body.is_cash_float === true;
    const patch = { is_cash_float: isCashFloat };
    if (isCashFloat && body.set_petty_cash_cat !== false) patch.cat = 'Petty Cash';
    if (Object.prototype.hasOwnProperty.call(body, 'exclude_from_cash_float')) {
        patch.exclude_from_cash_float = body.exclude_from_cash_float === true;
    } else {
        patch.exclude_from_cash_float = !isCashFloat;
    }
    await db.collection('ledger_entries').updateOne({ _id: String(id), ...apt(apartmentId) }, { $set: patch });
    const transaction = await db.collection('ledger_entries').findOne({ _id: String(id) });
    return { ok: true, transaction: stripMongo(transaction) };
}

async function saveCashFloatOpening(db, apartmentId, body) {
    const cfg = await ensureConfig(db, apartmentId);
    const bank = { ...(cfg.bankAccount || {}), ...(body.bank || {}) };
    bank.apartment_id = apartmentId;
    bank.id = bank.id || uid();
    bank.cash_float_opening_balance = body.amount == null ? null : parseFloat(body.amount);
    bank.cash_float_opening_date = body.amount == null ? null : body.date;
    bank.updated_at = nowIso();
    const config = await saveConfig(db, apartmentId, { bankAccount: bank });
    return {
        ok: true,
        bankAccount: bank,
        amount: bank.cash_float_opening_balance,
        date: bank.cash_float_opening_date,
        config,
    };
}

async function saveBankOpeningBalance(db, apartmentId, body) {
    if (!body.date) throw Object.assign(new Error('Enter the opening balance date.'), { status: 400 });
    if (body.amount == null || Number.isNaN(parseFloat(body.amount))) {
        throw Object.assign(new Error('Enter the opening balance amount.'), { status: 400 });
    }
    const cfg = await ensureConfig(db, apartmentId);
    const bank = { ...(cfg.bankAccount || {}), ...(body.bank || {}) };
    bank.apartment_id = apartmentId;
    bank.id = bank.id || uid();
    bank.bank_name = bank.bank_name || 'Bank account';
    bank.opening_balance = parseFloat(body.amount);
    bank.opening_balance_date = body.date;
    bank.updated_at = nowIso();
    await saveConfig(db, apartmentId, { bankAccount: bank });
    await markLedgerBalanceDirty(db, apartmentId, body.date, { recalc: false });
    const ledgerResult = await recalculateLedgerBalances(db, apartmentId, { full: true });
    await recalculateBankStatementBalances(db, apartmentId);
    return { ok: true, ledgerBalance: ledgerResult.ledgerBalance, config: ledgerResult.config };
}

async function recalculateBankStatementBalances(db, apartmentId) {
    const cfg = await ensureConfig(db, apartmentId);
    const openingAmount = cfg.bankAccount?.opening_balance;
    const openingDate = cfg.bankAccount?.opening_balance_date
        ? String(cfg.bankAccount.opening_balance_date).slice(0, 10)
        : null;
    const hasOpening = openingAmount != null && openingAmount !== '' && !Number.isNaN(parseFloat(openingAmount));
    let running = hasOpening ? parseFloat(openingAmount) : 0;

    const imports = await db.collection('bank_imports').find(apt(apartmentId)).sort({ created_at: 1 }).toArray();
    const importMeta = new Map(imports.map((imp) => [String(imp._id), imp]));

    // Flatten all lines; sort like client compareLineOrder (manual line_order wins same-day).
    const all = [];
    for (const imp of imports) {
        for (const line of imp.lines || []) {
            all.push({ impId: imp._id, line });
        }
    }
    const importKey = (impId) => {
        const imp = importMeta.get(String(impId));
        if (!imp) return '';
        if (imp.created_at) return String(imp.created_at);
        if (imp.file_name) return String(imp.file_name);
        return String(impId);
    };
    all.sort((a, b) => {
        const d = String(a.line.line_date || '').localeCompare(String(b.line.line_date || ''));
        if (d) return d;
        const aManual = String(a.line.order_source || '').toLowerCase() === 'manual';
        const bManual = String(b.line.order_source || '').toLowerCase() === 'manual';
        if (aManual || bManual) {
            const byOrder = (a.line.line_order ?? 0) - (b.line.line_order ?? 0);
            if (byOrder) return byOrder;
            return String(a.line.id || a.line._id || '').localeCompare(String(b.line.id || b.line._id || ''));
        }
        if (String(a.impId) === String(b.impId)) {
            const byOrder = (a.line.line_order ?? 0) - (b.line.line_order ?? 0);
            if (byOrder) return byOrder;
            const byOcr = (a.line.source_row_index ?? 0) - (b.line.source_row_index ?? 0);
            if (byOcr) return byOcr;
            return String(a.line.id || '').localeCompare(String(b.line.id || ''));
        }
        const byImport = importKey(a.impId).localeCompare(importKey(b.impId));
        if (byImport) return byImport;
        const byOcr = (a.line.source_row_index ?? 0) - (b.line.source_row_index ?? 0);
        if (byOcr) return byOcr;
        const byOrder = (a.line.line_order ?? 0) - (b.line.line_order ?? 0);
        if (byOrder) return byOrder;
        return String(a.line.id || '').localeCompare(String(b.line.id || ''));
    });

    const byImp = new Map();
    for (const { impId, line } of all) {
        const onOrAfterOpening = !openingDate || String(line.line_date || '') >= openingDate;
        let computed = null;
        if (hasOpening && onOrAfterOpening) {
            running += (parseFloat(line.credit) || 0) - (parseFloat(line.debit) || 0);
            computed = running;
        }
        const next = { ...line, computed_balance: computed };
        if (!byImp.has(String(impId))) byImp.set(String(impId), []);
        byImp.get(String(impId)).push(next);
    }
    for (const imp of imports) {
        const updatedIds = new Map((byImp.get(String(imp._id)) || []).map((l) => [String(l.id || l._id), l]));
        const lines = (imp.lines || []).map((l) => updatedIds.get(String(l.id || l._id)) || l);
        // eslint-disable-next-line no-await-in-loop
        await db.collection('bank_imports').updateOne({ _id: imp._id }, { $set: { lines } });
    }
    return { ok: true };
}

async function importBankStatement(db, apartmentId, userId, body) {
    const linesIn = body.lines || [];
    if (!linesIn.length) return { importId: null, count: 0 };
    const importId = uid();
    const dates = linesIn.map((l) => l.line_date).filter(Boolean).sort();
    const existing = await db.collection('bank_imports').find(apt(apartmentId)).toArray();
    const maxOrderByDate = new Map();
    for (const imp of existing) {
        for (const row of imp.lines || []) {
            const key = row.line_date;
            maxOrderByDate.set(key, Math.max(maxOrderByDate.get(key) ?? -1, row.line_order ?? 0));
        }
    }
    const lines = linesIn.map((line) => {
        const date = line.line_date || '';
        const localOrder = line.line_order ?? 0;
        const offset = date && maxOrderByDate.has(date) ? maxOrderByDate.get(date) + 1 : 0;
        return {
            id: uid(),
            line_date: line.line_date,
            description: line.description || null,
            debit: line.debit || 0,
            credit: line.credit || 0,
            balance: line.balance ?? null,
            line_order: offset + localOrder,
            source_row_index: line.source_row_index ?? null,
            order_source: line.order_source || 'auto',
            match_status: 'UNMATCHED',
            transaction_id: null,
        };
    });
    await db.collection('bank_imports').insertOne({
        _id: importId,
        id: importId,
        apartment_id: apartmentId,
        bank_account_id: body.bank_account_id || null,
        file_name: body.file_name || 'import.xlsx',
        period_start: dates[0] || null,
        period_end: dates[dates.length - 1] || null,
        imported_by: userId || null,
        created_at: nowIso(),
        lines,
        lineCount: lines.length,
        _schema: 'v2',
        _remodeledAt: new Date(),
    });
    await recalculateBankStatementBalances(db, apartmentId);
    return { importId, count: lines.length };
}

async function matchBankLine(db, apartmentId, userId, body) {
    await updateLine(db, apartmentId, body.line_id, {
        match_status: 'MATCHED',
        transaction_id: body.transaction_id,
        matched_at: nowIso(),
        matched_by: userId || null,
    }, { hit: body._lineHit || null });
    await db.collection('ledger_entries').updateOne(
        { _id: String(body.transaction_id) },
        { $addToSet: { bankLineRefs: { importId: null, lineId: body.line_id } } },
    );
    return { ok: true };
}

async function unmatchBankLine(db, apartmentId, body) {
    const hit = await findLine(db, apartmentId, body.line_id);
    const txnId = hit?.line?.transaction_id;
    await updateLine(db, apartmentId, body.line_id, {
        match_status: 'UNMATCHED', transaction_id: null, matched_at: null, matched_by: null,
    });
    if (txnId) {
        await db.collection('ledger_entries').updateOne(
            { _id: String(txnId) },
            { $pull: { bankLineRefs: { lineId: body.line_id } } },
        );
    }
    return { ok: true };
}

async function unmatchBankLines(db, apartmentId, body) {
    const ids = body.line_ids || [];
    for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        await unmatchBankLine(db, apartmentId, { line_id: id });
    }
    return { ok: true, updated: ids.length };
}

async function ignoreBankLine(db, apartmentId, body) {
    await updateLine(db, apartmentId, body.line_id, {
        match_status: 'IGNORED', transaction_id: null, matched_at: null, matched_by: null,
    });
    return { ok: true };
}

async function updateBankStatementLine(db, apartmentId, body) {
    const allowed = ['line_date', 'description', 'debit', 'credit', 'balance'];
    const patch = {};
    for (const k of allowed) {
        if (body.patch && Object.prototype.hasOwnProperty.call(body.patch, k)) patch[k] = body.patch[k];
    }
    await updateLine(db, apartmentId, body.line_id, patch);
    if (patch.line_date != null || patch.debit != null || patch.credit != null) {
        await recalculateBankStatementBalances(db, apartmentId);
    }
    return { ok: true };
}

async function deleteBankStatementLines(db, apartmentId, body) {
    const ids = new Set((body.line_ids || []).map(String));
    const imports = await db.collection('bank_imports').find(apt(apartmentId)).toArray();
    let deleted = 0;
    for (const imp of imports) {
        const before = imp.lines?.length || 0;
        const lines = (imp.lines || []).filter((l) => !ids.has(String(l.id || l._id)));
        deleted += before - lines.length;
        if (lines.length !== before) {
            // eslint-disable-next-line no-await-in-loop
            await db.collection('bank_imports').updateOne(
                { _id: imp._id },
                { $set: { lines, lineCount: lines.length } },
            );
        }
    }
    await recalculateBankStatementBalances(db, apartmentId);
    return { ok: true, deleted };
}

async function clearBankStatementData(db, apartmentId) {
    await db.collection('bank_imports').deleteMany(apt(apartmentId));
    return { ok: true };
}

async function reorderBankStatementLines(db, apartmentId, body) {
    const updates = body.updates || [];
    const map = new Map(updates.map((u) => [String(u.id), u]));
    const imports = await db.collection('bank_imports').find(apt(apartmentId)).toArray();
    for (const imp of imports) {
        let changed = false;
        const lines = (imp.lines || []).map((l) => {
            const u = map.get(String(l.id || l._id));
            if (!u) return l;
            changed = true;
            return {
                ...l,
                line_order: u.line_order ?? l.line_order,
                order_source: u.order_source || l.order_source,
            };
        });
        if (changed) {
            // eslint-disable-next-line no-await-in-loop
            await db.collection('bank_imports').updateOne({ _id: imp._id }, { $set: { lines } });
        }
    }
    if (body.recalculate_balances) {
        await recalculateBankStatementBalances(db, apartmentId);
        const dates = (body.updates || []).map((u) => u.line_date || u.date).filter(Boolean);
        const fromDate = dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : null;
        await markLedgerBalanceDirty(db, apartmentId, fromDate);
    }
    return { ok: true };
}

const bankLineTransactionId = (lineId) => `bankline_${String(lineId || '').trim()}`;

async function createTxnFromBankLine(db, apartmentId, userId, body) {
    const hit = await findLine(db, apartmentId, body.line_id);
    if (!hit) throw Object.assign(new Error('Bank line not found.'), { status: 404 });
    const line = hit.line;
    if (line.match_status !== 'UNMATCHED') {
        if (line.match_status === 'MATCHED' && line.transaction_id) {
            return { ok: true, txnId: line.transaction_id, alreadyPosted: true };
        }
        throw Object.assign(new Error('Bank line is not available for posting.'), { status: 409 });
    }
    const credit = parseFloat(line.credit) || 0;
    const debit = parseFloat(line.debit) || 0;
    const isIncome = credit > 0;
    const amount = isIncome ? credit : debit;
    const res = await saveTransaction(db, apartmentId, {
        transaction: {
            id: bankLineTransactionId(body.line_id),
            type: isIncome ? 'IN' : 'OUT',
            wallet: 'BANK',
            date: line.line_date,
            amount,
            description: line.description,
            cat: body.cat || (isIncome ? 'Other Income' : 'Other'),
            sub_category: body.sub_category || null,
            vendor_name: body.vendor_name || null,
            exclude_from_reports: body.exclude_from_reports === true,
        },
        _deferRecalc: body._deferRecalc === true,
    });
    await matchBankLine(db, apartmentId, userId, {
        line_id: body.line_id,
        transaction_id: res.transaction.id,
        _lineHit: hit,
    });
    return { ok: true, txnId: res.transaction.id, ledgerBalance: res.ledgerBalance || null };
}

async function createTxnsFromBankLines(db, apartmentId, userId, body) {
    const rows = body.rows || [];
    const results = [];
    let posted = 0;
    let failed = 0;
    let dirtyFrom = null;
    for (const row of rows) {
        try {
            const hit = await findLine(db, apartmentId, row.line_id);
            if (!hit || hit.line.match_status !== 'UNMATCHED') {
                failed += 1;
                results.push({ line_id: row.line_id, ok: false, error: 'not unmatched' });
                continue;
            }
            // eslint-disable-next-line no-await-in-loop
            const r = await createTxnFromBankLine(db, apartmentId, userId, { ...row, _deferRecalc: true });
            posted += 1;
            dirtyFrom = minDay(dirtyFrom, hit.line.line_date);
            results.push({ line_id: row.line_id, ok: true, txnId: r.txnId });
        } catch (err) {
            failed += 1;
            results.push({ line_id: row.line_id, ok: false, error: err.message });
        }
    }
    // One incremental recalc for the whole batch instead of one per posted line.
    if (dirtyFrom) await markLedgerBalanceDirty(db, apartmentId, dirtyFrom);
    return { ok: true, posted, failed, results };
}

async function createLedgerFromBankLineAuto(db, apartmentId, userId, body) {
    const hit = await findLine(db, apartmentId, body.line_id);
    if (!hit) throw Object.assign(new Error('Bank line not found.'), { status: 404 });
    const line = hit.line;
    if (line.match_status !== 'UNMATCHED') {
        if (line.match_status === 'MATCHED' && line.transaction_id) {
            return { ok: true, txnId: line.transaction_id, alreadyPosted: true };
        }
        throw Object.assign(new Error('Bank line is not available for posting.'), { status: 409 });
    }
    const credit = parseFloat(line.credit) || 0;
    const debit = parseFloat(line.debit) || 0;
    const isIncome = credit > 0;
    const amount = isIncome ? credit : debit;
    let cat = isIncome ? 'Other Income' : 'Other';
    const desc = `${line.description || ''} ${body.nobroker_row?.description || ''}`.toLowerCase();
    if (isIncome && /nobroker|maintenance|maint/.test(desc)) cat = 'Maintenance Collection';
    const res = await saveTransaction(db, apartmentId, {
        transaction: {
            id: bankLineTransactionId(body.line_id),
            type: isIncome ? 'IN' : 'OUT',
            wallet: 'BANK',
            date: line.line_date,
            amount,
            description: line.description,
            cat,
            bank_reference: body.nobroker_row?.reference || null,
        },
    });
    await matchBankLine(db, apartmentId, userId, {
        line_id: body.line_id,
        transaction_id: res.transaction.id,
        _lineHit: hit,
    });
    return { ok: true, txnId: res.transaction.id, ledgerBalance: res.ledgerBalance || null };
}

async function saveBankClassificationRule(db, apartmentId, body) {
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.classificationRules || [])];
    const id = body.id || uid();
    const rule = {
        id,
        apartment_id: apartmentId,
        description_match: body.description_match || '',
        category: body.category || null,
        line_type: body.line_type || null,
        sub_category: body.sub_category || null,
        vendor_name: body.vendor_name || null,
        priority: body.priority ?? 0,
        enabled: body.enabled !== false,
        exclude_from_reports: body.exclude_from_reports === true,
        created_at: nowIso(),
    };
    const idx = list.findIndex((r) => String(r.id) === String(id));
    if (idx >= 0) list[idx] = { ...list[idx], ...rule };
    else list.push(rule);
    const config = await saveConfig(db, apartmentId, { classificationRules: list });
    return { ok: true, rule, config };
}

async function deleteBankClassificationRule(db, apartmentId, body) {
    const id = body.id || body.rule_id;
    const cfg = await ensureConfig(db, apartmentId);
    const list = (cfg.classificationRules || []).filter((r) => String(r.id) !== String(id));
    const config = await saveConfig(db, apartmentId, { classificationRules: list });
    return { ok: true, config };
}

async function listBankClassificationRules(db, apartmentId) {
    const cfg = await ensureConfig(db, apartmentId);
    const rules = [...(cfg.classificationRules || [])].sort((a, b) => (b.priority || 0) - (a.priority || 0));
    return { rules };
}

async function previewBankClassificationRules(db, apartmentId) {
    const { rules } = await listBankClassificationRules(db, apartmentId);
    const enabled = rules.filter((r) => r.enabled !== false);
    const imports = await db.collection('bank_imports').find(apt(apartmentId)).toArray();
    const matches = [];
    let examined = 0;
    let noRule = 0;
    for (const imp of imports) {
        for (const line of imp.lines || []) {
            if (line.match_status !== 'UNMATCHED') continue;
            examined += 1;
            const desc = String(line.description || '').toLowerCase();
            const rule = enabled.find((r) => desc.includes(String(r.description_match || '').toLowerCase()));
            if (!rule) {
                noRule += 1;
                continue;
            }
            matches.push({
                line_id: line.id,
                rule_id: rule.id,
                category: rule.category,
                sub_category: rule.sub_category,
                vendor_name: rule.vendor_name,
                exclude_from_reports: rule.exclude_from_reports,
            });
        }
    }
    return {
        matches,
        ruleCount: enabled.length,
        examined,
        noRule,
        sampleLineDescription: null,
        sampleRuleMatch: null,
    };
}

async function bulkUpdateTransactions(db, apartmentId, body) {
    const updates = body.updates || [];
    const allowed = ['cat', 'sub_category', 'description', 'exclude_from_reports', 'vendor_name', 'excluded_from_ledger',
        'amount', 'type', 'wallet', 'date'];
    let updated = 0;
    let dirtyFrom = null;
    for (const u of updates) {
        const patch = {};
        for (const k of allowed) {
            if (u.fields && Object.prototype.hasOwnProperty.call(u.fields, k)) patch[k] = u.fields[k];
            else if (Object.prototype.hasOwnProperty.call(u, k) && k !== 'id') patch[k] = u[k];
        }
        if (!u.id || !Object.keys(patch).length) continue;
        const existing = await db.collection('ledger_entries').findOne({ _id: String(u.id), ...apt(apartmentId) });
        // eslint-disable-next-line no-await-in-loop
        const res = await db.collection('ledger_entries').updateOne(
            { _id: String(u.id), ...apt(apartmentId) },
            { $set: patch },
        );
        updated += res.modifiedCount || 0;
        const balanceTouched = ['amount', 'type', 'wallet', 'date', 'excluded_from_ledger']
            .some((k) => Object.prototype.hasOwnProperty.call(patch, k));
        if (balanceTouched) {
            dirtyFrom = minDay(dirtyFrom, minDay(existing?.date, patch.date || existing?.date));
        }
    }
    let ledgerBalance = null;
    if (dirtyFrom || updated) {
        // Only mark dirty when a balance-affecting field was touched
        const anyBalance = updates.some((u) => {
            const fields = u.fields || u;
            return ['amount', 'type', 'wallet', 'date', 'excluded_from_ledger']
                .some((k) => Object.prototype.hasOwnProperty.call(fields, k));
        });
        if (anyBalance) {
            ledgerBalance = await markLedgerBalanceDirty(db, apartmentId, dirtyFrom);
        }
    }
    return { ok: true, updated, ledgerBalance };
}

async function setLedgerExclusion(db, apartmentId, body) {
    const excluded = body.excluded_from_ledger !== false;
    const existing = await db.collection('ledger_entries').findOne({
        _id: String(body.transaction_id), ...apt(apartmentId),
    });
    await db.collection('ledger_entries').updateOne(
        { _id: String(body.transaction_id), ...apt(apartmentId) },
        { $set: { excluded_from_ledger: excluded } },
    );
    let ledgerBalance = null;
    if (existing && isBankTxn(existing)) {
        ledgerBalance = await markLedgerBalanceDirty(db, apartmentId, existing.date);
    }
    return { ok: true, excluded, ledgerBalance };
}

async function returnLedgerTxnToStatement(db, apartmentId, userId, body) {
    const txn = await db.collection('ledger_entries').findOne({
        _id: String(body.transaction_id), ...apt(apartmentId),
    });
    if (!txn) throw Object.assign(new Error('Transaction not found.'), { status: 404 });
    if ((txn.wallet || '').toUpperCase() !== 'BANK') {
        throw Object.assign(new Error('Only bank ledger lines can return to statement.'), { status: 400 });
    }
    const importId = uid();
    const lineId = uid();
    const isIncome = txn.type === 'IN';
    const line = {
        id: lineId,
        line_date: txn.date,
        description: txn.description,
        debit: isIncome ? 0 : txn.amount,
        credit: isIncome ? txn.amount : 0,
        balance: null,
        line_order: 0,
        match_status: 'UNMATCHED',
        transaction_id: null,
    };
    await db.collection('bank_imports').insertOne({
        _id: importId,
        id: importId,
        apartment_id: apartmentId,
        file_name: 'returned-from-ledger',
        created_at: nowIso(),
        imported_by: userId || null,
        lines: [line],
        lineCount: 1,
        _schema: 'v2',
        _remodeledAt: new Date(),
    });
    await deleteTransaction(db, apartmentId, { transaction_id: txn.id });
    return { ok: true, line_id: lineId, import_id: importId };
}

async function saveExpensePlanItem(db, apartmentId, body) {
    const item = body.item || body;
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanItems || [])];
    const id = item.id || uid();
    const existing = list.find((x) => String(x.id) === String(id));
    const attachment_urls = await mergeExpensePlanAttachments(
        db,
        apartmentId,
        id,
        existing?.attachment_urls,
        body,
    );
    const row = {
        ...existing,
        ...item,
        id,
        apartment_id: apartmentId,
        amount: roundMoney(item.amount),
        plan_date: item.plan_date ? String(item.plan_date).slice(0, 10) : null,
        due_date: item.due_date
            ? String(item.due_date).slice(0, 10)
            : (item.plan_date ? String(item.plan_date).slice(0, 10) : null),
        status: item.status || existing?.status || 'planned',
        attachment_urls,
        finance_document_id: item.finance_document_id || existing?.finance_document_id || null,
    };
    delete row.keepAttachments;
    delete row.keepAttachmentPaths;
    delete row.newAttachmentFiles;
    delete row.removeAttachments;
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx >= 0) list[idx] = { ...list[idx], ...row };
    else list.push(row);
    const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
    return { ok: true, item: row, config };
}

async function deleteExpensePlanItem(db, apartmentId, body) {
    const id = body.item_id || body.id;
    const cfg = await ensureConfig(db, apartmentId);
    const existing = (cfg.expensePlanItems || []).find((x) => String(x.id) === String(id));
    if (existing) {
        if (!body.preserveAttachments) await deleteExpensePlanAttachmentKeys(db, apartmentId, existing.attachment_urls, id);
    }
    const list = (cfg.expensePlanItems || []).filter((x) => String(x.id) !== String(id));
    const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
    return { ok: true, id, config };
}

function addMonthsToIsoServer(iso, months = 1) {
    const s = String(iso || '').slice(0, 10);
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return s;
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const day = Number(m[3]);
    const last = new Date(Date.UTC(y, mo + months + 1, 0)).getUTCDate();
    const d = new Date(Date.UTC(y, mo + months, Math.min(day, last)));
    return d.toISOString().slice(0, 10);
}

/** Soft reverse-link on a ledger row ↔ expense plan. */
async function setLedgerExpensePlanRef(db, apartmentId, transactionId, ref) {
    if (!transactionId) return null;
    const q = { _id: String(transactionId), ...apt(apartmentId) };
    const existing = await db.collection('ledger_entries').findOne(q);
    if (!existing) return null;
    if (!ref) {
        await db.collection('ledger_entries').updateOne(q, {
            $unset: {
                expense_plan_ref: '',
                expense_plan_item_id: '',
                expense_plan_kind: '',
                expense_plan_date: '',
            },
            $set: { updated_at: nowIso() },
        });
        return stripMongo({ ...existing, expense_plan_ref: undefined });
    }
    const patch = {
        expense_plan_ref: ref,
        expense_plan_item_id: ref.item_id,
        expense_plan_kind: ref.kind,
        expense_plan_date: ref.plan_date || null,
        updated_at: nowIso(),
    };
    await db.collection('ledger_entries').updateOne(q, { $set: patch });
    return stripMongo({ ...existing, ...patch });
}

/**
 * Derive an expense-plan ref from a finance document's origin fields.
 * Returns { kind:'oneoff', item_id } | { kind:'recurring', item_id, plan_date } | null.
 */
function expensePlanRefFromDoc(doc) {
    if (!doc) return null;
    if (doc.expense_plan_item_id) {
        return { kind: 'oneoff', item_id: String(doc.expense_plan_item_id) };
    }
    if (doc.expense_plan_recurring_id && doc.expense_plan_date) {
        return {
            kind: 'recurring',
            item_id: String(doc.expense_plan_recurring_id),
            plan_date: String(doc.expense_plan_date).slice(0, 10),
        };
    }
    return null;
}

/**
 * Resolve a doc's plan ref — doc fields first, then fall back to scanning the
 * finance config for a plan→doc link (covers docs linked on the plan side only,
 * e.g. bills attached to an occurrence after creation).
 */
async function findExpensePlanRef(db, apartmentId, doc) {
    const direct = expensePlanRefFromDoc(doc);
    if (direct || !doc?.id) return direct;
    const cfg = await ensureConfig(db, apartmentId);
    const docId = String(doc.id);
    const oneoff = (cfg.expensePlanItems || []).find(
        (x) => String(x.finance_document_id || '') === docId,
    );
    if (oneoff) return { kind: 'oneoff', item_id: String(oneoff.id) };
    for (const tmpl of (cfg.expensePlanRecurring || [])) {
        const links = tmpl.occurrence_finance_docs || {};
        for (const [date, fid] of Object.entries(links)) {
            if (String(fid) === docId) {
                return { kind: 'recurring', item_id: String(tmpl.id), plan_date: date };
            }
        }
    }
    return null;
}

/**
 * One-way back-propagation (ledger/bill → plan): apply actuals to the
 * expense-plan record referenced by a bill.
 *
 * opts.transactionId — mark the plan item/occurrence done with this ledger link.
 * opts.amount — sync the plan's amount (occurrence_amounts override for recurring;
 *               item.amount for one-off). Never writes to the ledger itself.
 */
async function applyExpensePlanActual(db, apartmentId, ref, { transactionId, amount } = {}) {
    if (!ref) return null;
    const cfg = await ensureConfig(db, apartmentId);
    const amt = Number.isFinite(Number(amount)) && Number(amount) > 0 ? roundMoney(amount) : null;

    if (ref.kind === 'oneoff') {
        const list = [...(cfg.expensePlanItems || [])];
        const idx = list.findIndex((x) => String(x.id) === String(ref.item_id));
        if (idx < 0) return null;
        const prev = list[idx];
        const next = { ...prev };
        let changed = false;
        if (transactionId) {
            const prevTxn = prev.transaction_id ? String(prev.transaction_id) : null;
            if (prevTxn && prevTxn !== transactionId) {
                await setLedgerExpensePlanRef(db, apartmentId, prevTxn, null);
            }
            next.status = 'done';
            next.completed_at = prev.completed_at || nowIso();
            next.transaction_id = transactionId;
            changed = true;
        }
        if (amt != null && roundMoney(prev.amount) !== amt) {
            next.amount = amt;
            changed = true;
        }
        if (!changed) return null;
        list[idx] = next;
        const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
        if (transactionId) {
            await setLedgerExpensePlanRef(db, apartmentId, transactionId, {
                kind: 'oneoff',
                item_id: String(ref.item_id),
            });
        }
        return { item: next, config };
    }

    if (ref.kind === 'recurring') {
        const planDate = String(ref.plan_date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(planDate)) return null;
        const list = [...(cfg.expensePlanRecurring || [])];
        const idx = list.findIndex((x) => String(x.id) === String(ref.item_id));
        if (idx < 0) return null;
        const prev = list[idx];
        const completed = new Set(
            (Array.isArray(prev.completed_dates) ? prev.completed_dates : [])
                .map((d) => String(d).slice(0, 10)),
        );
        const links = { ...(prev.occurrence_links || {}) };
        const amounts = { ...(prev.occurrence_amounts || {}) };
        if (transactionId) {
            completed.add(planDate);
            const prevTxn = links[planDate] ? String(links[planDate]) : null;
            if (prevTxn && prevTxn !== transactionId) {
                await setLedgerExpensePlanRef(db, apartmentId, prevTxn, null);
            }
            links[planDate] = transactionId;
        }
        if (amt != null && roundMoney(amounts[planDate] ?? prev.amount) !== amt) {
            amounts[planDate] = amt;
        }
        list[idx] = {
            ...prev,
            completed_dates: [...completed].sort(),
            occurrence_links: links,
            occurrence_amounts: amounts,
        };
        const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
        if (transactionId) {
            await setLedgerExpensePlanRef(db, apartmentId, transactionId, {
                kind: 'recurring',
                item_id: String(ref.item_id),
                plan_date: planDate,
            });
        }
        return { recurring: list[idx], config };
    }
    return null;
}

/**
 * Reopen a plan item/occurrence after its bill was unlinked from the ledger.
 * Only fires when the plan's stored txn link matches the unlinked txn.
 */
async function reopenExpensePlanActual(db, apartmentId, ref, transactionId) {
    if (!ref || !transactionId) return null;
    const cfg = await ensureConfig(db, apartmentId);

    if (ref.kind === 'oneoff') {
        const list = [...(cfg.expensePlanItems || [])];
        const idx = list.findIndex((x) => String(x.id) === String(ref.item_id));
        if (idx < 0) return null;
        const prev = list[idx];
        if (String(prev.transaction_id || '') !== String(transactionId)) return null;
        const next = { ...prev, status: 'planned' };
        delete next.completed_at;
        delete next.transaction_id;
        list[idx] = next;
        const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
        await setLedgerExpensePlanRef(db, apartmentId, transactionId, null);
        return { item: next, config };
    }

    if (ref.kind === 'recurring') {
        const planDate = String(ref.plan_date || '').slice(0, 10);
        const list = [...(cfg.expensePlanRecurring || [])];
        const idx = list.findIndex((x) => String(x.id) === String(ref.item_id));
        if (idx < 0) return null;
        const prev = list[idx];
        const links = { ...(prev.occurrence_links || {}) };
        if (String(links[planDate] || '') !== String(transactionId)) return null;
        delete links[planDate];
        const amounts = { ...(prev.occurrence_amounts || {}) };
        delete amounts[planDate];
        const completed = new Set(
            (Array.isArray(prev.completed_dates) ? prev.completed_dates : [])
                .map((d) => String(d).slice(0, 10)),
        );
        completed.delete(planDate);
        list[idx] = {
            ...prev,
            completed_dates: [...completed].sort(),
            occurrence_links: links,
            occurrence_amounts: amounts,
        };
        const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
        await setLedgerExpensePlanRef(db, apartmentId, transactionId, null);
        return { recurring: list[idx], config };
    }
    return null;
}

/**
 * Sync a voucher's amount + link fields when its ledger row's actuals change.
 * txn is the authoritative source — bill mirrors it.
 */
async function syncDocToLedgerActual(db, apartmentId, doc, txn) {
    if (!doc || !txn) return doc;
    const txnAmt = roundMoney(Math.abs(parseFloat(txn.amount) || 0));
    const next = { ...doc };
    let changed = false;
    if (String(next.transaction_id || '') !== String(txn.id)) {
        next.transaction_id = String(txn.id);
        next.ledgerEntryId = String(txn.id);
        changed = true;
    }
    if (next.status !== 'linked') {
        next.status = 'linked';
        changed = true;
    }
    if (txnAmt > 0 && roundMoney(next.amount) !== txnAmt) {
        next.amount = txnAmt;
        changed = true;
    }
    if (changed) {
        next.updated_at = nowIso();
        await db.collection('vouchers').replaceOne({ _id: String(next.id) }, next);
        await db.collection('ledger_entries').updateOne(
            { _id: String(txn.id) },
            { $addToSet: { voucherIds: String(next.id) } },
        );
    }
    return next;
}

/** Mark one-off plan item complete (keeps history; optional ledger link). */
async function completeExpensePlanItem(db, apartmentId, body) {
    const id = body.item_id || body.id;
    if (!id) throw Object.assign(new Error('id required.'), { status: 400 });
    const transactionId = body.transaction_id ? String(body.transaction_id) : null;
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanItems || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Plan item not found.'), { status: 404 });
    const prev = list[idx];
    const prevTxn = prev.transaction_id ? String(prev.transaction_id) : null;
    if (prevTxn && prevTxn !== transactionId) {
        await setLedgerExpensePlanRef(db, apartmentId, prevTxn, null);
    }
    list[idx] = {
        ...prev,
        status: 'done',
        completed_at: nowIso(),
        transaction_id: transactionId,
    };
    let transaction = null;
    if (transactionId) {
        transaction = await setLedgerExpensePlanRef(db, apartmentId, transactionId, {
            kind: 'oneoff',
            item_id: String(id),
        });
        if (!transaction) {
            throw Object.assign(new Error('Ledger row not found.'), { status: 404 });
        }
        const paidAmt = roundMoney(Math.abs(parseFloat(transaction.amount) || 0));
        if (paidAmt > 0) {
            list[idx] = { ...list[idx], planned_amount: prev.planned_amount ?? prev.amount, amount: paidAmt };
        }
        // If a bill was created from this plan item, link + sync it to the txn.
        if (list[idx].finance_document_id) {
            const doc = await db.collection('vouchers').findOne({
                _id: String(list[idx].finance_document_id),
                ...apt(apartmentId),
            });
            if (doc) {
                await syncDocToLedgerActual(db, apartmentId, doc, { id: transactionId, amount: transaction.amount });
                await copyPlanDocsToBill(db, apartmentId, doc.id, { kind: 'oneoff', item_id: String(id) });
            }
        }
    }
    const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
    return { ok: true, item: list[idx], transaction, config };
}

/** Re-open a completed one-off plan item. */
async function reopenExpensePlanItem(db, apartmentId, body) {
    const id = body.item_id || body.id;
    if (!id) throw Object.assign(new Error('id required.'), { status: 400 });
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanItems || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Plan item not found.'), { status: 404 });
    const prev = list[idx];
    if (prev.transaction_id) {
        await setLedgerExpensePlanRef(db, apartmentId, prev.transaction_id, null);
    }
    const next = { ...prev, status: 'planned' };
    if (prev.planned_amount != null) next.amount = prev.planned_amount;
    delete next.planned_amount;
    delete next.completed_at;
    delete next.transaction_id;
    list[idx] = next;
    const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
    return { ok: true, item: list[idx], config };
}

/**
 * Attach / change ledger link on an already-done one-off (or clear with transaction_id: null).
 */
async function linkExpensePlanItem(db, apartmentId, body) {
    const id = body.item_id || body.id;
    if (!id) throw Object.assign(new Error('id required.'), { status: 400 });
    const hasTxn = Object.prototype.hasOwnProperty.call(body, 'transaction_id');
    if (!hasTxn) throw Object.assign(new Error('transaction_id required (use null to unlink).'), { status: 400 });
    const transactionId = body.transaction_id ? String(body.transaction_id) : null;
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanItems || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Plan item not found.'), { status: 404 });
    const prev = list[idx];
    if ((prev.status || 'planned') !== 'done') {
        throw Object.assign(new Error('Mark the plan item complete before linking a ledger row.'), { status: 400 });
    }
    const prevTxn = prev.transaction_id ? String(prev.transaction_id) : null;
    if (prevTxn && prevTxn !== transactionId) {
        await setLedgerExpensePlanRef(db, apartmentId, prevTxn, null);
    }
    let transaction = null;
    if (transactionId) {
        transaction = await setLedgerExpensePlanRef(db, apartmentId, transactionId, {
            kind: 'oneoff',
            item_id: String(id),
        });
        if (!transaction) throw Object.assign(new Error('Ledger row not found.'), { status: 404 });
        // If a bill was created from this plan item, link + sync it to the txn.
        if (prev.finance_document_id) {
            const doc = await db.collection('vouchers').findOne({
                _id: String(prev.finance_document_id),
                ...apt(apartmentId),
            });
            if (doc) {
                await syncDocToLedgerActual(db, apartmentId, doc, { id: transactionId, amount: transaction.amount });
                await copyPlanDocsToBill(db, apartmentId, doc.id, { kind: 'oneoff', item_id: String(id) });
            }
        }
    }
    const paidAmt = transaction ? roundMoney(Math.abs(parseFloat(transaction.amount) || 0)) : 0;
    list[idx] = paidAmt > 0
        ? { ...prev, transaction_id: transactionId, planned_amount: prev.planned_amount ?? prev.amount, amount: paidAmt }
        : { ...prev, transaction_id: transactionId };
    const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
    return { ok: true, item: list[idx], transaction, config };
}

/**
 * Mark a single recurring occurrence done / planned.
 * Stores dates on the template as completed_dates[] and optional occurrence_links{date: txnId}.
 * body: { recurring_id|id, plan_date, status: 'done'|'planned', transaction_id? }
 */
async function setExpensePlanOccurrenceStatus(db, apartmentId, body) {
    const id = body.recurring_id || body.id;
    const planDate = String(body.plan_date || '').slice(0, 10);
    const status = body.status === 'done' ? 'done' : 'planned';
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(planDate)) {
        throw Object.assign(new Error('recurring_id and plan_date (YYYY-MM-DD) required.'), { status: 400 });
    }
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanRecurring || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Recurring template not found.'), { status: 404 });
    const prev = list[idx];
    const set = new Set(
        (Array.isArray(prev.completed_dates) ? prev.completed_dates : [])
            .map((d) => String(d).slice(0, 10))
            .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)),
    );
    const links = { ...(prev.occurrence_links && typeof prev.occurrence_links === 'object' ? prev.occurrence_links : {}) };
    const financeDocLinks = { ...(prev.occurrence_finance_docs && typeof prev.occurrence_finance_docs === 'object' ? prev.occurrence_finance_docs : {}) };
    const occAmounts = { ...(prev.occurrence_amounts && typeof prev.occurrence_amounts === 'object' ? prev.occurrence_amounts : {}) };
    const prevTxn = links[planDate] ? String(links[planDate]) : null;
    let transaction = null;

    // Handle finance_document_id for BOTH statuses (independent of status change)
    const hasFinanceDoc = Object.prototype.hasOwnProperty.call(body, 'finance_document_id');
    if (hasFinanceDoc) {
        const financeDocId = body.finance_document_id ? String(body.finance_document_id) : null;
        if (financeDocId) {
            financeDocLinks[planDate] = financeDocId;
        } else {
            delete financeDocLinks[planDate];
        }
    }

    if (status === 'done') {
        set.add(planDate);
        const hasTxn = Object.prototype.hasOwnProperty.call(body, 'transaction_id');
        if (hasTxn) {
            const transactionId = body.transaction_id ? String(body.transaction_id) : null;
            if (prevTxn && prevTxn !== transactionId) {
                await setLedgerExpensePlanRef(db, apartmentId, prevTxn, null);
            }
            if (transactionId) {
                transaction = await setLedgerExpensePlanRef(db, apartmentId, transactionId, {
                    kind: 'recurring',
                    item_id: String(id),
                    plan_date: planDate,
                });
                if (!transaction) throw Object.assign(new Error('Ledger row not found.'), { status: 404 });
                links[planDate] = transactionId;
                // If a bill exists for this occurrence, link + sync it to the txn.
                if (financeDocLinks[planDate]) {
                    const doc = await db.collection('vouchers').findOne({
                        _id: String(financeDocLinks[planDate]),
                        ...apt(apartmentId),
                    });
                    if (doc) {
                        await syncDocToLedgerActual(db, apartmentId, doc, { id: transactionId, amount: transaction.amount });
                        await copyPlanDocsToBill(db, apartmentId, doc.id, { kind: 'recurring', item_id: String(id), plan_date: planDate });
                    }
                }
            } else {
                delete links[planDate];
            }
        }
    } else {
        set.delete(planDate);
        if (prevTxn) {
            await setLedgerExpensePlanRef(db, apartmentId, prevTxn, null);
        }
        delete links[planDate];
        delete occAmounts[planDate];
        // Only delete finance doc link if no explicit finance_document_id was provided
        if (!hasFinanceDoc) {
            delete financeDocLinks[planDate];
        }
    }

    const completed_dates = [...set].sort();
    list[idx] = { ...prev, completed_dates, occurrence_links: links, occurrence_finance_docs: financeDocLinks, occurrence_amounts: occAmounts };
    const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
    return { ok: true, recurring: list[idx], plan_date: planDate, status, transaction, config };
}

/**
 * Close several open installments of one recurring template with a single ledger payment.
 * Each installment's allocated share is stored as occurrence_amounts (overrides the planned
 * amount, so the table shows what was actually paid). Allocations must sum to the payment.
 * body: { recurring_id|id, transaction_id, allocations: { 'YYYY-MM-DD': amount, ... } }
 */
async function closeExpensePlanOccurrencesTogether(db, apartmentId, body) {
    const id = body.recurring_id || body.id;
    const transactionId = body.transaction_id ? String(body.transaction_id) : null;
    const allocations = body.allocations && typeof body.allocations === 'object' ? body.allocations : {};
    const dates = Object.keys(allocations).sort();
    if (!id || !transactionId || !dates.length || dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
        throw Object.assign(new Error('recurring_id, transaction_id and allocations (YYYY-MM-DD → amount) required.'), { status: 400 });
    }
    const amounts = Object.fromEntries(dates.map((d) => [d, roundMoney(allocations[d])]));
    if (dates.some((d) => !(amounts[d] > 0))) {
        throw Object.assign(new Error('Each installment needs an amount greater than zero.'), { status: 400 });
    }
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanRecurring || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Recurring template not found.'), { status: 404 });
    const prev = list[idx];
    const completed = new Set(
        (Array.isArray(prev.completed_dates) ? prev.completed_dates : [])
            .map((d) => String(d).slice(0, 10)),
    );
    const already = dates.filter((d) => completed.has(d));
    if (already.length) {
        throw Object.assign(new Error(`Already completed: ${already.join(', ')}.`), { status: 409 });
    }
    const txn = await db.collection('ledger_entries').findOne({ _id: transactionId, ...apt(apartmentId) });
    if (!txn) throw Object.assign(new Error('Ledger row not found.'), { status: 404 });
    const paid = roundMoney(Math.abs(parseFloat(txn.amount) || 0));
    const allocated = roundMoney(dates.reduce((s, d) => s + amounts[d], 0));
    if (Math.abs(allocated - paid) > 0.01) {
        throw Object.assign(new Error(`Installments total ${allocated} but the ledger payment is ${paid}.`), { status: 400 });
    }
    const links = { ...(prev.occurrence_links || {}) };
    const occAmounts = { ...(prev.occurrence_amounts || {}) };
    let carryItem = null;
    if (body.carry) {
        const carryAmount = roundMoney(body.carry.amount);
        const carryDate = String(body.carry.plan_date || '').slice(0, 10);
        const planned = body.planned && typeof body.planned === 'object' ? body.planned : null;
        if (!(carryAmount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(carryDate)) {
            throw Object.assign(new Error('A balance needs an amount and a date (YYYY-MM-DD).'), { status: 400 });
        }
        if (!planned || dates.some((d) => planned[d] == null)) {
            throw Object.assign(new Error('Planned amounts are required to keep a balance.'), { status: 400 });
        }
        const plannedTotal = roundMoney(dates.reduce((s, d) => s + roundMoney(planned[d]), 0));
        if (Math.abs(plannedTotal - paid - carryAmount) > 0.01) {
            throw Object.assign(new Error(`Balance ${carryAmount} must equal planned ${plannedTotal} minus paid ${paid}.`), { status: 400 });
        }
        carryItem = {
            id: uid(),
            apartment_id: apartmentId,
            title: `${prev.title || prev.description || 'Recurring'} — balance`,
            description: `Balance of ${dates.join(', ')} not paid in full`,
            cat: prev.cat || null,
            sub_category: prev.sub_category || null,
            vendor_name: prev.vendor_name || null,
            amount: carryAmount,
            plan_date: carryDate,
            due_date: carryDate,
            status: 'planned',
            attachment_urls: [],
            finance_document_id: null,
            carried_from: { recurring_id: String(id), dates },
        };
    }
    for (const d of dates) {
        const prevTxn = links[d] ? String(links[d]) : null;
        if (prevTxn && prevTxn !== transactionId) {
            // eslint-disable-next-line no-await-in-loop
            await setLedgerExpensePlanRef(db, apartmentId, prevTxn, null);
        }
        links[d] = transactionId;
        occAmounts[d] = amounts[d];
        completed.add(d);
    }
    list[idx] = {
        ...prev,
        completed_dates: [...completed].sort(),
        occurrence_links: links,
        occurrence_amounts: occAmounts,
    };
    const config = await saveConfig(db, apartmentId, {
        expensePlanRecurring: list,
        ...(carryItem ? { expensePlanItems: [...(cfg.expensePlanItems || []), carryItem] } : {}),
    });
    await setLedgerExpensePlanRef(db, apartmentId, transactionId, {
        kind: 'recurring',
        item_id: String(id),
        plan_date: dates[0],
    });
    return { ok: true, recurring: list[idx], item: carryItem, config };
}

/**
 * Correct the ledger payment and split of installments that are already closed.
 * The group keeps its dates; only the payment link and each share change.
 * body: { recurring_id|id, transaction_id, allocations: { 'YYYY-MM-DD': amount, ... } }
 */
async function relinkExpensePlanOccurrencesTogether(db, apartmentId, body) {
    const id = body.recurring_id || body.id;
    const transactionId = body.transaction_id ? String(body.transaction_id) : null;
    const allocations = body.allocations && typeof body.allocations === 'object' ? body.allocations : {};
    const dates = Object.keys(allocations).sort();
    if (!id || !transactionId || !dates.length || dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
        throw Object.assign(new Error('recurring_id, transaction_id and allocations (YYYY-MM-DD → amount) required.'), { status: 400 });
    }
    const amounts = Object.fromEntries(dates.map((d) => [d, roundMoney(allocations[d])]));
    if (dates.some((d) => !(amounts[d] > 0))) {
        throw Object.assign(new Error('Each installment needs an amount greater than zero.'), { status: 400 });
    }
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanRecurring || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Recurring template not found.'), { status: 404 });
    const prev = list[idx];
    const completed = new Set(
        (Array.isArray(prev.completed_dates) ? prev.completed_dates : [])
            .map((d) => String(d).slice(0, 10)),
    );
    const notDone = dates.filter((d) => !completed.has(d));
    if (notDone.length) {
        throw Object.assign(new Error(`Not completed yet: ${notDone.join(', ')}.`), { status: 409 });
    }
    const txn = await db.collection('ledger_entries').findOne({ _id: transactionId, ...apt(apartmentId) });
    if (!txn) throw Object.assign(new Error('Ledger row not found.'), { status: 404 });
    const paid = roundMoney(Math.abs(parseFloat(txn.amount) || 0));
    const allocated = roundMoney(dates.reduce((s, d) => s + amounts[d], 0));
    if (Math.abs(allocated - paid) > 0.01) {
        throw Object.assign(new Error(`Installments total ${allocated} but the ledger payment is ${paid}.`), { status: 400 });
    }
    const links = { ...(prev.occurrence_links || {}) };
    const occAmounts = { ...(prev.occurrence_amounts || {}) };
    const previousTxns = new Set(dates.map((d) => links[d]).filter(Boolean).map(String));
    for (const d of dates) {
        links[d] = transactionId;
        occAmounts[d] = amounts[d];
    }
    list[idx] = { ...prev, occurrence_links: links, occurrence_amounts: occAmounts };
    const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
    for (const old of previousTxns) {
        if (old !== transactionId && !Object.values(links).some((v) => String(v) === old)) {
            // eslint-disable-next-line no-await-in-loop
            await setLedgerExpensePlanRef(db, apartmentId, old, null);
        }
    }
    await setLedgerExpensePlanRef(db, apartmentId, transactionId, {
        kind: 'recurring',
        item_id: String(id),
        plan_date: dates[0],
    });
    return { ok: true, recurring: list[idx], config };
}

/**
 * Remove the ledger payment from a closed group. Every installment that shares the payment
 * stays completed, but loses its link and paid override (paid falls back to planned).
 * body: { recurring_id|id, plan_date }
 */
async function unlinkExpensePlanOccurrences(db, apartmentId, body) {
    const id = body.recurring_id || body.id;
    const planDates = (Array.isArray(body.plan_dates) && body.plan_dates.length ? body.plan_dates : [body.plan_date])
        .map((d) => String(d || '').slice(0, 10));
    if (!id || planDates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
        throw Object.assign(new Error('recurring_id and plan_dates (YYYY-MM-DD) required.'), { status: 400 });
    }
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanRecurring || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Recurring template not found.'), { status: 404 });
    const prev = list[idx];
    const links = { ...(prev.occurrence_links || {}) };
    const occAmounts = { ...(prev.occurrence_amounts || {}) };
    const txnIds = new Set(planDates.map((d) => links[d]).filter(Boolean).map(String));
    const closedNow = new Set((prev.completed_dates || []).map((d) => String(d).slice(0, 10)));
    const closedSelected = planDates.filter((d) => closedNow.has(d));
    if (!txnIds.size && !closedSelected.length) {
        throw Object.assign(new Error('None of the selected installments is closed.'), { status: 409 });
    }
    // A payment covers every installment it paid, so all of them go back to open.
    // Closed installments without a payment (legacy closes) are reopened on their own.
    const reopened = [...new Set([
        ...Object.keys(links).filter((d) => txnIds.has(String(links[d]))),
        ...closedSelected,
    ])];
    for (const d of reopened) {
        delete links[d];
        delete occAmounts[d];
    }
    const completed = (prev.completed_dates || [])
        .map((d) => String(d).slice(0, 10))
        .filter((d) => !reopened.includes(d));
    list[idx] = {
        ...prev,
        completed_dates: [...new Set(completed)].sort(),
        occurrence_links: links,
        occurrence_amounts: occAmounts,
    };
    const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
    for (const txnId of txnIds) {
        // eslint-disable-next-line no-await-in-loop
        await setLedgerExpensePlanRef(db, apartmentId, txnId, null);
    }
    return { ok: true, recurring: list[idx], reopened, config };
}

/**
 * Link / unlink a finance document (bill) to a single recurring occurrence.
 * Only touches occurrence_finance_docs — does not change status or ledger links.
 * body: { recurring_id|id, plan_date, finance_document_id (null to unlink) }
 */
async function linkExpensePlanOccurrenceDoc(db, apartmentId, body) {
    const id = body.recurring_id || body.id;
    const planDate = String(body.plan_date || '').slice(0, 10);
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(planDate)) {
        throw Object.assign(new Error('recurring_id and plan_date (YYYY-MM-DD) required.'), { status: 400 });
    }
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanRecurring || [])];
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx < 0) throw Object.assign(new Error('Recurring template not found.'), { status: 404 });
    const prev = list[idx];
    const financeDocLinks = {
        ...(prev.occurrence_finance_docs && typeof prev.occurrence_finance_docs === 'object'
            ? prev.occurrence_finance_docs
            : {}),
    };
    const financeDocId = body.finance_document_id ? String(body.finance_document_id) : null;
    if (financeDocId) {
        financeDocLinks[planDate] = financeDocId;
    } else {
        delete financeDocLinks[planDate];
    }
    list[idx] = { ...prev, occurrence_finance_docs: financeDocLinks };
    const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
    if (financeDocId) await copyPlanDocsToBill(db, apartmentId, financeDocId, { kind: 'recurring', item_id: String(id), plan_date: planDate });
    return { ok: true, recurring: list[idx], config };
}

/**
 * Push incomplete one-off expenses forward by N months.
 * body.scope:
 *   'past' (default) — planned items with plan_date or due_date before today
 *   'ids' — only body.ids[]
 * body.months — 1..12 (default 1)
 */
async function deferExpensePlanItems(db, apartmentId, body) {
    const months = Math.min(12, Math.max(1, parseInt(body.months, 10) || 1));
    const idSet = Array.isArray(body.ids) && body.ids.length
        ? new Set(body.ids.map(String))
        : null;
    const scope = idSet ? 'ids' : (body.scope === 'all' ? 'all' : 'past');
    const today = new Date();
    const todayKey = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-${String(today.getUTCDate()).padStart(2, '0')}`;

    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanItems || [])];
    let updated = 0;
    const items = [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        const status = row.status || 'planned';
        if (status !== 'planned') continue;
        const id = String(row.id || '');
        if (idSet && !idSet.has(id)) continue;
        const planDate = String(row.plan_date || '').slice(0, 10);
        if (!planDate) continue;
        const dueDate = String(row.due_date || row.plan_date || '').slice(0, 10);
        if (scope === 'past') {
            // Incomplete and already due / planned in a past period
            if (!(planDate < todayKey || dueDate < todayKey)) continue;
        }
        const nextPlan = addMonthsToIsoServer(planDate, months);
        const nextDue = dueDate ? addMonthsToIsoServer(dueDate, months) : nextPlan;
        list[i] = { ...row, plan_date: nextPlan, due_date: nextDue, status: 'planned' };
        items.push(list[i]);
        updated += 1;
    }
    const config = await saveConfig(db, apartmentId, { expensePlanItems: list });
    return { ok: true, updated, months, scope, items, config };
}

async function saveExpensePlanRecurring(db, apartmentId, body) {
    const item = body.recurring || body.item || body;
    const cfg = await ensureConfig(db, apartmentId);
    const list = [...(cfg.expensePlanRecurring || [])];
    const id = item.id || uid();
    const existing = list.find((x) => String(x.id) === String(id));
    const attachment_urls = await mergeExpensePlanAttachments(
        db,
        apartmentId,
        id,
        existing?.attachment_urls,
        body,
    );
    const period_amounts = Array.isArray(item.period_amounts)
        ? item.period_amounts.map((v) => roundMoney(v))
        : (item.period_amounts === null ? null : existing?.period_amounts);
    const period_percents = Array.isArray(item.period_percents)
        ? item.period_percents.map((v) => Math.round((Number(v) || 0) * 100) / 100)
        : (item.period_percents === null ? null : existing?.period_percents);
    const period_dates = Array.isArray(item.period_dates)
        ? item.period_dates.map((d) => (d ? String(d).slice(0, 10) : null))
        : (item.period_dates === null ? null : existing?.period_dates);
    const row = {
        ...existing,
        ...item,
        id,
        apartment_id: apartmentId,
        amount: roundMoney(item.amount),
        total_amount: item.total_amount != null ? roundMoney(item.total_amount) : (item.total_amount === null ? null : existing?.total_amount),
        period_amounts,
        period_percents,
        period_dates,
        completed_dates: Array.isArray(item.completed_dates)
            ? item.completed_dates.map((d) => String(d).slice(0, 10)).filter(Boolean)
            : (existing?.completed_dates || []),
        attachment_urls,
    };
    delete row.keepAttachments;
    delete row.keepAttachmentPaths;
    delete row.newAttachmentFiles;
    delete row.removeAttachments;
    const idx = list.findIndex((x) => String(x.id) === String(id));
    if (idx >= 0) list[idx] = { ...list[idx], ...row };
    else list.push(row);
    const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
    return { recurring: row, config };
}

async function deleteExpensePlanRecurring(db, apartmentId, body) {
    const id = body.recurring_id || body.id;
    const cfg = await ensureConfig(db, apartmentId);
    const existing = (cfg.expensePlanRecurring || []).find((x) => String(x.id) === String(id));
    if (existing) {
        if (!body.preserveAttachments) await deleteExpensePlanAttachmentKeys(db, apartmentId, existing.attachment_urls, id);
    }
    const list = (cfg.expensePlanRecurring || []).filter((x) => String(x.id) !== String(id));
    const config = await saveConfig(db, apartmentId, { expensePlanRecurring: list });
    return { ok: true, id, config };
}

/** Chunked unordered bulk upsert — keeps multi-row tableWrite requests bounded. */
async function bulkReplaceUpsert(collection, docs) {
    if (!docs.length) return;
    const ops = docs.map((doc) => ({
        replaceOne: {
            filter: { _id: doc._id },
            replacement: doc,
            upsert: true,
        },
    }));
    for (let i = 0; i < ops.length; i += 500) {
        // eslint-disable-next-line no-await-in-loop
        await collection.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    }
}

/** Generic table writes for Finance-New billing / config helpers (explicit mongoWrite client). */
async function tableWrite(db, apartmentId, body) {
    const table = body.table;
    const op = body.op;
    const rows = Array.isArray(body.rows) ? body.rows : (body.row ? [body.row] : []);
    const filter = body.filter || {};

    if (table === 'expense_categories') {
        const col = db.collection('finance_categories');
        if (op === 'upsert' || op === 'insert') {
            for (const row of rows) {
                const name = String(row.name || '').trim();
                const type = row.type === 'IN' ? 'IN' : 'OUT';
                if (!name) continue;
                await col.updateOne(
                    {
                        apartment_id: apartmentId,
                        type,
                        name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
                    },
                    {
                        $set: { name, type, updated_at: nowIso() },
                        $setOnInsert: { id: row.id || uid(), apartment_id: apartmentId, created_at: nowIso() },
                    },
                    { upsert: true },
                );
            }
        } else if (op === 'delete') {
            const id = filter.id || rows[0]?.id;
            if (id) await col.deleteOne({ apartment_id: apartmentId, id: String(id) });
        }
        const data = await col.find(apt(apartmentId)).toArray();
        return { ok: true, data: data.map(({ _id, ...rest }) => rest) };
    }

    if (table === 'expense_vendors' || table === 'expense_sub_categories'
        || table === 'maintenance_charge_heads' || table === 'maintenance_penalty_rules'
        || table === 'bank_classification_rules' || table === 'staff_members') {
        const keyMap = {
            expense_vendors: 'vendors',
            expense_sub_categories: 'subCategories',
            maintenance_charge_heads: 'chargeHeads',
            maintenance_penalty_rules: 'penaltyRules',
            bank_classification_rules: 'classificationRules',
            staff_members: 'staff',
        };
        const field = keyMap[table];
        const cfg = await ensureConfig(db, apartmentId);
        let list = [...(cfg[field] || [])];
        if (op === 'upsert' || op === 'insert') {
            for (const row of rows) {
                const id = row.id || uid();
                const next = { ...row, id, apartment_id: apartmentId };
                if (table === 'expense_vendors' && next.name) {
                    next.name = titleCaseVendorName(next.name);
                }
                const idx = list.findIndex((x) => String(x.id) === String(id)
                    || (table === 'expense_vendors' && String(x.name).toLowerCase() === String(next.name || '').toLowerCase())
                    || (table === 'expense_sub_categories'
                        && x.category === row.category && String(x.name).toLowerCase() === String(row.name || '').toLowerCase()));
                if (idx >= 0) list[idx] = { ...list[idx], ...next };
                else list.push(next);
            }
        } else if (op === 'delete') {
            const id = filter.id || rows[0]?.id;
            list = list.filter((x) => String(x.id) !== String(id));
        }
        const config = await saveConfig(db, apartmentId, { [field]: list });
        return { ok: true, data: list, config };
    }

    if (table === 'transactions') {
        if (op === 'insert' || op === 'upsert') {
            const out = [];
            let dirtyFrom = null;
            for (const row of rows) {
                // eslint-disable-next-line no-await-in-loop
                const res = await saveTransaction(db, apartmentId, { transaction: row, _deferRecalc: true });
                if ((row.wallet || '').toUpperCase() === 'BANK') dirtyFrom = minDay(dirtyFrom, row.date);
                out.push(res.transaction);
            }
            if (dirtyFrom) await markLedgerBalanceDirty(db, apartmentId, dirtyFrom);
            return { ok: true, data: out };
        }
        if (op === 'delete') {
            await deleteTransaction(db, apartmentId, { transaction_id: filter.id });
            return { ok: true };
        }
        if (op === 'update') {
            await db.collection('ledger_entries').updateOne(
                { _id: String(filter.id), ...apt(apartmentId) },
                { $set: body.patch || rows[0] || {} },
            );
            return { ok: true };
        }
    }

    if (table === 'maintenance_invoices') {
        if (op === 'insert' || op === 'upsert') {
            const docs = rows.map((row) => {
                const id = row.id || uid();
                return {
                    ...row,
                    _id: String(id),
                    id,
                    apartment_id: apartmentId,
                    lines: row.lines || [],
                    payments: row.payments || [],
                    _schema: 'v2',
                    _remodeledAt: new Date(),
                };
            });
            await bulkReplaceUpsert(db.collection('dues_invoices'), docs);
            return { ok: true, data: docs.map(stripMongo) };
        }
        if (op === 'update') {
            await db.collection('dues_invoices').updateOne(
                { _id: String(filter.id), ...apt(apartmentId) },
                { $set: { ...(body.patch || rows[0] || {}), _remodeledAt: new Date() } },
            );
            return { ok: true };
        }
        if (op === 'delete') {
            await db.collection('dues_invoices').deleteOne({ _id: String(filter.id), ...apt(apartmentId) });
            return { ok: true };
        }
    }

    if (table === 'maintenance_invoice_lines') {
        // Embed into parent invoice
        for (const row of rows) {
            const invoiceId = row.invoice_id || filter.invoice_id;
            if (!invoiceId) continue;
            const line = { ...row, id: row.id || uid() };
            if (op === 'insert' || op === 'upsert') {
                // eslint-disable-next-line no-await-in-loop
                await db.collection('dues_invoices').updateOne(
                    { _id: String(invoiceId) },
                    { $pull: { lines: { id: line.id } } },
                );
                // eslint-disable-next-line no-await-in-loop
                await db.collection('dues_invoices').updateOne(
                    { _id: String(invoiceId) },
                    { $push: { lines: line } },
                );
            }
        }
        if (op === 'insert' && Array.isArray(rows) && rows.length > 1) {
            // bulk insert already handled in loop
        }
        return { ok: true, data: rows };
    }

    if (table === 'maintenance_payment_allocations') {
        for (const row of rows) {
            const payment = {
                id: row.id || uid(),
                transaction_id: row.transaction_id,
                amount: roundMoney(row.amount),
                created_at: row.created_at || nowIso(),
            };
            // eslint-disable-next-line no-await-in-loop
            await db.collection('dues_invoices').updateOne(
                { _id: String(row.invoice_id) },
                { $push: { payments: payment } },
            );
            if (row.transaction_id) {
                // eslint-disable-next-line no-await-in-loop
                await db.collection('ledger_entries').updateOne(
                    { _id: String(row.transaction_id) },
                    {
                        $addToSet: {
                            maintenancePayments: {
                                allocationId: payment.id,
                                invoiceId: row.invoice_id,
                                amount: payment.amount,
                            },
                        },
                    },
                );
            }
        }
        return { ok: true, data: rows };
    }

    if (table === 'maintenance_billing_groups') {
        if (op === 'upsert' || op === 'insert') {
            const docs = rows.map((row) => {
                const id = row.id || uid();
                return {
                    ...row,
                    _id: String(id),
                    id,
                    apartment_id: apartmentId,
                    unitIds: row.unitIds || [],
                    _schema: 'v2',
                    _remodeledAt: new Date(),
                };
            });
            await bulkReplaceUpsert(db.collection('billing_groups'), docs);
            return { ok: true, data: docs.map(stripMongo) };
        }
        if (op === 'delete') {
            await db.collection('billing_groups').deleteOne({ _id: String(filter.id) });
            return { ok: true };
        }
    }

    if (table === 'maintenance_billing_group_units') {
        if (op !== 'delete') {
            const byGroup = new Map();
            for (const row of rows) {
                const gid = String(row.group_id || '');
                if (!gid || row.unit_id == null) continue;
                if (!byGroup.has(gid)) byGroup.set(gid, []);
                byGroup.get(gid).push(row.unit_id);
            }
            for (const [groupId, unitIds] of byGroup) {
                // eslint-disable-next-line no-await-in-loop
                await db.collection('billing_groups').updateOne(
                    { _id: groupId },
                    { $addToSet: { unitIds: { $each: unitIds } } },
                );
            }
        }
        if (op === 'delete' && filter.group_id) {
            await db.collection('billing_groups').updateOne(
                { _id: String(filter.group_id) },
                { $set: { unitIds: [] } },
            );
        }
        return { ok: true };
    }

    if (table === 'maintenance_billing_batches') {
        if (op === 'insert' || op === 'upsert') {
            const docs = rows.map((row) => {
                const id = row.id || uid();
                return {
                    ...row,
                    _id: String(id),
                    id,
                    apartment_id: apartmentId,
                    skips: row.skips || [],
                    _schema: 'v2',
                    _remodeledAt: new Date(),
                };
            });
            await bulkReplaceUpsert(db.collection('billing_batches'), docs);
            return { ok: true, data: docs.map(stripMongo) };
        }
        if (op === 'update') {
            await db.collection('billing_batches').updateOne(
                { _id: String(filter.id) },
                { $set: body.patch || rows[0] || {} },
            );
            return { ok: true };
        }
    }

    if (table === 'maintenance_billing_batch_skips') {
        const byBatch = new Map();
        for (const row of rows) {
            const bid = String(row.batch_id || '');
            if (!bid) continue;
            if (!byBatch.has(bid)) byBatch.set(bid, []);
            byBatch.get(bid).push({ ...row, id: row.id || uid() });
        }
        for (const [batchId, skips] of byBatch) {
            // eslint-disable-next-line no-await-in-loop
            await db.collection('billing_batches').updateOne(
                { _id: batchId },
                { $push: { skips: { $each: skips } } },
            );
        }
        return { ok: true };
    }

    if (table === 'maintenance_reminder_log') {
        const docs = rows.map((row) => {
            const id = row.id || uid();
            return {
                ...row,
                _id: String(id),
                id,
                apartment_id: apartmentId,
                created_at: row.created_at || nowIso(),
                _schema: 'v2',
            };
        });
        if (docs.length) {
            await db.collection('maintenance_reminders').insertMany(docs, { ordered: false });
        }
        return { ok: true, data: docs.map(stripMongo) };
    }

    if (table === 'nobroker_invoices_raised') {
        if (op === 'insert' || op === 'upsert') {
            const docs = rows.map((row) => {
                const id = row.id || uid();
                return { ...row, _id: String(id), id, apartment_id: apartmentId, _schema: 'v2' };
            });
            await bulkReplaceUpsert(db.collection('nobroker_invoices'), docs);
            return { ok: true, data: docs.map(stripMongo) };
        }
        if (op === 'delete') {
            const q = { ...apt(apartmentId) };
            if (filter.id) q._id = String(filter.id);
            if (filter.billing_month) q.billing_month = filter.billing_month;
            await db.collection('nobroker_invoices').deleteMany(q);
            return { ok: true };
        }
    }

    if (table === 'payment_intents') {
        if (op === 'insert') {
            const docs = rows.map((row) => {
                const id = row.id || uid();
                return { ...row, _id: String(id), id, apartment_id: apartmentId };
            });
            if (docs.length) {
                await db.collection('payment_intents').insertMany(docs, { ordered: false });
            }
            return { ok: true, data: docs };
        }
        if (op === 'update') {
            await db.collection('payment_intents').updateOne(
                { _id: String(filter.id) },
                { $set: body.patch || rows[0] || {} },
            );
            return { ok: true };
        }
    }

    throw Object.assign(new Error(`tableWrite unsupported: ${table}/${op}`), { status: 400 });
}


/**
 * Rename a category or sub-category string everywhere it is embedded.
 * Categories are plain strings (no foreign keys), so a rename is a coordinated
 * bulk find-and-replace:
 *   kind=category    — match cat === category, replace with newCategory
 *   kind=subcategory — match cat === category AND sub_category === name,
 *                      replace with newCategory/newName (move + rename in one)
 * Covers: ledger_entries, vouchers, and the config arrays (subCategories,
 * classificationRules, expensePlanItems, expensePlanRecurring).
 */
async function renameFinanceCategoryValue(db, apartmentId, body) {
    const kind = body.kind === 'subcategory' ? 'subcategory' : 'category';
    const category = String(body.category || '').trim();
    const newCategory = String(body.newCategory || body.new_category || '').trim();
    if (!category) throw Object.assign(new Error('Current category is required.'), { status: 400 });
    if (!newCategory) throw Object.assign(new Error('New category is required.'), { status: 400 });
    const name = kind === 'subcategory' ? String(body.name || '').trim() : null;
    const newName = kind === 'subcategory' ? String(body.newName || body.new_name || '').trim() : null;
    if (kind === 'subcategory' && !name) throw Object.assign(new Error('Current sub-category is required.'), { status: 400 });
    if (kind === 'subcategory' && !newName) throw Object.assign(new Error('New sub-category name is required.'), { status: 400 });

    const unchanged = kind === 'category'
        ? category === newCategory
        : category === newCategory && name === newName;
    if (unchanged) throw Object.assign(new Error('Nothing to change — old and new values are the same.'), { status: 400 });

    const scope = apt(apartmentId);
    const counts = {};

    // 1. Documents: ledger entries + vouchers
    const docFilter = kind === 'category'
        ? { cat: category }
        : { cat: category, sub_category: name };
    const docPatch = kind === 'category'
        ? { cat: newCategory }
        : { cat: newCategory, sub_category: newName };
    for (const coll of ['ledger_entries', 'vouchers']) {
        const res = await db.collection(coll).updateMany(
            { ...scope, ...docFilter },
            { $set: { ...docPatch, updated_at: nowIso() } },
        );
        counts[coll] = res.modifiedCount || 0;
    }

    // 2. Config arrays — subCategories list itself + rules/plans that embed the strings
    const cfg = await ensureConfig(db, apartmentId);
    const patch = {};
    let subcatsChanged = 0;
    let rulesChanged = 0;
    let plansChanged = 0;

    // subCategories master list
    const subcats = [...(cfg.subCategories || [])];
    if (kind === 'category') {
        for (const sc of subcats) {
            if (sc.category === category) { sc.category = newCategory; subcatsChanged += 1; }
        }
    } else {
        const target = subcats.find((sc) => sc.category === newCategory && sc.name === newName);
        const source = subcats.find((sc) => sc.category === category && sc.name === name);
        if (source) {
            if (target && target !== source) {
                // target already exists — merge: drop the source entry, keep the target
                target.use_count = (target.use_count || 0) + (source.use_count || 0);
                subcats.splice(subcats.indexOf(source), 1);
            } else {
                source.category = newCategory;
                source.name = newName;
            }
            subcatsChanged += 1;
        }
    }
    // Dedupe identical (category, name) pairs created by a category merge
    const seen = new Set();
    const deduped = [];
    for (const sc of subcats) {
        const key = `${sc.category}::${sc.name}`.toLowerCase();
        if (seen.has(key)) {
            const kept = deduped.find((x) => `${x.category}::${x.name}`.toLowerCase() === key);
            if (kept) kept.use_count = (kept.use_count || 0) + (sc.use_count || 0);
            subcatsChanged += 1;
            continue;
        }
        seen.add(key);
        deduped.push(sc);
    }
    if (subcatsChanged) patch.subCategories = deduped;

    // classificationRules use `category`/`sub_category`
    const mapRule = (r) => {
        if (kind === 'category' && r.category === category) {
            rulesChanged += 1;
            return { ...r, category: newCategory };
        }
        if (kind === 'subcategory' && r.category === category && r.sub_category === name) {
            rulesChanged += 1;
            return { ...r, category: newCategory, sub_category: newName };
        }
        return r;
    };
    if (Array.isArray(cfg.classificationRules) && cfg.classificationRules.length) {
        const rules = cfg.classificationRules.map(mapRule);
        if (rulesChanged) patch.classificationRules = rules;
    }

    // expensePlanItems + expensePlanRecurring use `cat`/`sub_category`
    const mapPlan = (r) => {
        if (kind === 'category' && r.cat === category) {
            plansChanged += 1;
            return { ...r, cat: newCategory };
        }
        if (kind === 'subcategory' && r.cat === category && r.sub_category === name) {
            plansChanged += 1;
            return { ...r, cat: newCategory, sub_category: newName };
        }
        return r;
    };
    for (const field of ['expensePlanItems', 'expensePlanRecurring']) {
        if (!Array.isArray(cfg[field]) || !cfg[field].length) continue;
        const before = plansChanged;
        const list = cfg[field].map(mapPlan);
        if (plansChanged > before) patch[field] = list;
    }

    let config = null;
    if (Object.keys(patch).length) {
        config = await saveConfig(db, apartmentId, patch);
    }
    counts.subCategories = subcatsChanged;
    counts.classificationRules = rulesChanged;
    counts.expensePlans = plansChanged;

    return { ok: true, counts, config };
}

// Bills actions open to accounts.bills_entry (office staff): create/edit documents
// and read the list. Linking, unlinking and Excel import are reconciliation
// operations — they fall through to the default accounts.edit requirement.
export const BILLS_ACTIONS = new Set([
    'saveFinanceDocument', 'listFinanceDocuments', 'financeDocumentsAggregates',
]);
export const DELETE_ACTIONS = new Set([
    'deleteTransaction', 'deleteTransactions', 'deleteFinanceDocument',
]);
export const VIEW_ACTIONS = new Set([
    'listFinanceDocuments', 'financeDocumentsAggregates', 'listBankClassificationRules',
]);

export async function authorizeFinanceMongoMutation(req, action, apartment_id) {
    let auth;
    if (DELETE_ACTIONS.has(action)) {
        auth = await requireApartmentCrud(req, apartment_id, 'accounts', 'delete', 'accounts.edit');
    } else if (BILLS_ACTIONS.has(action)) {
        auth = await requireAnyApartmentPermission(req, apartment_id, BILLS_WRITE);
    } else if (VIEW_ACTIONS.has(action)) {
        auth = await requireAnyApartmentPermission(req, apartment_id, VIEW_PERMS);
    } else {
        auth = await requireApartmentPermission(req, apartment_id, 'accounts.edit');
    }
    return auth;
}

export async function runFinanceMongoMutation(action, { db, apartmentId, user, body }) {
    switch (action) {
        case 'saveTransaction':
        case 'saveLedgerEntry':
            return saveTransaction(db, apartmentId, body);
        case 'deleteTransaction':
        case 'deleteLedgerEntry':
            return deleteTransaction(db, apartmentId, body);
        case 'deleteTransactions':
            return deleteTransactions(db, apartmentId, body);
        case 'saveFinanceDocument':
        case 'saveVoucher':
            return saveFinanceDocument(db, apartmentId, user?.id, body);
        case 'deleteFinanceDocument':
        case 'deleteVoucher':
            return deleteFinanceDocument(db, apartmentId, body);
        case 'mergeFinanceDocuments':
            return mergeFinanceDocuments(db, apartmentId, user?.id, body);
        case 'importFinanceDocuments':
            return importFinanceDocuments(db, apartmentId, user?.id, body);
        case 'linkFinanceDocuments':
            return linkFinanceDocuments(db, apartmentId, body);
        case 'unlinkFinanceDocuments':
            return unlinkFinanceDocuments(db, apartmentId, body);
        case 'syncFinanceDocumentCategories':
            return syncFinanceDocumentCategories(db, apartmentId, body);
        case 'setCashFloatFlag':
            return setCashFloatFlag(db, apartmentId, body);
        case 'saveCashFloatOpening':
            return saveCashFloatOpening(db, apartmentId, body);
        case 'saveBankOpeningBalance':
            return saveBankOpeningBalance(db, apartmentId, body);
        case 'importBankStatement':
            return importBankStatement(db, apartmentId, user?.id, body);
        case 'matchBankLine':
            return matchBankLine(db, apartmentId, user?.id, body);
        case 'unmatchBankLine':
            return unmatchBankLine(db, apartmentId, body);
        case 'unmatchBankLines':
            return unmatchBankLines(db, apartmentId, body);
        case 'ignoreBankLine':
            return ignoreBankLine(db, apartmentId, body);
        case 'updateBankStatementLine':
            return updateBankStatementLine(db, apartmentId, body);
        case 'deleteBankStatementLines':
            return deleteBankStatementLines(db, apartmentId, body);
        case 'clearBankStatementData':
            return clearBankStatementData(db, apartmentId);
        case 'reorderBankStatementLines':
            return reorderBankStatementLines(db, apartmentId, body);
        case 'recalculateBankStatementBalances':
            return recalculateBankStatementBalances(db, apartmentId);
        case 'recalculateLedgerBalances':
            return recalculateLedgerBalances(db, apartmentId, body);
        case 'createTxnFromBankLine':
            return createTxnFromBankLine(db, apartmentId, user?.id, body);
        case 'createTxnsFromBankLines':
            return createTxnsFromBankLines(db, apartmentId, user?.id, body);
        case 'createLedgerFromBankLineAuto':
            return createLedgerFromBankLineAuto(db, apartmentId, user?.id, body);
        case 'renameFinanceCategoryValue':
            return renameFinanceCategoryValue(db, apartmentId, body);
        case 'saveBankClassificationRule':
            return saveBankClassificationRule(db, apartmentId, body);
        case 'deleteBankClassificationRule':
            return deleteBankClassificationRule(db, apartmentId, body);
        case 'listBankClassificationRules':
            return listBankClassificationRules(db, apartmentId);
        case 'previewBankClassificationRules':
            return previewBankClassificationRules(db, apartmentId);
        case 'bulkUpdateTransactions':
            return bulkUpdateTransactions(db, apartmentId, body);
        case 'setLedgerExclusion':
            return setLedgerExclusion(db, apartmentId, body);
        case 'returnLedgerTxnToStatement':
            return returnLedgerTxnToStatement(db, apartmentId, user?.id, body);
        case 'saveExpensePlanItem':
            return saveExpensePlanItem(db, apartmentId, body);
        case 'deleteExpensePlanItem':
            return deleteExpensePlanItem(db, apartmentId, body);
        case 'completeExpensePlanItem':
            return completeExpensePlanItem(db, apartmentId, body);
        case 'reopenExpensePlanItem':
            return reopenExpensePlanItem(db, apartmentId, body);
        case 'linkExpensePlanItem':
            return linkExpensePlanItem(db, apartmentId, body);
        case 'setExpensePlanOccurrenceStatus':
            return setExpensePlanOccurrenceStatus(db, apartmentId, body);
        case 'closeExpensePlanOccurrencesTogether':
            return closeExpensePlanOccurrencesTogether(db, apartmentId, body);
        case 'relinkExpensePlanOccurrencesTogether':
            return relinkExpensePlanOccurrencesTogether(db, apartmentId, body);
        case 'unlinkExpensePlanOccurrences':
            return unlinkExpensePlanOccurrences(db, apartmentId, body);
        case 'linkExpensePlanItemDoc':
            return linkExpensePlanItemDoc(db, apartmentId, body);
        case 'linkExpensePlanOccurrenceDoc':
            return linkExpensePlanOccurrenceDoc(db, apartmentId, body);
        case 'deferExpensePlanItems':
            return deferExpensePlanItems(db, apartmentId, body);
        case 'saveExpensePlanRecurring':
            return saveExpensePlanRecurring(db, apartmentId, body);
        case 'deleteExpensePlanRecurring':
            return deleteExpensePlanRecurring(db, apartmentId, body);
        case 'patchFinanceConfig':
            return { ok: true, config: await saveConfig(db, apartmentId, body.patch || {}) };
        case 'tableWrite':
            return tableWrite(db, apartmentId, body);
        default:
            throw Object.assign(new Error(`Unknown action: ${action}`), { status: 400 });
    }
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const started = Date.now();
    let apartmentId = null;
    let userId = null;
    let action = null;
    try {
        const body = await readJsonBody(req);
        action = body.action;
        const auth = await authorizeFinanceMongoMutation(req, action, body.apartment_id);
        apartmentId = auth.apartmentId;
        userId = auth.user?.id || null;
        const db = await getMongoDb();
        const result = await runFinanceMongoMutation(action, {
            db,
            apartmentId,
            user: auth.user,
            body,
        });
        logMongoApi({
            method: 'POST',
            path: '/api/finance-mongo-mutations',
            op: action,
            collection: body.table || null,
            userId,
            apartmentId,
            ms: Date.now() - started,
        });
        return res.status(200).json(result);
    } catch (err) {
        logMongoApi({
            method: 'POST',
            path: '/api/finance-mongo-mutations',
            op: action,
            userId,
            apartmentId,
            ms: Date.now() - started,
            error: err.message || 'Finance Mongo mutation failed.',
        });
        return res.status(err.status || 500).json({ error: err.message || 'Finance Mongo mutation failed.' });
    }
}
