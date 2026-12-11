/**
 * Bill/receipt AI-extraction job store (Evolyx bill_reader workflow) — Mongo-backed.
 * One job per uploaded file. Files are persisted to R2 at submit time so the
 * uploads inbox survives sessions; assignment later references the stored key.
 */
import { getMongoDb } from '../../../../packages/server/mongoClient.js';
import { ensureIntegrationsIndexes } from './indexes.js';
import { badRequest, notFound } from './errors.js';

export const BILL_PARSE_JOB_STATUS = {
    INITIALIZED: 'INITIALIZED',
    SUBMITTED: 'SUBMITTED',
    PROCESSING: 'PROCESSING',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED',
    ASSIGNED: 'ASSIGNED',
};

const ALLOWED_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const nowIso = () => new Date().toISOString();

function stripMongo(doc) {
    if (!doc) return null;
    const { _id, ...rest } = doc;
    return rest;
}

export function sanitizeBillParseJob(job) {
    if (!job) return null;
    const { callback_token, provider_response, ...safe } = job;
    return safe;
}

export function validateBillParseFile(file) {
    const name = String(file?.name || 'bill').trim() || 'bill';
    const mimeType = String(file?.mimeType || '').toLowerCase();
    const base64 = String(file?.base64 || '');
    if (!ALLOWED_MIME.has(mimeType)) {
        throw badRequest(`Unsupported file type for ${name}. Use PDF, JPEG, PNG, or WebP.`);
    }
    if (!base64) throw badRequest(`Missing file content for ${name}.`);
    const bytes = Buffer.byteLength(base64, 'base64');
    if (bytes > 10 * 1024 * 1024) throw badRequest(`${name} exceeds 10 MB.`);
    return { name, mimeType, bytes, base64 };
}

function coerceNumber(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const n = parseFloat(String(v).replace(/[,₹$\s]/g, ''));
    return Number.isFinite(n) ? n : null;
}

function coerceString(v) {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s || null;
}

function coerceDate(v) {
    const s = coerceString(v);
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    // DD-MM-YYYY / DD/MM/YYYY (Indian convention)
    const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
    if (m) {
        return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
    return null;
}

/** Tolerant key lookup — snake_case / camelCase / spaced aliases. */
function pick(obj, ...keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (const k of keys) {
        if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
    }
    return undefined;
}

/**
 * Find the extraction payload inside whatever envelope Evolyx/the workflow returns.
 * Accepts parsed objects or JSON strings nested a couple of levels deep.
 */
export function locateExtractionPayload(root) {
    const seen = new Set();
    const tryParse = (val) => {
        if (typeof val === 'string') {
            const t = val.trim();
            if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
                try { return JSON.parse(t); } catch { return null; }
            }
            return null;
        }
        return null;
    };
    const isExtraction = (o) => o && typeof o === 'object' && !Array.isArray(o) && (
        pick(o, 'amount', 'vendorName', 'vendor_name', 'invoiceNumber', 'invoice_number', 'document_type') !== undefined
    );
    const walk = (node, depth) => {
        if (!node || depth > 5) return null;
        let obj = node;
        if (typeof obj === 'string') {
            obj = tryParse(obj);
            if (!obj) return null;
        }
        if (typeof obj !== 'object') return null;
        if (seen.has(obj)) return null;
        seen.add(obj);
        if (Array.isArray(obj)) {
            for (const item of obj) {
                const hit = walk(item, depth + 1);
                if (hit) return hit;
            }
            return null;
        }
        if (isExtraction(obj)) return obj;
        for (const key of ['data', 'result', 'output', 'json', 'response', 'extraction', 'document', 'extractedData', 'extracted_data']) {
            if (obj[key] !== undefined) {
                const hit = walk(obj[key], depth + 1);
                if (hit) return hit;
            }
        }
        return null;
    };
    return walk(root, 0);
}

/** Normalize the workflow extraction into the bill-parse field contract. */
export function mapExtractionToBillFields(root) {
    const obj = locateExtractionPayload(root);
    if (!obj) return null;
    const docType = coerceString(pick(obj, 'document_type', 'documentType', 'type'));
    if (docType && docType.toLowerCase() === 'unknown') {
        return { document_type: 'unknown', unsupported: true };
    }
    return {
        document_type: docType || null,
        amount: coerceNumber(pick(obj, 'amount', 'total', 'grandTotal', 'grand_total')),
        tax_amount: coerceNumber(pick(obj, 'taxAmount', 'tax_amount', 'tax', 'gstAmount', 'gst_amount')),
        tax_percent: coerceNumber(pick(obj, 'taxPercent', 'tax_percent', 'taxRate', 'tax_rate', 'gstPercent', 'gst_percent')),
        vendor_name: coerceString(pick(obj, 'vendorName', 'vendor_name', 'vendor', 'merchant', 'supplier')),
        description: coerceString(pick(obj, 'description', 'narration', 'notes', 'summary')),
        doc_date: coerceDate(pick(obj, 'date', 'doc_date', 'invoiceDate', 'invoice_date', 'billDate', 'bill_date')),
        invoice_number: coerceString(pick(obj, 'invoiceNumber', 'invoice_number', 'invoice_no', 'billNumber', 'bill_number', 'refNumber', 'ref_number', 'referenceNumber', 'reference_number')),
        currency: coerceString(pick(obj, 'currency')) || 'INR',
        ocr_confidence: coerceString(pick(obj, 'ocr_confidence', 'ocrConfidence', 'confidence')),
    };
}

