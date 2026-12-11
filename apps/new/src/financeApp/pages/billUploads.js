/**
 * Finance MPA — AI bill uploads (temp).
 * Upload bill/receipt files → synchronous Evolyx extraction in the upload
 * response → file them as new bills or attach to existing ones.
 * Cards paint optimistically the moment files are dropped; there is no polling.
 */
import fragmentHtml from '../html/bill-uploads.html?raw';

function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const fmtMoney = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return `₹${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const fmtDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return esc(iso);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};

const state = {
    jobs: [],
    pending: [], // optimistic in-flight uploads, painted before any server response
    bills: null, // lazily loaded vouchers for the assign picker
    showFiled: false,
    expandedJobIds: new Set(),
    attach: { jobId: null, r2Key: null, selectedIds: new Set(), search: '' },
    uploadQueue: [],
    uploadInFlight: 0,
    expandedFiledIds: new Set(),
};

const ACTIVE_STATUSES = new Set(['INITIALIZED', 'SUBMITTED', 'PROCESSING']);

async function api(path, opts = {}) {
    const { financeNewFetch } = await import('../../financeNew/api.js');
    return financeNewFetch(path, opts);
}

async function refreshJobs() {
    try {
        const json = await api('/api/integrations/billparse/jobs');
        state.jobs = Array.isArray(json.jobs) ? json.jobs : [];
        renderList();
    } catch (err) {
        console.error('[bill-uploads] refresh failed', err);
    }
}

function mimeForFile(file) {
    if (file.type) return file.type;
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    return {
        pdf: 'application/pdf',
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
        webp: 'image/webp', gif: 'image/gif',
    }[ext] || 'application/octet-stream';
}

function fileToBase64Payload(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
        reader.onload = () => {
            const result = String(reader.result || '');
            const base64 = result.includes(',') ? result.split(',')[1] : result;
            resolve({ name: file.name, mimeType: mimeForFile(file), base64 });
        };
        reader.readAsDataURL(file);
    });
}

function uploadFiles(files) {
    const okType = (f) => {
        if (!f) return false;
        if (f.type.startsWith('image/') || f.type === 'application/pdf') return true;
        // Some pickers report an empty MIME — fall back to the extension.
        return /\.(pdf|jpe?g|png|webp|gif)$/i.test(f.name || '');
    };
    const list = [...(files || [])].filter(okType);
    if (!list.length) return;

    // Paint a card for every file immediately — the API round trip (including the
    // synchronous AI extraction) can take several seconds and must not block the UI.
    for (const file of list) {
        const entry = {
            pendingId: `p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            file, // kept so failed uploads can be retried without re-picking
            file_name: file.name,
            file_mime: mimeForFile(file),
            previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
            error: null,
            queued: true,
        };
        state.pending.unshift(entry);
        state.uploadQueue.push(entry);
    }
    renderList();
    pumpUploadQueue();
}

// Bulk uploads are rate-limited upstream — run at most a few concurrently and
// stagger new starts so a batch of 20 doesn't hit Evolyx as a burst of 20.
const UPLOAD_CONCURRENCY = 4;
const UPLOAD_STAGGER_MS = 700;

function pumpUploadQueue() {
    while (state.uploadInFlight < UPLOAD_CONCURRENCY && state.uploadQueue.length) {
        const entry = state.uploadQueue.shift();
        state.uploadInFlight += 1;
        entry.queued = false;
        runUpload(entry.file, entry)
            .catch(() => { /* error already captured on the entry */ })
            .finally(() => {
                state.uploadInFlight -= 1;
                setTimeout(pumpUploadQueue, UPLOAD_STAGGER_MS);
            });
    }
    renderList();
}

async function runUpload(file, entry) {
    entry.error = null;
    renderList();
    try {
        const payload = await fileToBase64Payload(file);
        const json = await api('/api/integrations/billparse/jobs', { method: 'POST', body: { file: payload } });
        state.pending = state.pending.filter((p) => p !== entry);
        if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
        if (json?.job) {
            state.jobs = [json.job, ...state.jobs.filter((j) => j.id !== json.job.id)];
        } else {
            await refreshJobs();
            return;
        }
    } catch (err) {
        entry.error = err?.message || `Upload failed for ${file.name}`;
    }
    renderList();
}

function dismissPending(entry) {
    state.pending = state.pending.filter((p) => p !== entry);
    if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
    renderList();
}

