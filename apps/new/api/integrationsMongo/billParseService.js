/**
 * Bill/receipt AI-extraction submit service — Evolyx bill_reader workflow.
 * Mirrors passbookService: file goes to R2 first (durable uploads inbox), then the
 * workflow is submitted with webhook completion. If the execute response already
 * carries extracted data (sync workflow), the job completes immediately.
 */
import {
    requireEvolyxBillParseConfig,
    resolveEvolyxBillParseConfig,
} from './connectionsStore.js';
import {
    BILL_PARSE_JOB_STATUS,
    createBillParseJob,
    mapExtractionToBillFields,
    sanitizeBillParseJob,
    updateBillParseJob,
    validateBillParseFile,
} from './billParseJobsStore.js';
import { buildPassbookWebhookUrl, startEvolyxWorkflow, isPublicWebhookBase } from './evolyxWorkflow.js';
import {
    buildFinanceDocObjectKey,
    isR2Configured,
    r2GetObject,
    r2PutObject,
} from '../../../../packages/server/r2Storage.js';
function coerceWebhookStatus(payload) {
    const raw = String(
        payload?.status
        || payload?.executionStatus
        || payload?.state
        || payload?.result?.status
        || '',
    ).trim().toUpperCase();
    if (payload?.success === false || payload?.error) return BILL_PARSE_JOB_STATUS.FAILED;
    if (raw.includes('FAIL') || raw.includes('ERROR')) return BILL_PARSE_JOB_STATUS.FAILED;
    if (raw.includes('COMPLETE') || raw.includes('SUCCESS') || raw === 'DONE') return BILL_PARSE_JOB_STATUS.COMPLETED;
    if (raw.includes('PROCESS') || raw.includes('RUN')) return BILL_PARSE_JOB_STATUS.PROCESSING;
    return payload?.data ? BILL_PARSE_JOB_STATUS.COMPLETED : BILL_PARSE_JOB_STATUS.PROCESSING;
}

export { coerceWebhookStatus };

/**
 * Submit one bill/receipt file for AI extraction.
 * 1. Persist file to R2 (expenses folder) — the uploads inbox must survive sessions.
 * 2. Create the job row, submit to Evolyx with the webhook callback.
 * 3. Sync hedge: if the execute response already contains the extraction, finish now.
 */
