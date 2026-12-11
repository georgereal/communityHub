import { integrationsHandler } from '../../http.js';
import { INTEGRATIONS_EDIT_PERMS } from '../../permissions.js';
import { retryBillParse, submitBillParse } from '../../billParseService.js';
import {
    BILL_PARSE_JOB_STATUS,
    getBillParseJob,
    listBillParseJobs,
    markBillParseJobAssigned,
    sanitizeBillParseJob,
    updateBillParseJob,
} from '../../billParseJobsStore.js';
import { badRequest } from '../../errors.js';
import { executeMutation } from '../../../financeMongo/index.js';
import {
    isAllowedFinanceDocObjectKey,
    r2DeleteObject,
    isR2Configured,
} from '../../../../../../packages/server/r2Storage.js';

const nowIso = () => new Date().toISOString();

function jobOr404(job) {
    if (!job) {
        const err = new Error('Bill parse job not found.');
        err.status = 404;
        throw err;
    }
    return job;
}

function attachmentEntryForJob(job) {
    return {
        key: job.r2_key,
        contentType: job.file_mime || 'application/octet-stream',
        originalName: String(job.file_name || '').slice(0, 512),
        bytes: Number(job.file_bytes) || 0,
        uploadedAt: nowIso(),
        purpose: 'bill',
    };
}

/** Append the job's stored file to an existing bill voucher's attachments. */
async function assignToExistingBill({ db, apartmentId, job, documentId, documentIds }) {
    // One uploaded file can legitimately belong to several bill entries (e.g. a
    // combined invoice) — accept a list and attach the file to each.
    const ids = [...new Set(
        (Array.isArray(documentIds) && documentIds.length ? documentIds : [documentId])
            .map((v) => String(v || '').trim())
            .filter(Boolean),
    )];
    if (!ids.length) throw badRequest('document_ids is required.');
    const vouchers = await db.collection('vouchers')
        .find({ _id: { $in: ids }, apartment_id: apartmentId })
        .toArray();
    if (vouchers.length !== ids.length) {
        const err = new Error('One or more bills were not found for this apartment.');
        err.status = 404;
        throw err;
    }
    const entry = attachmentEntryForJob(job);
    for (const voucher of vouchers) {
        const existingKeys = new Set(
            (voucher.attachment_urls || []).map((a) => (a && typeof a === 'object' ? a.key : String(a || ''))),
        );
        if (!existingKeys.has(entry.key)) {
            await db.collection('vouchers').updateOne(
                { _id: voucher._id, apartment_id: apartmentId },
                { $push: { attachment_urls: entry }, $set: { updated_at: nowIso() } },
            );
        }
    }
    // Re-assignment: detach the file from bills it was previously linked to that
    // are no longer in the selection.
    const previousIds = Array.isArray(job.assigned_document_ids) && job.assigned_document_ids.length
        ? job.assigned_document_ids
        : (job.assigned_document_id ? [job.assigned_document_id] : []);
    const removedIds = previousIds.filter((prev) => !ids.includes(prev));
    for (const prevId of removedIds) {
        await db.collection('vouchers').updateOne(
            { _id: prevId, apartment_id: apartmentId },
            { $pull: { attachment_urls: { key: entry.key } }, $set: { updated_at: nowIso() } },
        );
    }
    await markBillParseJobAssigned(apartmentId, job.id, {
        documentIds: ids,
        assignmentType: 'linked',
        db,
    });
    return { ok: true, attached_to: ids, job: sanitizeBillParseJob(await getBillParseJob(apartmentId, job.id, { db })) };
}

/** Create a new bill voucher from the extracted metadata (+ user overrides) via the standard save path. */
async function createBillFromJob({ db, apartmentId, user, job, body }) {
    const x = job.extracted || {};
    if (!(x.amount > 0) && !(Number(body.amount) > 0)) {
        throw badRequest('No amount extracted — pass an amount override to create the bill.');
    }
    const descriptionParts = [];
    if (body.description || x.description) descriptionParts.push(body.description || x.description);
    const invoiceNo = body.vendor_invoice ?? x.invoice_number;
    if (invoiceNo) descriptionParts.push(`Inv ${invoiceNo}`);
    const result = await executeMutation('saveFinanceDocument', {
        db,
        apartmentId,
        user,
        body: {
            apartment_id: apartmentId,
            document: {
                kind: 'OUT',
                doc_date: body.doc_date || x.doc_date || nowIso().slice(0, 10),
                amount: Number(body.amount) > 0 ? Number(body.amount) : x.amount,
                cat: body.cat || x.cat || 'Other',
                vendor_name: body.vendor_name || x.vendor_name || null,
                description: descriptionParts.join(' · ') || null,
                sub_category: body.sub_category || null,
                notes: body.notes ?? x.notes ?? null,
                tax_percent: body.tax_percent ?? x.tax_percent ?? null,
                tax_amount: body.tax_amount ?? x.tax_amount ?? null,
                taxable_amount: body.taxable_amount ?? null,
                source: 'ai-upload',
                status: body.status || 'unpaid',
            },
            keepAttachments: [attachmentEntryForJob(job)],
            newAttachmentFiles: [],
            removeAttachments: [],
        },
    });
    const document = result?.document || null;
    if (document?.id) {
        await markBillParseJobAssigned(apartmentId, job.id, {
            documentId: document.id,
            assignmentType: 'created',
            db,
        });
    }
    return {
        ok: true,
        document,
        config: result?.config || null,
        job: sanitizeBillParseJob(await getBillParseJob(apartmentId, job.id, { db })),
    };
}