async function signedUrlFor(key) {
    try {
        const res = await fetch('/api/storage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ action: 'createSignedUrl', path: key, expiresIn: 300 }),
        });
        if (!res.ok) return null;
        const json = await res.json().catch(() => ({}));
        return json.signedUrl || json.url || null;
    } catch {
        return null;
    }
}

function statusChip(job) {
    const s = String(job.status || '').toUpperCase();
    const map = {
        INITIALIZED: ['#64748b', 'Queued'],
        SUBMITTED: ['#2563eb', 'Reading…'],
        PROCESSING: ['#2563eb', 'Reading…'],
        COMPLETED: ['#047857', 'Extracted'],
        FAILED: ['#b91c1c', 'Failed'],
        ASSIGNED: ['#6d28d9', 'Filed'],
    };
    const [color, label] = map[s] || ['#64748b', s];
    const spin = ACTIVE_STATUSES.has(s) ? '<i class="fa-solid fa-circle-notch fa-spin" style="margin-right:4px;" aria-hidden="true"></i>' : '';
    return `<span class="fn-bu-chip" style="--chip-color:${color};">${spin}${esc(label)}</span>`;
}

function extractionGrid(job) {
    const x = job.extracted;
    if (!x) {
        if (String(job.status).toUpperCase() === 'FAILED') {
            return `<p class="fn-bu-error">${esc(job.last_error || 'Extraction failed.')}</p>`;
        }
        return '<p class="fn-bu-waiting">Waiting for AI extraction…</p>';
    }
    const conf = x.ocr_confidence ? `<span class="fn-bu-conf fn-bu-conf--${esc(String(x.ocr_confidence).toLowerCase())}">${esc(x.ocr_confidence)}</span>` : '';
    const unsupported = x.unsupported || x.document_type === 'unknown';
    const categories = [...new Set((state.bills || []).map((b) => b.cat).filter(Boolean))].sort();
    const field = (key, label, type = 'text', extra = '') => `
      <label class="fn-bu-field">
        <span>${label}</span>
        <input type="${type}" data-extract-field="${key}" value="${esc(x[key] ?? '')}" ${extra} />
      </label>`;
    return `
    ${unsupported ? '<p class="fn-bu-error" style="margin-bottom:0.4rem;">Not recognized as a bill — fill in the details manually, then file it.</p>' : ''}
    <div class="fn-bu-editgrid" data-job-edit="${esc(job.id)}">
      ${field('vendor_name', 'Vendor')}
      ${field('amount', 'Amount (incl. tax)', 'number', 'step="0.01" min="0"')}
      ${field('doc_date', 'Bill date', 'date')}
      ${field('invoice_number', 'Invoice #')}
      ${field('tax_amount', 'Tax amount', 'number', 'step="0.01" min="0"')}
      ${field('tax_percent', 'Tax %', 'number', 'step="0.01" min="0"')}
      <label class="fn-bu-field">
        <span>Category</span>
        <input type="text" data-extract-field="cat" value="${esc(x.cat || '')}" list="fn-bu-cat-list" placeholder="Other" />
      </label>
      <label class="fn-bu-field fn-bu-field--wide">
        <span>Description</span>
        <input type="text" data-extract-field="description" value="${esc(x.description || '')}" />
      </label>
      <label class="fn-bu-field fn-bu-field--wide">
        <span>Notes (internal)</span>
        <input type="text" data-extract-field="notes" value="${esc(x.notes || '')}" placeholder="Optional — saved on the bill, not shown to vendors" />
      </label>
      <datalist id="fn-bu-cat-list">${categories.map((c) => `<option value="${esc(c)}"></option>`).join('')}</datalist>
      <div class="fn-bu-editgrid__foot">
        ${conf ? `<span class="fn-bu-dim">AI confidence: ${conf}</span>` : '<span></span>'}
        <button type="button" class="btn btn-outline btn--small" data-act="save-extract">
          <i class="fa-solid fa-check" aria-hidden="true"></i> Save details
        </button>
      </div>
    </div>`;
}

function collectExtractionEdits(card) {
    const fields = {};
    card.querySelectorAll('[data-extract-field]').forEach((input) => {
        const key = input.dataset.extractField;
        let value = input.value.trim();
        if (['amount', 'tax_amount', 'tax_percent'].includes(key)) {
            value = value === '' ? null : Number(value);
            if (value != null && !Number.isFinite(value)) value = null;
        }
        fields[key] = value === '' ? null : value;
    });
    return fields;
}