export async function submitBillParse({ req, apartmentId, user, file: rawFile, requestId, db }) {
    const rid = requestId || `bp-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    let job = null;
    try {
        if (!isR2Configured()) {
            const err = new Error('Object storage is not configured (set R2_* environment variables).');
            err.status = 503;
            throw err;
        }
        const file = validateBillParseFile(rawFile);
        const config = requireEvolyxBillParseConfig(
            await resolveEvolyxBillParseConfig(apartmentId, { db }),
        );

        // Same key shape as the normal bill-attachment upload path (org segment = apartmentId).
        const r2Key = buildFinanceDocObjectKey({ orgName: apartmentId, kind: 'OUT', mimeOrExt: file.mimeType });
        await r2PutObject({
            key: r2Key,
            body: Buffer.from(file.base64, 'base64'),
            contentType: file.mimeType,
        });

        job = await createBillParseJob({
            apartmentId,
            userId: user?.id || null,
            config,
            requestId: rid,
            file,
            r2Key,
            db,
        });

        const { webhookUrl: billWebhookUrl, callbackBase, usedOverride } = buildPassbookWebhookUrl(req, {
            webhookBaseUrl: config.webhookBaseUrl,
            jobId: job.id,
            callbackToken: job.callback_token,
            webhookPath: 'api/bill-parse-webhook',
        });
        const webhookReachable = isPublicWebhookBase(callbackBase);

        // Synchronous execution — X-Async:false AND no webhook. Verified against
        // Evolyx: passing ANY webhook parameter (body or header) forces background
        // execution (HTTP 202) regardless of the async flag, so the webhook must
        // stay out of sync submissions entirely.
        const result = await startEvolyxWorkflow({
            files: [{ name: file.name, mimeType: file.mimeType, base64: file.base64 }],
            requestId: rid,
            config,
            asyncMode: false,
        });

        const localHint = !webhookReachable
            ? (usedOverride
                ? 'Waiting on Evolyx webhook — override URL is not publicly reachable.'
                : 'Waiting on Evolyx webhook — this API host is not publicly reachable (e.g. localhost). For local tests set Administration → Integrations → Webhook override URL to an https tunnel.')
            : null;

        // Sync mode — the execute response IS the final result. Whatever extraction
        // it carries (including a document_type=unknown verdict) completes the job
        // inline; there is no later webhook for sync executions.
        const inlineExtraction = mapExtractionToBillFields(result);
        const completedInline = inlineExtraction != null;

        // Sync mode means no webhook will ever arrive — a response without a
        // mappable extraction is a terminal failure, not a job worth waiting on.
        job = await updateBillParseJob(job.id, {
            status: completedInline ? BILL_PARSE_JOB_STATUS.COMPLETED : BILL_PARSE_JOB_STATUS.FAILED,
            execution_id: result.executionId || null,
            request_id: result.requestId || rid,
            started_at: new Date().toISOString(),
            completed_at: new Date().toISOString(),
            extracted: completedInline ? inlineExtraction : null,
            provider_response: result,
            webhook_callback_url: billWebhookUrl,
            webhook_public: webhookReachable,
            webhook_used_override: usedOverride,
            last_error: completedInline ? null : 'Extraction returned no readable result — use Retry extraction.',
        }, { db });

        return {
            __httpStatus: 202,
            success: true,
            status: job.status,
            job: sanitizeBillParseJob(job),
            requestId: result.requestId || rid,
            warning: localHint || undefined,
        };
    } catch (err) {
        if (job?.id) {
            try {
                await updateBillParseJob(job.id, {
                    status: BILL_PARSE_JOB_STATUS.FAILED,
                    completed_at: new Date().toISOString(),
                    last_error: err?.message || 'Bill parse failed.',
                    last_error_detail: err?.detail || null,
                }, { db });
            } catch {
                // best effort
            }
        }
        throw err;
    }
}

/**
 * Retry extraction for a failed/stuck job — the file is already in R2, so we
 * re-read it and resubmit synchronously. No new upload needed.
 */
export async function retryBillParse({ apartmentId, job, db }) {
    if (!job.r2_key) {
        const err = new Error('Job has no stored file to retry.');
        err.status = 400;
        throw err;
    }
    const rid = `bp-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    try {
        const config = requireEvolyxBillParseConfig(
            await resolveEvolyxBillParseConfig(apartmentId, { db }),
        );
        const obj = await r2GetObject(job.r2_key);
        const result = await startEvolyxWorkflow({
            files: [{
                name: job.file_name,
                mimeType: job.file_mime || obj.contentType,
                base64: obj.body.toString('base64'),
            }],
            requestId: rid,
            config,
            asyncMode: false,
        });
        const inlineExtraction = mapExtractionToBillFields(result);
        const updated = await updateBillParseJob(job.id, {
            status: inlineExtraction ? BILL_PARSE_JOB_STATUS.COMPLETED : BILL_PARSE_JOB_STATUS.FAILED,
            execution_id: result.executionId || null,
            request_id: result.requestId || rid,
            started_at: new Date().toISOString(),
            completed_at: new Date().toISOString(),
            extracted: inlineExtraction || null,
            provider_response: result,
            last_error: inlineExtraction ? null : 'Extraction returned no readable result — try again or file manually.',
            last_error_detail: null,
        }, { db });
        return { success: true, status: updated.status, job: sanitizeBillParseJob(updated) };
    } catch (err) {
        try {
            await updateBillParseJob(job.id, {
                status: BILL_PARSE_JOB_STATUS.FAILED,
                completed_at: new Date().toISOString(),
                last_error: err?.message || 'Retry failed.',
                last_error_detail: err?.detail || null,
            }, { db });
        } catch {
            // best effort
        }
        throw err;
    }
}
