/**
 * Public Evolyx webhook for bill/receipt extraction jobs — Mongo-backed (token + job_id).
 * Mirrors passbook-webhook; the extraction payload is normalized into bill fields.
 */
import { getMongoDb } from '../../../packages/server/mongoClient.js';
import {
    completeBillParseJobByWebhook,
} from './integrationsMongo/billParseJobsStore.js';
import { coerceWebhookStatus } from './integrationsMongo/billParseService.js';
import { BILL_PARSE_JOB_STATUS } from './integrationsMongo/billParseJobsStore.js';

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const url = new URL(req.url, 'http://localhost');
    const jobId = req.query?.job_id || url.searchParams.get('job_id');
    const token = req.query?.token || url.searchParams.get('token');
    if (!jobId || !token) {
        return res.status(400).json({ error: 'Missing job_id or token.' });
    }

    const payload = req.body || {};
    const status = coerceWebhookStatus(payload);

    try {
        const db = await getMongoDb();
        const result = await completeBillParseJobByWebhook({
            jobId,
            callbackToken: token,
            payload: {
                status,
                execution_id: payload.executionId || payload.execution_id || null,
                request_id: payload.requestId || payload.request_id || null,
                provider_response: payload,
                last_error: status === BILL_PARSE_JOB_STATUS.FAILED
                    ? (payload.error || payload.message || 'Bill extraction workflow failed.')
                    : null,
                last_error_detail: status === BILL_PARSE_JOB_STATUS.FAILED
                    ? (payload.detail || payload.errorDetail || null)
                    : null,
            },
            db,
        });
        return res.status(200).json({ ok: true, result });
    } catch (err) {
        console.error('[bill-parse-webhook] failure', {
            jobId,
            status,
            error: err?.message || 'Webhook update failed.',
            stack: err?.stack || null,
        });
        return res.status(err.status || 500).json({ error: err.message || 'Webhook update failed.' });
    }
}