/** Open the shared receipt viewer for an R2 object key. */
async function openFileViewer(r2Key) {
    if (!r2Key) return;
    try {
        await import('../../financeNew/finances.js');
        if (typeof window.viewAttachmentGallery === 'function') {
            window.viewAttachmentGallery([r2Key], 0);
        }
    } catch (err) {
        console.error('[bill-uploads] viewer failed', err);
    }
}

const thumbUrlCache = new Map(); // r2Key → { url, expiresAt }

async function cachedSignedUrl(key) {
    const hit = thumbUrlCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.url;
    const url = await signedUrlFor(key);
    if (url) thumbUrlCache.set(key, { url, expiresAt: Date.now() + 240 * 1000 });
    return url;
}

async function renderThumb(cardEl, job) {
    const host = cardEl.querySelector('.fn-bu-thumb');
    if (!host || !job.r2_key) return;
    if (host.dataset.r2Key === job.r2_key && host.childElementCount) return;
    const url = await cachedSignedUrl(job.r2_key);
    if (!url) return;
    host.dataset.r2Key = job.r2_key;
    if (String(job.file_mime) === 'application/pdf') {
        host.innerHTML = `<button type="button" class="fn-bu-thumb__pdf fn-bu-thumb__btn" title="Open file preview"><i class="fa-solid fa-file-pdf" aria-hidden="true"></i><span>PDF</span></button>`;
    } else {
        host.innerHTML = `<button type="button" class="fn-bu-thumb__btn" title="Open file preview"><img src="${esc(url)}" alt="" loading="lazy" /></button>`;
    }
    host.querySelector('.fn-bu-thumb__btn')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void openFileViewer(job.r2_key);
    });
}

function billLabel(b) {
    const bits = [
        fmtDate(b.doc_date),
        b.vendor_name || '(no vendor)',
        fmtMoney(b.amount),
    ];
    if (b.cat) bits.push(`· ${b.cat}`);
    return bits.join('  ');
}

async function ensureBillsLoaded(force = false) {
    if (state.bills && !force) return state.bills;
    const json = await api('/api/finance/vouchers', { query: { limit: 200, offset: 0 } });
    const rows = json.vouchers || json.rows || json.documents || [];
    state.bills = rows;
    return rows;
}

/* ---- Attach-to-existing-bill modal (table picker) ---- */

function attachModal() {
    return document.getElementById('fn-bu-attach-modal');
}

function closeAttachModal() {
    attachModal()?.classList.remove('active');
    state.attach = { jobId: null, r2Key: null, selectedIds: new Set(), search: '' };
}

function renderAttachRows() {
    const tbody = document.getElementById('fn-bu-attach-rows');
    const none = document.getElementById('fn-bu-attach-none');
    if (!tbody) return;
    const q = state.attach.search.trim().toLowerCase();
    const bills = (state.bills || [])
        .filter((b) => {
            if (!q) return true;
            return [b.vendor_name, b.description, b.cat, String(b.amount ?? ''), b.doc_date]
                .filter((v) => v != null)
                .join(' ')
                .toLowerCase()
                .includes(q);
        })
        .slice(0, 100);
    if (none) none.hidden = bills.length > 0;
    const attachmentKeys = (b) => new Set(
        (Array.isArray(b.attachment_urls) ? b.attachment_urls : [])
            .map((a) => (a && typeof a === 'object' ? a.key : String(a || '')))
            .filter(Boolean),
    );
    tbody.innerHTML = bills.map((b) => {
        const id = b.id || b._id;
        const selected = state.attach.selectedIds.has(id);
        const alreadyAttached = Boolean(state.attach.r2Key) && attachmentKeys(b).has(state.attach.r2Key);
        const status = String(b.status || '').toLowerCase();
        const statusLabel = status === 'paid' || status === 'linked' ? 'Paid' : status === 'void' ? 'Void' : 'Unpaid';
        return `<tr class="fn-bu-attach-row${selected ? ' fn-bu-attach-row--selected' : ''}" data-doc-id="${esc(id)}" tabindex="0">
          <td style="white-space:nowrap;">${fmtDate(b.doc_date)}</td>
          <td class="fn-bu-attach-row__vendor">${esc(b.vendor_name || '—')}${alreadyAttached ? ' <span class="fn-bu-attached-chip" title="This file is already attached to this bill"><i class="fa-solid fa-paperclip" aria-hidden="true"></i> file attached</span>' : ''}</td>
          <td class="fn-bu-attach-row__desc">${esc(b.description || '—')}</td>
          <td>${esc(b.cat || '—')}</td>
          <td style="text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;">${fmtMoney(b.amount)}</td>
          <td><span class="fn-bu-attach-status fn-bu-attach-status--${esc(statusLabel.toLowerCase())}">${statusLabel}</span></td>
        </tr>`;
    }).join('');
    tbody.querySelectorAll('[data-doc-id]').forEach((row) => {
        const select = () => {
            const id = row.dataset.docId;
            if (state.attach.selectedIds.has(id)) state.attach.selectedIds.delete(id);
            else state.attach.selectedIds.add(id);
            renderAttachRows();
            syncAttachFooter();
        };
        row.addEventListener('click', select);
        row.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                select();
            }
        });
    });
}