/** Persist user edits to the extracted metadata (pre-filing corrections). */
async function updateJobExtraction({ apartmentId, job, body, db }) {
    if (String(job.status).toUpperCase() === 'ASSIGNED') {
        throw badRequest('This upload is already filed — edit the bill instead.');
    }
    const allowed = ['vendor_name', 'amount', 'doc_date', 'invoice_number', 'tax_amount', 'tax_percent', 'description', 'notes', 'cat'];
    const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
    const merged = { ...(job.extracted || {}) };
    for (const key of allowed) {
        if (Object.prototype.hasOwnProperty.call(fields, key)) {
            merged[key] = fields[key] === '' ? null : fields[key];
        }
    }
    if (!merged.document_type) merged.document_type = 'invoice';
    delete merged.unsupported;
    const updated = await updateBillParseJob(job.id, { extracted: merged }, { db });
    return { ok: true, job: sanitizeBillParseJob(updated) };
}

export const handle = integrationsHandler({
    perms: INTEGRATIONS_EDIT_PERMS,
    op: 'billparse.jobs',
    collection: 'bill_parse_jobs',
    run: async ({ req, method, body, apartmentId, user, id, db }) => {
        if (method === 'GET') {
            if (id) {
                return { job: sanitizeBillParseJob(jobOr404(await getBillParseJob(apartmentId, id, { db }))) };
            }
            const jobs = await listBillParseJobs(apartmentId, 50, { db });
            // Enrich filed jobs with where they were filed — the inbox tray shows
            // the target bill(s) without a second round trip.
            const assignedIds = [...new Set(
                jobs.flatMap((j) => (Array.isArray(j.assigned_document_ids) && j.assigned_document_ids.length
                    ? j.assigned_document_ids
                    : (j.assigned_document_id ? [j.assigned_document_id] : []))),
            )];
            if (assignedIds.length) {
                const vouchers = await db.collection('vouchers')
                    .find({ _id: { $in: assignedIds }, apartment_id: apartmentId })
                    .project({ vendor_name: 1, amount: 1, doc_date: 1, cat: 1 })
                    .toArray();
                const byId = new Map(vouchers.map((v) => [String(v._id), v]));
                for (const j of jobs) {
                    const ids = Array.isArray(j.assigned_document_ids) && j.assigned_document_ids.length
                        ? j.assigned_document_ids
                        : (j.assigned_document_id ? [j.assigned_document_id] : []);
                    const summaries = ids
                        .map((id) => byId.get(String(id)))
                        .filter(Boolean)
                        .map((v) => ({
                            id: String(v._id),
                            vendor_name: v.vendor_name || null,
                            amount: v.amount ?? null,
                            doc_date: v.doc_date || null,
                            cat: v.cat || null,
                        }));
                    if (summaries.length) j.assigned_bills = summaries;
                }
            }
            return { jobs };
        }

        if (method === 'POST' && !id) {
            const file = body.file || (Array.isArray(body.files) ? body.files[0] : null);
            if (!file) throw badRequest('file is required.');
            return submitBillParse({
                req,
                apartmentId,
                user,
                file,
                requestId: body.requestId || body.request_id,
                db,
            });
        }

        if (method === 'POST' && id) {
            const job = jobOr404(await getBillParseJob(apartmentId, id, { db }));
            const action = String(body.action || '').trim();
            if (action !== 'update' && (!job.r2_key || !isAllowedFinanceDocObjectKey(job.r2_key))) {
                throw badRequest('Job has no stored file to attach.');
            }
            if (action === 'assign') {
                return assignToExistingBill({ db, apartmentId, job, documentId: body.document_id, documentIds: body.document_ids });
            }
            if (action === 'create') {
                return createBillFromJob({ db, apartmentId, user, job, body });
            }
            if (action === 'retry') {
                return retryBillParse({ apartmentId, job, db });
            }
            if (action === 'update') {
                return updateJobExtraction({ apartmentId, job, body, db });
            }
            throw badRequest('Unknown action — use assign, create, retry or update.');
        }

        if (method === 'DELETE' && id) {
            const job = jobOr404(await getBillParseJob(apartmentId, id, { db }));
            // Remove the stored file only when no voucher references it.
            if (job.r2_key && isR2Configured()) {
                const refs = await db.collection('vouchers').countDocuments({
                    apartment_id: apartmentId,
                    'attachment_urls.key': job.r2_key,
                });
                if (!refs) {
                    try { await r2DeleteObject(job.r2_key); } catch { /* best effort */ }
                }
            }
            await db.collection('bill_parse_jobs').deleteOne({ id: job.id, apartment_id: apartmentId });
            return { ok: true, deleted: id };
        }

        throw Object.assign(new Error('Method not allowed'), { status: 405 });
    },
});