export async function createBillParseJob({ apartmentId, userId, config, requestId, file, r2Key, db: injected }) {
    const db = injected || await getMongoDb();
    await ensureIntegrationsIndexes(db);
    const now = nowIso();
    const row = {
        id: crypto.randomUUID(),
        apartment_id: apartmentId,
        provider: 'EVOLYX',
        status: BILL_PARSE_JOB_STATUS.INITIALIZED,
        workflow_id: config.workflowId,
        request_id: requestId,
        created_by: userId || null,
        callback_token: crypto.randomUUID(),
        file_name: file.name,
        file_mime: file.mimeType,
        file_bytes: file.bytes,
        r2_key: r2Key,
        extracted: null,
        assigned_document_id: null,
        assignment_type: null,
        assigned_at: null,
        started_at: null,
        completed_at: null,
        last_error: null,
        last_error_detail: null,
        provider_response: null,
        created_at: now,
        updated_at: now,
        _schema: 'integrations_v1',
    };
    await db.collection('bill_parse_jobs').insertOne(row);
    return stripMongo(row);
}

export async function updateBillParseJob(jobId, patch, { db: injected } = {}) {
    const db = injected || await getMongoDb();
    const now = nowIso();
    const next = { ...patch, updated_at: now };
    const update = { $set: next };
    if (Object.prototype.hasOwnProperty.call(patch, 'execution_id')) {
        if (patch.execution_id == null || patch.execution_id === '') {
            delete next.execution_id;
            update.$unset = { execution_id: '' };
        }
    }
    const { matchedCount } = await db.collection('bill_parse_jobs').updateOne({ id: jobId }, update);
    if (!matchedCount) throw Object.assign(new Error('Bill parse job update failed.'), { status: 500 });
    const doc = await db.collection('bill_parse_jobs').findOne({ id: jobId });
    return stripMongo(doc);
}

export async function listBillParseJobs(apartmentId, limit = 50, { db: injected } = {}) {
    const db = injected || await getMongoDb();
    await ensureIntegrationsIndexes(db);
    const rows = await db.collection('bill_parse_jobs')
        .find({ apartment_id: apartmentId })
        .project({ callback_token: 0, provider_response: 0 })
        .sort({ created_at: -1 })
        .limit(limit)
        .toArray();
    return rows.map(stripMongo);
}

export async function getBillParseJob(apartmentId, jobId, { db: injected } = {}) {
    const db = injected || await getMongoDb();
    const doc = await db.collection('bill_parse_jobs').findOne({ apartment_id: apartmentId, id: jobId });
    return stripMongo(doc);
}

export async function completeBillParseJobByWebhook({ jobId, callbackToken, payload, db: injected } = {}) {
    const db = injected || await getMongoDb();
    await ensureIntegrationsIndexes(db);

    let status = String(payload.status || BILL_PARSE_JOB_STATUS.FAILED).toUpperCase();
    if (!Object.values(BILL_PARSE_JOB_STATUS).includes(status) || status === BILL_PARSE_JOB_STATUS.ASSIGNED) {
        status = BILL_PARSE_JOB_STATUS.FAILED;
    }

    const existing = await db.collection('bill_parse_jobs').findOne({
        id: jobId,
        callback_token: callbackToken,
    });
    if (!existing) {
        throw Object.assign(new Error('Bill parse job not found or token invalid.'), { status: 404 });
    }

    const now = nowIso();
    const extracted = status === BILL_PARSE_JOB_STATUS.COMPLETED
        ? mapExtractionToBillFields(payload.provider_response)
        : null;
    const merged = {
        status,
        request_id: payload.request_id || existing.request_id || null,
        provider_response: payload.provider_response || existing.provider_response || null,
        last_error: payload.last_error ?? null,
        last_error_detail: payload.last_error_detail ?? null,
        extracted: extracted || existing.extracted || null,
        completed_at: ['COMPLETED', 'FAILED'].includes(status) ? now : existing.completed_at || null,
        started_at: existing.started_at || now,
        updated_at: now,
    };
    const nextExecutionId = payload.execution_id || existing.execution_id || null;
    const update = { $set: merged };
    if (nextExecutionId) {
        merged.execution_id = nextExecutionId;
    } else if (Object.prototype.hasOwnProperty.call(existing, 'execution_id')) {
        update.$unset = { execution_id: '' };
    }
    await db.collection('bill_parse_jobs').updateOne(
        { id: jobId, callback_token: callbackToken },
        update,
    );
    return {
        id: existing.id,
        status: merged.status,
        execution_id: nextExecutionId,
        extracted: merged.extracted,
    };
}

export async function markBillParseJobAssigned(apartmentId, jobId, { documentId, documentIds, assignmentType, db: injected } = {}) {
    const existing = await getBillParseJob(apartmentId, jobId, { db: injected });
    if (!existing) throw notFound('Bill parse job not found.');
    const ids = Array.isArray(documentIds) && documentIds.length
        ? documentIds
        : (documentId ? [documentId] : []);
    return updateBillParseJob(jobId, {
        status: BILL_PARSE_JOB_STATUS.ASSIGNED,
        assigned_document_id: ids[0] || null,
        assigned_document_ids: ids,
        assignment_type: assignmentType || null,
        assigned_at: nowIso(),
    }, { db: injected });
}