function syncAttachFooter() {
    const confirmBtn = document.getElementById('fn-bu-attach-confirm');
    const label = document.getElementById('fn-bu-attach-selected');
    const count = state.attach.selectedIds.size;
    if (confirmBtn) {
        confirmBtn.disabled = count === 0;
        confirmBtn.innerHTML = `<i class="fa-solid fa-link" aria-hidden="true"></i> Attach file${count > 1 ? ` to ${count} bills` : ''}`;
    }
    if (label) {
        label.textContent = count === 1
            ? billLabel((state.bills || []).find((b) => state.attach.selectedIds.has(b.id || b._id)) || {})
            : count > 1 ? `${count} bills selected` : '';
    }
}

async function openAttachModal(job) {
    const modal = attachModal();
    if (!modal) return;
    const priorIds = Array.isArray(job.assigned_document_ids) && job.assigned_document_ids.length
        ? job.assigned_document_ids
        : (job.assigned_document_id ? [job.assigned_document_id] : []);
    state.attach = { jobId: job.id, r2Key: job.r2_key || null, selectedIds: new Set(priorIds), search: '' };
    const desc = document.getElementById('fn-bu-attach-desc');
    if (desc) desc.textContent = `Attach "${job.file_name}" to one of your existing bills.`;
    // Show the extraction facts in the modal itself — picking the right bill means
    // comparing vendor/amount/date, and nobody should have to close the modal to check.
    const ctx = document.getElementById('fn-bu-attach-context');
    if (ctx) {
        const x = job.extracted || {};
        const parts = [];
        if (x.vendor_name) parts.push(`<span class="fn-bu-attach-context__vendor">${esc(x.vendor_name)}</span>`);
        if (x.amount != null) parts.push(`<span class="fn-bu-attach-context__amount">${fmtMoney(x.amount)}</span>`);
        if (x.doc_date) parts.push(`<span>${fmtDate(x.doc_date)}</span>`);
        if (x.invoice_number) parts.push(`<span class="fn-bu-dim">Inv ${esc(x.invoice_number)}</span>`);
        if (parts.length) {
            ctx.innerHTML = `<span class="fn-bu-attach-context__label">Extracted</span> ${parts.join('<span class="fn-bu-dim">·</span>')}`;
            ctx.hidden = false;
        } else {
            ctx.hidden = true;
        }
    }
    modal.classList.add('active');
    try {
        await ensureBillsLoaded();
    } catch (err) {
        closeAttachModal();
        alert(err?.message || 'Could not load bills.');
        return;
    }
    renderAttachRows();
    syncAttachFooter();
    const search = document.getElementById('fn-bu-attach-search');
    if (search) {
        search.value = '';
        setTimeout(() => search.focus(), 30);
    }
}

function wireAttachModal() {
    const modal = attachModal();
    if (!modal) return;
    // Hoist to <body> — inside the finance shell, ancestor transforms/overflow break
    // position:fixed centering and trap the scrollbar, pinning the modal to the side.
    if (modal.parentElement !== document.body) document.body.appendChild(modal);
    document.getElementById('fn-bu-attach-close')?.addEventListener('click', closeAttachModal);
    modal.addEventListener('click', (ev) => {
        if (ev.target === modal) closeAttachModal();
    });
    document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && modal.classList.contains('active')) {
            ev.stopPropagation();
            closeAttachModal();
        }
    }, true);
    document.getElementById('fn-bu-attach-search')?.addEventListener('input', (ev) => {
        state.attach.search = ev.target.value;
        renderAttachRows();
    });
    document.getElementById('fn-bu-attach-confirm')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const { jobId, selectedIds } = state.attach;
        if (!jobId || !selectedIds.size) return;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Attaching…';
        try {
            await api(`/api/integrations/billparse/jobs/${encodeURIComponent(jobId)}`, {
                method: 'POST',
                body: { action: 'assign', document_ids: [...selectedIds] },
            });
            closeAttachModal();
            await refreshJobs();
        } catch (err) {
            alert(err?.message || 'Could not attach to bill.');
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-link" aria-hidden="true"></i> Attach file';
        }
    });
}

function renderList() {
    const host = document.getElementById('fn-bu-list');
    const empty = document.getElementById('fn-bu-empty');
    if (!host) return;
    // Workarea semantics: cards are work items. Once filed (create/attach) they
    // move off the workarea into the collapsible filed tray below.
    const isFiled = (j) => String(j.status || '').toUpperCase() === 'ASSIGNED';
    const jobs = state.jobs.filter((j) => !isFiled(j));
    const filedJobs = state.jobs.filter(isFiled);
    const total = jobs.length + state.pending.length;
    if (empty) empty.hidden = total > 0;
    const meta = document.getElementById('fn-bu-meta');
    if (meta) {
        const bits = [];
        if (total) bits.push(`${total} to file`);
        if (filedJobs.length) bits.push(`${filedJobs.length} filed`);
        meta.textContent = bits.join(' · ');
    }
    host.innerHTML = '';
    for (const entry of state.pending) {
        const card = document.createElement('article');
        card.className = 'fn-bu-card';
        const thumbInner = entry.previewUrl
            ? `<img src="${esc(entry.previewUrl)}" alt="" />`
            : '<i class="fa-solid fa-file-pdf" aria-hidden="true" style="font-size:1.6rem;color:#94a3b8;"></i>';
        card.innerHTML = `
          <div class="fn-bu-thumb" aria-hidden="true">${thumbInner}</div>
          <div class="fn-bu-card__body">
            <div class="fn-bu-card__head">
              <span class="fn-bu-card__name" title="${esc(entry.file_name)}">${esc(entry.file_name)}</span>
              ${entry.error
                ? '<span class="fn-bu-chip" style="--chip-color:#b91c1c;">Upload failed</span>'
                : entry.queued
                    ? '<span class="fn-bu-chip" style="--chip-color:#64748b;">Queued…</span>'
                    : '<span class="fn-bu-chip" style="--chip-color:#2563eb;"><i class="fa-solid fa-circle-notch fa-spin" style="margin-right:4px;" aria-hidden="true"></i>Reading…</span>'}
            </div>
            ${entry.error
                ? `<p class="fn-bu-error">${esc(entry.error)}</p>`
                : entry.queued
                    ? '<p class="fn-bu-waiting">Waiting its turn — uploads run a few at a time…</p>'
                    : '<p class="fn-bu-waiting">Uploading — AI reads the bill as part of the upload…</p>'}
            ${entry.error ? `<div class="fn-bu-card__actions">
                <button type="button" class="btn btn-primary btn--small" data-act="retry"><i class="fa-solid fa-rotate-right" aria-hidden="true"></i> Try again</button>
                <button type="button" class="btn btn-outline btn--small fn-bu-danger" data-act="dismiss"><i class="fa-solid fa-xmark" aria-hidden="true"></i> Dismiss</button>
              </div>` : ''}
          </div>`;
        card.querySelector('[data-act="dismiss"]')?.addEventListener('click', () => dismissPending(entry));
        card.querySelector('[data-act="retry"]')?.addEventListener('click', () => void runUpload(entry.file, entry));
        host.appendChild(card);
    }
    if (jobs.length || state.pending.length) {
        const label = document.createElement('p');
        label.className = 'fn-bu-section-label';
        label.textContent = `Workarea — ${jobs.length + state.pending.length} to file`;
        host.appendChild(label);
    }
    for (const job of jobs) {
        const card = document.createElement('article');
        card.className = 'fn-bu-card';
        const status = String(job.status || '').toUpperCase();
        const done = status === 'COMPLETED';
        const filed = status === 'ASSIGNED';
        const expanded = state.expandedJobIds.has(job.id);
        const x = job.extracted || {};
        const hasFacts = done && !x.unsupported && x.document_type !== 'unknown'
            && (x.vendor_name || x.amount != null || x.doc_date);
        card.innerHTML = `
          <div class="fn-bu-thumb" aria-hidden="true"></div>
          <div class="fn-bu-card__body">
            <div class="fn-bu-card__head">
              <span class="fn-bu-card__name" title="${esc(job.file_name)}">${esc(job.file_name)}</span>
              ${statusChip(job)}
              <button type="button" class="fn-bu-expand" data-act="expand" title="${expanded ? 'Hide details' : 'Show details'}" aria-expanded="${expanded}">
                <i class="fa-solid ${expanded ? 'fa-chevron-up' : 'fa-chevron-down'}" aria-hidden="true"></i>
              </button>
            </div>
            ${hasFacts ? `
            <div class="fn-bu-card__facts">
              ${x.vendor_name ? `<span class="fn-bu-fact-vendor">${esc(x.vendor_name)}</span>` : ''}
              ${x.amount != null ? `<span class="fn-bu-fact-amount">${fmtMoney(x.amount)}</span>` : ''}
              ${x.doc_date ? `<span class="fn-bu-fact-date">${fmtDate(x.doc_date)}</span>` : ''}
            </div>` : ''}
            <div class="fn-bu-card__details" ${expanded ? '' : 'hidden'}>
              ${extractionGrid(job)}
            </div>
            ${filed ? `<p class="fn-bu-filed"><i class="fa-solid fa-circle-check" aria-hidden="true"></i> Filed ${job.assignment_type === 'created' ? 'as a new bill' : 'onto an existing bill'} — <a href="/finance/docs.html">open Bills &amp; receipts</a></p>` : ''}
            <div class="fn-bu-card__actions">
              ${!filed && status === 'FAILED' ? `
                <button type="button" class="btn btn-primary btn--small" data-act="retry-extract" title="Re-run AI extraction on the stored file">
                  <i class="fa-solid fa-rotate-right" aria-hidden="true"></i> Retry extraction
                </button>
              ` : ''}
              ${!filed ? `
                <button type="button" class="btn btn-primary btn--small" data-act="create" ${done ? '' : 'disabled'} title="${done ? 'Create a new bill from the extracted data' : 'Available once extraction completes'}">
                  <i class="fa-solid fa-file-circle-plus" aria-hidden="true"></i> Create bill
                </button>
                <button type="button" class="btn btn-outline btn--small" data-act="assign">
                  <i class="fa-solid fa-link" aria-hidden="true"></i> Attach
                </button>
              ` : ''}
              <button type="button" class="btn btn-outline btn--small fn-bu-danger" data-act="delete" title="Remove this upload">
                <i class="fa-solid fa-trash" aria-hidden="true"></i>
              </button>
              <span class="fn-bu-uploaded">uploaded ${fmtDate(job.created_at)}</span>
            </div>
          </div>`;
        wireCard(card, job);
        host.appendChild(card);
        void renderThumb(card, job);
    }
    renderFiledTray(host, filedJobs);
}

function renderFiledTray(host, filedJobs) {
    if (!filedJobs.length) return;
    const tray = document.createElement('section');
    tray.className = 'fn-bu-filed-tray';
    tray.innerHTML = `
      <button type="button" class="fn-bu-filed-tray__toggle">
        <i class="fa-solid ${state.showFiled ? 'fa-chevron-down' : 'fa-chevron-right'}" aria-hidden="true"></i>
        Filed (${filedJobs.length})
      </button>
      <div class="fn-bu-filed-tray__rows" ${state.showFiled ? '' : 'hidden'}>
        ${filedJobs.map((j) => {
            const targets = Array.isArray(j.assigned_bills) ? j.assigned_bills : [];
            const targetText = targets.length === 1
                ? [fmtDate(targets[0].doc_date), targets[0].vendor_name || '(no vendor)', fmtMoney(targets[0].amount)].filter(Boolean).join(' · ')
                : targets.length > 1 ? `${targets.length} bills` : null;
            const action = j.assignment_type === 'created' ? 'filed as a new bill' : 'attached';
            const expanded = state.expandedFiledIds.has(j.id);
            const x = j.extracted || {};
            return `
          <div class="fn-bu-filed-row${expanded ? ' fn-bu-filed-row--open' : ''}" data-filed-id="${esc(j.id)}" data-filed-toggle="${esc(j.id)}">
            <i class="fa-solid fa-circle-check" aria-hidden="true"></i>
            <span class="fn-bu-filed-row__name" title="${esc(j.file_name)}">${esc(j.file_name)}</span>
            <span class="fn-bu-filed-row__target">${action}${targetText ? ` → <strong>${esc(targetText)}</strong>` : ''}</span>
            ${j.assignment_type !== 'created' ? `
            <button type="button" class="fn-bu-filed-row__change" title="Change which bill(s) this file is attached to" data-change="${esc(j.id)}">
              <i class="fa-solid fa-pen" aria-hidden="true"></i> Change
            </button>` : ''}
            <button type="button" class="fn-bu-filed-row__del" title="Remove this upload record" data-del="${esc(j.id)}">
              <i class="fa-solid fa-trash" aria-hidden="true"></i>
            </button>
            <i class="fa-solid ${expanded ? 'fa-chevron-up' : 'fa-chevron-down'} fn-bu-filed-row__chev" aria-hidden="true"></i>
          </div>
          ${expanded ? `
          <div class="fn-bu-filed-detail">
            <div class="fn-bu-filed-detail__upload">
              <div class="fn-bu-thumb fn-bu-thumb--small" data-filed-thumb="${esc(j.id)}" data-r2="${esc(j.r2_key || '')}" data-mime="${esc(j.file_mime || '')}" title="Open file preview"></div>
              <div>
                <span class="fn-bu-filed-detail__label">Upload</span>
                <div class="fn-bu-filed-detail__facts">
                  ${x.vendor_name ? `<span><strong>${esc(x.vendor_name)}</strong></span>` : ''}
                  ${x.amount != null ? `<span>${fmtMoney(x.amount)}</span>` : ''}
                  ${x.doc_date ? `<span>${fmtDate(x.doc_date)}</span>` : ''}
                  ${x.invoice_number ? `<span class="fn-bu-dim">Inv ${esc(x.invoice_number)}</span>` : ''}
                </div>
              </div>
            </div>
            ${targets.length ? `
            <div class="fn-bu-filed-detail__bills">
              ${targets.map((t) => `
                <div class="fn-bu-billcard">
                  <div class="fn-bu-billcard__head">
                    <span class="fn-bu-billcard__vendor">${esc(t.vendor_name || '(no vendor)')}</span>
                    <span class="fn-bu-billcard__amount">${fmtMoney(t.amount)}</span>
                  </div>
                  <div class="fn-bu-billcard__meta">
                    <span>${fmtDate(t.doc_date)}</span>
                    ${t.cat ? `<span class="fn-bu-dim">${esc(t.cat)}</span>` : ''}
                  </div>
                </div>`).join('')}
            </div>` : ''}
          </div>` : ''}`;
        }).join('')}
      </div>`;
    tray.querySelector('.fn-bu-filed-tray__toggle')?.addEventListener('click', () => {
        state.showFiled = !state.showFiled;
        renderList();
    });
    tray.querySelectorAll('[data-filed-toggle]').forEach((row) => {
        row.addEventListener('click', (ev) => {
            if (ev.target.closest('button, a')) return;
            const id = row.dataset.filedToggle;
            if (state.expandedFiledIds.has(id)) state.expandedFiledIds.delete(id);
            else state.expandedFiledIds.add(id);
            renderList();
        });
    });
    tray.querySelectorAll('[data-change]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const job = state.jobs.find((j) => j.id === btn.dataset.change);
            if (job) void openAttachModal(job);
        });
    });
    tray.querySelectorAll('[data-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            try {
                await api(`/api/integrations/billparse/jobs/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
                await refreshJobs();
            } catch (err) {
                alert(err?.message || 'Could not delete upload.');
            }
        });
    });
    host.appendChild(tray);
    tray.querySelectorAll('[data-filed-thumb]').forEach((thumb) => {
        const key = thumb.dataset.r2;
        if (!key) return;
        thumb.addEventListener('click', (ev) => {
            ev.stopPropagation();
            void openFileViewer(key);
        });
        void (async () => {
            const url = await cachedSignedUrl(key);
            if (!url || !thumb.isConnected) return;
            if (thumb.dataset.mime === 'application/pdf') {
                thumb.innerHTML = '<i class="fa-solid fa-file-pdf" aria-hidden="true" style="font-size:1.2rem;color:#94a3b8;"></i>';
            } else {
                thumb.innerHTML = `<img src="${esc(url)}" alt="" loading="lazy" />`;
            }
        })();
    });
}

function wireCard(card, job) {
    const toggleExpand = () => {
        if (state.expandedJobIds.has(job.id)) state.expandedJobIds.delete(job.id);
        else state.expandedJobIds.add(job.id);
        renderList();
    };
    card.querySelector('[data-act="expand"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleExpand();
    });
    // Clicking the card expands it; collapsing happens only from the header row so
    // interacting with the details (or misclicking inside them) never collapses.
    card.addEventListener('click', (ev) => {
        if (ev.target.closest('button, a, input, .fn-bu-assign')) return;
        const expanded = state.expandedJobIds.has(job.id);
        if (expanded && !ev.target.closest('.fn-bu-card__head')) return;
        toggleExpand();
    });
    card.querySelector('[data-act="create"]')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const x = job.extracted || {};
        const summary = [
            x.vendor_name || 'unknown vendor',
            fmtMoney(x.amount),
            x.doc_date ? fmtDate(x.doc_date) : 'no date',
        ].join(' · ');
        if (!window.confirm(`Create a new unpaid bill?\n\n${summary}\n\nYou can edit it afterwards in Bills & receipts.`)) return;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Creating…';
        try {
            await api(`/api/integrations/billparse/jobs/${encodeURIComponent(job.id)}`, {
                method: 'POST',
                body: { action: 'create' },
            });
            await refreshJobs();
        } catch (err) {
            alert(err?.message || 'Could not create bill.');
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-file-circle-plus" aria-hidden="true"></i> Create bill';
        }
    });
    card.querySelector('[data-act="assign"]')?.addEventListener('click', () => {
        void openAttachModal(job);
    });
    card.querySelector('[data-act="save-extract"]')?.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const btn = ev.currentTarget;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Saving…';
        try {
            const json = await api(`/api/integrations/billparse/jobs/${encodeURIComponent(job.id)}`, {
                method: 'POST',
                body: { action: 'update', fields: collectExtractionEdits(card) },
            });
            if (json?.job) {
                job.extracted = json.job.extracted;
                const idx = state.jobs.findIndex((j) => j.id === job.id);
                if (idx !== -1) state.jobs[idx] = { ...state.jobs[idx], extracted: json.job.extracted };
            }
            btn.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i> Saved';
            setTimeout(() => renderList(), 700);
        } catch (err) {
            alert(err?.message || 'Could not save details.');
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i> Save details';
        }
    });
    card.querySelector('[data-act="retry-extract"]')?.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const btn = ev.currentTarget;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" aria-hidden="true"></i> Retrying…';
        try {
            const json = await api(`/api/integrations/billparse/jobs/${encodeURIComponent(job.id)}`, {
                method: 'POST',
                body: { action: 'retry' },
            });
            if (json?.job) {
                const idx = state.jobs.findIndex((j) => j.id === job.id);
                if (idx !== -1) state.jobs[idx] = json.job;
            }
            renderList();
        } catch (err) {
            alert(err?.message || 'Retry failed.');
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-rotate-right" aria-hidden="true"></i> Retry extraction';
        }
    });
    card.querySelector('[data-act="delete"]')?.addEventListener('click', async () => {
        if (!window.confirm(`Remove upload "${job.file_name}"?${job.status === 'ASSIGNED' ? ' The bill it was filed to keeps its copy of the file.' : ''}`)) return;
        try {
            await api(`/api/integrations/billparse/jobs/${encodeURIComponent(job.id)}`, { method: 'DELETE' });
            await refreshJobs();
        } catch (err) {
            alert(err?.message || 'Could not delete upload.');
        }
    });
}

function wireDropzone() {
    const dz = document.getElementById('fn-bu-dropzone');
    const input = document.getElementById('fn-bu-file-input');
    document.getElementById('fn-bu-upload-btn')?.addEventListener('click', () => input?.click());
    input?.addEventListener('change', async () => {
        const picked = Array.from(input.files || []);
        input.value = '';
        await uploadFiles(picked);
    });
    if (dz) {
        ['dragover', 'dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => {
            e.preventDefault();
            dz.classList.add('fn-bu-dropzone--active');
        }));
        ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => {
            e.preventDefault();
            dz.classList.remove('fn-bu-dropzone--active');
        }));
        dz.addEventListener('drop', async (e) => {
            await uploadFiles(Array.from(e.dataTransfer?.files || []));
        });
    }
    document.getElementById('fn-bu-refresh-btn')?.addEventListener('click', () => void refreshJobs());
}

async function main() {
    try {
        const { mountFinancePage } = await import('../mount.js');
        const ctx = await mountFinancePage({ page: 'bill-uploads', fragmentHtml, withModals: true });
        if (!ctx) return;

        wireDropzone();
        wireAttachModal();
        await refreshJobs();
        // Categories for the edit-form datalist — best effort, lazily.
        ensureBillsLoaded().catch(() => {});

        document.querySelector('.finance-mpa-status')?.remove();
    } catch (err) {
        console.error('[finance/bill-uploads]', err);
        const host = document.getElementById('app-shell-page') || document.getElementById('app-shell-root');
        if (host) {
            host.innerHTML = `<p class="finance-mpa-status" role="alert">${esc(err.message || 'Failed to load uploads.')}</p>`;
        }
    }
}

void main();
