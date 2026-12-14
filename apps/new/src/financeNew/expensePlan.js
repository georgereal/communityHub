/** Finance-New clone of classic module (expensePlan.js) — Mongo-backed, isolated DOM (fn-*). */
import { fnFinances, fnLedger, ensureFnClassicShape } from './classicState.js';
import { bindFinanceNewWindow } from './windowBridge.js';
/**
 * Expense plan — list-first: planned timeline + details; add via modals.
 */
import { portalState } from '../store.js';
import { categoryDisplayLabel } from '../expenseCategories.js';
import { buildCategoryOptions } from '../classifyOptions.js';
import { postFnMutation, filesToBase64Payload } from './mongoMutations.js';
import { financeNewFetch } from './api.js';
import { withButtonBusy } from '../buttonBusy.js';
import { getBookBalanceSummary } from './bookBalanceSummary.js';
import { refreshCapabilityGates } from '../capUi.js';
import { can } from '../capabilities.js';
import { canCrud } from '../rbacMatrix.js';
import { wireClassifyCombobox, setClassifyInputState } from '../classifyCombobox.js';
import { wireTaxAmountTable, readTaxAmountTable, fillTaxAmountTable, resetTaxAmountTable } from './taxAmountTable.js';

const oneOffTaxEls = () => ({
    base: document.getElementById('fn-eplan-item-taxable'),
    pct: document.getElementById('fn-eplan-item-tax-pct'),
    tax: document.getElementById('fn-eplan-item-tax-amt'),
    total: document.getElementById('fn-eplan-item-amount'),
});
const recTaxEls = () => ({
    base: document.getElementById('fn-eplan-rec-taxable'),
    pct: document.getElementById('fn-eplan-rec-tax-pct'),
    tax: document.getElementById('fn-eplan-rec-tax-amt'),
    total: document.getElementById('fn-eplan-rec-amount'),
});

const formatMoney = (n) =>
  `₹${parseFloat(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const todayISO = () => {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

/** Active plan rows — classic Postgres defaulted status to planned; Mongo saves omitted it. */
const isActivePlanItem = (i) => !i?.status || i.status === 'planned';
const isDonePlanItem = (i) => i?.status === 'done';

const canEditPlan = () => can('accounts.plan_edit') || can('accounts.edit');
/** Plan remove is an edit action (not ledger delete). */
const canDeletePlan = () => canEditPlan() || canCrud('accounts', 'delete');

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

let horizonMonths = 6;
/** open | overdue | done | all — summary-box filter for the detail list / pivot. */
let statusFilter = 'open';
/** When true, period schedule edits are kept instead of re-splitting from the lump sum. */
let splitScheduleDirty = false;
let wired = false;
let selectedKey = null;
let lastTimeline = [];
let editingItemId = null;
let editingRecurringId = null;
/** When converting types on save, delete the source record after creating the target. */
let convertFromOneOffId = null;
let convertFromRecurringId = null;

/** Shared attach draft for the open modal (one-off or recurring). */
const attachDraft = {
  keepAttachments: [],
  pendingFiles: [],
};

const attachmentKeyOf = (entry) => {
  if (!entry) return null;
  if (typeof entry === 'object' && entry.key) return String(entry.key);
  if (typeof entry === 'string') return entry.replace(/^r2:/, '');
  return null;
};

const attachmentLabelOf = (entry, i = 0) => {
  if (entry && typeof entry === 'object') {
    return entry.originalName || String(entry.key || '').split('/').pop() || `file-${i + 1}`;
  }
  return String(entry || '').split('/').pop() || `file-${i + 1}`;
};

const attachmentsOf = (record) => (
  Array.isArray(record?.attachment_urls) ? record.attachment_urls : []
);

const resetAttachDraft = (attachments = []) => {
  attachDraft.keepAttachments = Array.isArray(attachments) ? [...attachments] : [];
  attachDraft.pendingFiles = [];
  const itemFiles = document.getElementById('fn-eplan-item-files');
  const recFiles = document.getElementById('fn-eplan-rec-files');
  if (itemFiles) itemFiles.value = '';
  if (recFiles) recFiles.value = '';
  renderAttachChips();
};

const renderAttachChips = () => {
  ['fn-eplan-item-attach-list', 'fn-eplan-rec-attach-list'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    const parts = [];
    attachDraft.keepAttachments.forEach((att, i) => {
      const name = attachmentLabelOf(att, i);
      parts.push(
        `<span class="fdoc-chip"><button type="button" class="fdoc-chip__open" data-eplan-keep-open="${i}">${esc(name)}</button> <button type="button" data-eplan-keep-idx="${i}" aria-label="Remove">×</button></span>`,
      );
    });
    attachDraft.pendingFiles.forEach((file, i) => {
      parts.push(
        `<span class="fdoc-chip fdoc-chip--new">${esc(file.name)} <button type="button" data-eplan-pend-idx="${i}" aria-label="Remove">×</button></span>`,
      );
    });
    el.innerHTML = parts.length
      ? parts.join('')
      : '<span class="fa-panel__hint">No files yet.</span>';
  });
};

const openPlanAttachments = async (entries, startIndex = 0) => {
  const atts = Array.isArray(entries) ? entries : [];
  if (!atts.length) return;
  const { ensureFinanceModals } = await import('./accountsChrome.js');
  await ensureFinanceModals();
  if (typeof window.viewAttachmentGallery === 'function') {
    await window.viewAttachmentGallery(atts, startIndex);
    return;
  }
  alert('Attachment preview is not available yet. Refresh and try again.');
};

const attachPayloadFields = async () => ({
  keepAttachments: attachDraft.keepAttachments,
  newAttachmentFiles: await filesToBase64Payload(attachDraft.pendingFiles),
});

const attachCountBadge = (attachments) => {
  const n = Array.isArray(attachments) ? attachments.length : 0;
  if (!n) return '';
  return `<button type="button" class="fdoc-attach-icon fdoc-attach-icon--count eplan-attach-count-btn" data-eplan-preview-atts="1" title="${n} file(s) — click to preview" aria-label="Preview ${n} file(s)">
    <i class="fa-solid fa-paperclip" aria-hidden="true"></i>
    <span class="fdoc-attach-count">${n}</span>
  </button>`;
};

const attachDetailBlock = (attachments) => {
  const atts = Array.isArray(attachments) ? attachments : [];
  if (!atts.length) {
    return `<div class="eplan-dl__block"><dt>Proposals / invoices</dt><dd class="fa-panel__hint">None attached</dd></div>`;
  }
  const chips = atts.map((att, i) => {
    const name = attachmentLabelOf(att, i);
    return `<button type="button" class="fdoc-chip__open eplan-detail-att" data-eplan-detail-att="${i}">${esc(name)}</button>`;
  }).join(' ');
  return `<div class="eplan-dl__block"><dt>Proposals / invoices (${atts.length})</dt><dd class="eplan-detail-atts">${chips}</dd></div>`;
};

const attachDocsSection = (attachments) => {
  const atts = Array.isArray(attachments) ? attachments : [];
  const chips = atts.map((att, i) => {
    const name = attachmentLabelOf(att, i);
    return `<button type="button" class="fdoc-chip__open eplan-detail-att" data-eplan-detail-att="${i}">${esc(name)}</button>`;
  }).join(' ');
  return `<section class="eplan-detail-docs">
    <div class="eplan-detail-docs__head"><span>Documents (${atts.length})</span><span class="eplan-detail-docs__hint">from template</span></div>
    ${atts.length ? `<div class="eplan-detail-atts">${chips}</div>` : '<p class="fa-panel__hint">None attached</p>'}
  </section>`;
};

const rowActionsHtml = ({ editAttr, editValue, delAttr, delValue }) => {
  const del = `<button type="button" class="btn btn-outline btn--small btn--icon" data-cap="accounts.plan_edit" ${delAttr}="${esc(delValue)}" title="Delete" aria-label="Delete" style="color:var(--danger);">
      <i class="fa-solid fa-trash-can" aria-hidden="true"></i>
    </button>`;
  return `<td class="eplan-actions" data-cap="accounts.plan_edit">
    <button type="button" class="btn btn-outline btn--small btn--icon" data-cap="accounts.plan_edit" ${editAttr}="${esc(editValue)}" title="Edit" aria-label="Edit">
      <i class="fa-solid fa-pen" aria-hidden="true"></i>
    </button>
    ${del}
  </td>`;
};

/** Planned amount of installment i (period schedule, else the template amount). Ignores paid overrides. */
const plannedAmountForIdx = (tmpl, i) => {
  const periodAmountsArr = parsePeriodAmounts(tmpl?.period_amounts) || [];
  return periodAmountsArr[i] != null ? round2(periodAmountsArr[i]) : round2(parseFloat(tmpl?.amount) || 0);
};

/** Every installment of a template with its planned amount and paid share (null while unpaid). */
const installmentSchedule = (tmpl) => {
  const occAmounts = tmpl?.occurrence_amounts && typeof tmpl.occurrence_amounts === 'object' ? tmpl.occurrence_amounts : {};
  const done = new Set((Array.isArray(tmpl?.completed_dates) ? tmpl.completed_dates : []).map((d) => String(d).slice(0, 10)));
  const dates = tmpl ? listOccurrenceDates({
    startDate: String(tmpl.start_date || '').slice(0, 10),
    cadence: tmpl.cadence,
    termCount: tmpl.term_count || 120,
    periodDates: Array.isArray(tmpl.period_dates) ? tmpl.period_dates : null,
  }) : [];
  return dates.map((iso, index) => {
    const planned = plannedAmountForIdx(tmpl, index);
    const paid = occAmounts[iso] != null ? round2(occAmounts[iso]) : (done.has(iso) ? planned : null);
    return { iso, index, planned, paid, done: done.has(iso) };
  });
};

const detailActionsHtml = ({
  editAttr,
  editValue,
  delAttr,
  delValue,
  delLabel,
  completeAttr,
  completeValue,
  completeLabel,
  reopenAttr,
  reopenValue,
  reopenLabel,
  deferValue,
}) => {
  const complete = completeAttr
    ? `<button type="button" class="btn btn-outline btn--small" data-cap="accounts.plan_edit" ${completeAttr}="${esc(completeValue)}">
      <i class="fa-solid fa-check" aria-hidden="true"></i> ${esc(completeLabel || 'Mark complete')}
    </button>`
    : '';
  const reopen = reopenAttr
    ? `<button type="button" class="btn btn-outline btn--small" data-cap="accounts.plan_edit" ${reopenAttr}="${esc(reopenValue)}">
      <i class="fa-solid fa-rotate-left" aria-hidden="true"></i> ${esc(reopenLabel || 'Reopen')}
    </button>`
    : '';
  const defer = deferValue
    ? `<label class="eplan-defer-inline" data-cap="accounts.plan_edit" style="display:inline-flex;align-items:center;gap:0.35rem;">
        <span class="muted" style="font-size:0.85rem;">Defer</span>
        <select class="expense-combobox" data-eplan-defer-months="${esc(deferValue)}" style="width:auto;min-width:5.5rem;">
          <option value="1">+1 mo</option>
          <option value="2">+2 mo</option>
          <option value="3">+3 mo</option>
        </select>
        <button type="button" class="btn btn-outline btn--small" data-eplan-defer-item="${esc(deferValue)}" title="Push this expense forward">
          <i class="fa-solid fa-forward" aria-hidden="true"></i>
        </button>
      </label>`
    : '';
  const del = `<button type="button" class="btn btn-outline btn--small btn--danger" data-cap="accounts.plan_edit" ${delAttr}="${esc(delValue)}">
      <i class="fa-solid fa-trash-can" aria-hidden="true"></i> ${esc(delLabel || 'Delete')}
    </button>`;
  return `<div class="eplan-detail__actions" data-cap="accounts.plan_edit" style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center;">
    <button type="button" class="btn btn-outline btn--small" data-cap="accounts.plan_edit" ${editAttr}="${esc(editValue)}">
      <i class="fa-solid fa-pen" aria-hidden="true"></i> Edit
    </button>
    ${complete}
    ${reopen}
    ${defer}
    ${del}
  </div>`;
};

const statusBadgeHtml = (row) => {
  if (rowStatusOf(row) === 'done') {
    return '<span class="eplan-badge eplan-badge--done">Done</span>';
  }
  if (rowIsOverdue(row)) {
    return '<span class="eplan-badge eplan-badge--overdue">Open · overdue</span>';
  }
  return '<span class="eplan-badge eplan-badge--open">Open</span>';
};

const getItems = () => fnFinances().expensePlanItems || [];
const getRecurring = () => fnFinances().expensePlanRecurring || [];

const applyItemLocally = (item) => {
  if (!fnFinances().expensePlanItems) fnFinances().expensePlanItems = [];
  const list = fnFinances().expensePlanItems;
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx >= 0) list[idx] = item;
  else list.push(item);
};

const removeItemLocally = (id) => {
  fnFinances().expensePlanItems = (fnFinances().expensePlanItems || [])
    .filter((x) => x.id !== id);
};

const applyRecurringLocally = (row) => {
  if (!fnFinances().expensePlanRecurring) fnFinances().expensePlanRecurring = [];
  const list = fnFinances().expensePlanRecurring;
  const idx = list.findIndex((x) => x.id === row.id);
  if (idx >= 0) list[idx] = row;
  else list.push(row);
};

const removeRecurringLocally = (id) => {
  fnFinances().expensePlanRecurring = (fnFinances().expensePlanRecurring || [])
    .filter((x) => x.id !== id);
};

const addMonthsClamped = (y, m, day) => {
  const last = new Date(y, m + 1, 0).getDate();
  const d = Math.min(day, last, 28);
  return new Date(y, m, d);
};

/** Local YYYY-MM-DD (avoid UTC shift from toISOString). */
const toIsoLocal = (d) => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const cadenceStepMonths = (cadence) =>
  cadence === 'yearly' ? 12 : (cadence === 'quarterly' ? 3 : 1);

/** Equal split that sums exactly to total (paise-safe via paise ints). */
const splitEqualAmounts = (total, n) => {
  const count = Math.max(1, parseInt(n, 10) || 1);
  const cents = Math.round((Number(total) || 0) * 100);
  const base = Math.floor(cents / count);
  const amounts = Array.from({ length: count }, () => round2(base / 100));
  amounts[count - 1] = round2((cents - base * (count - 1)) / 100);
  return amounts;
};

/** Equal percent weights that sum to 100. */
const equalPercents = (n) => {
  const count = Math.max(1, parseInt(n, 10) || 1);
  const base = Math.floor(10000 / count) / 100;
  const arr = Array.from({ length: count }, () => base);
  arr[count - 1] = round2(100 - base * (count - 1));
  return arr;
};

/** Split total by percent weights; last period absorbs rounding remainder. */
const splitByPercents = (total, percents) => {
  const weights = Array.isArray(percents) && percents.length
    ? percents.map((p) => Number(p) || 0)
    : [100];
  const count = weights.length;
  const cents = Math.round((Number(total) || 0) * 100);
  const amounts = weights.map((p, i) => {
    if (i === count - 1) return 0;
    return round2(Math.round((cents * p) / 100) / 100);
  });
  const used = Math.round(amounts.slice(0, -1).reduce((s, a) => s + a, 0) * 100);
  amounts[count - 1] = round2((cents - used) / 100);
  return amounts;
};

const parsePeriodPercents = (raw) => {
  if (Array.isArray(raw)) return raw.map((v) => round2(parseFloat(v) || 0));
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((v) => round2(parseFloat(v) || 0));
    } catch {
      /* ignore */
    }
  }
  return null;
};

const collectManualPeriodPercents = () => {
  const inputs = [...document.querySelectorAll('#fn-eplan-rec-periods-list [data-eplan-period-pct]')];
  return inputs.map((el) => round2(parseFloat(el.value) || 0));
};

/** How far back to surface incomplete past months as still-open. */
const LOOKBACK_MONTHS = 18;
const horizonStartIso = () => addMonthsToIso(todayISO(), -LOOKBACK_MONTHS);

const occurrenceIsDone = (template, planIso) => {
  const dates = Array.isArray(template?.completed_dates) ? template.completed_dates : [];
  const key = String(planIso || '').slice(0, 10);
  return dates.some((d) => String(d).slice(0, 10) === key);
};

const rowStatusOf = (row) => (row?.status === 'done' ? 'done' : 'planned');
const rowIsOverdue = (row) => {
  if (rowStatusOf(row) === 'done') return false;
  const due = String(row?.due_date || row?.plan_date || '').slice(0, 10);
  return Boolean(due && due < todayISO());
};

const matchesStatusFilter = (row, filter = statusFilter) => {
  const status = rowStatusOf(row);
  if (filter === 'all') return true;
  if (filter === 'done') return status === 'done';
  if (filter === 'overdue') return rowIsOverdue(row);
  // open (default): incomplete
  return status !== 'done';
};

const amountModeLabel = (mode) => {
  if (mode === 'total_split') return 'Lump sum — equal split';
  if (mode === 'percent_split') return 'Lump sum — percent split';
  if (mode === 'manual') return 'Custom per period';
  return 'Same each period';
};

/** Add `months` to an ISO date, keeping the original day when possible (capped at 28). */
const addMonthsToIso = (iso, months) => {
  const start = new Date(`${String(iso).slice(0, 10)}T12:00:00`);
  const day = Math.min(28, start.getDate());
  const y = start.getFullYear();
  const m = start.getMonth() + (parseInt(months, 10) || 0);
  return toIsoLocal(addMonthsClamped(y + Math.floor(m / 12), ((m % 12) + 12) % 12, day));
};

/**
 * Occurrence plan dates: first is always the start date; later ones step by cadence
 * from that start (same calendar day, capped at 28).
 */
const listOccurrenceDates = ({
  startDate,
  cadence = 'monthly',
  termCount = null,
  maxN = 24,
  periodDates = null,
} = {}) => {
  const startIso = String(startDate || todayISO()).slice(0, 10);
  const step = cadenceStepMonths(cadence);
  const limit = termCount != null && termCount !== ''
    ? Math.min(120, Math.max(1, parseInt(termCount, 10) || 1))
    : Math.min(120, Math.max(1, parseInt(maxN, 10) || 24));

  const dates = [];
  for (let i = 0; i < limit; i += 1) {
    const computed = i === 0 ? startIso : addMonthsToIso(startIso, i * step);
    const override = Array.isArray(periodDates) ? periodDates[i] : null;
    dates.push(override ? String(override).slice(0, 10) : computed);
  }
  return dates;
};

const endDateFromTerm = (startDate, cadence, termCount, periodDates = null) => {
  if (!termCount) return null;
  const dates = listOccurrenceDates({ startDate, cadence, termCount, periodDates });
  return dates.length ? dates[dates.length - 1] : null;
};

const parsePeriodAmounts = (raw) => {
  if (Array.isArray(raw)) return raw.map((v) => round2(parseFloat(v) || 0));
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((v) => round2(parseFloat(v) || 0));
    } catch {
      /* ignore */
    }
  }
  return null;
};

const dueIsoForPlan = (planIso, dueDayOfMonth) => {
  const plan = new Date(`${String(planIso).slice(0, 10)}T12:00:00`);
  const dueDay = Math.min(28, Math.max(1, parseInt(dueDayOfMonth, 10) || plan.getDate()));
  let due = addMonthsClamped(plan.getFullYear(), plan.getMonth(), dueDay);
  if (due < plan) {
    // Due day before plan day in the same month → due on plan date
    due = plan;
  }
  return toIsoLocal(due);
};

export const projectRecurringOccurrences = (templates, fromIso, toIso) => {
  const from = new Date(`${fromIso}T12:00:00`);
  const to = new Date(`${toIso}T12:00:00`);
  const out = [];

  (templates || []).filter((t) => t.active !== false).forEach((t) => {
    const startIso = String(t.start_date || '').slice(0, 10);
    if (!startIso) return;
    const termCount = t.term_count != null && t.term_count !== ''
      ? Math.max(1, parseInt(t.term_count, 10) || 0)
      : null;
    const periodAmounts = parsePeriodAmounts(t.period_amounts);
    const defaultAmt = parseFloat(t.amount) || 0;
    const dueDay = t.due_day_of_month ?? t.day_of_month;
    const completedSet = new Set(
      (Array.isArray(t.completed_dates) ? t.completed_dates : [])
        .map((d) => String(d).slice(0, 10)),
    );

    // Fixed term: exact start + stepped dates. Ongoing: project far enough for the horizon.
    const dates = listOccurrenceDates({
      startDate: startIso,
      cadence: t.cadence,
      termCount: termCount || 120,
      periodDates: Array.isArray(t.period_dates) ? t.period_dates : null,
    });

    dates.forEach((iso, occIndex) => {
      if (termCount != null && occIndex >= termCount) return;
      if (t.end_date && iso > String(t.end_date).slice(0, 10)) return;
      const cursor = new Date(`${iso}T12:00:00`);
      if (cursor < from || cursor > to) return;
      const occAmounts = t.occurrence_amounts && typeof t.occurrence_amounts === 'object'
        ? t.occurrence_amounts
        : {};
      const amount = occAmounts[iso] != null
        ? round2(occAmounts[iso])
        : (periodAmounts && periodAmounts[occIndex] != null
          ? round2(periodAmounts[occIndex])
          : defaultAmt);
      const status = completedSet.has(iso) ? 'done' : 'planned';
      const links = t.occurrence_links && typeof t.occurrence_links === 'object'
        ? t.occurrence_links
        : {};
      const financeDocLinks = t.occurrence_finance_docs && typeof t.occurrence_finance_docs === 'object'
        ? t.occurrence_finance_docs
        : {};
      out.push({
        source: 'recurring',
        key: `rec:${t.id}:${iso}`,
        recurring_id: t.id,
        plan_date: iso,
        due_date: dueIsoForPlan(iso, dueDay),
        amount,
        cat: t.cat,
        vendor_name: t.vendor_name,
        description: t.description,
        title: t.title || t.description,
        cadence: t.cadence,
        day_of_month: t.day_of_month,
        due_day_of_month: dueDay,
        start_date: t.start_date,
        end_date: t.end_date,
        term_count: termCount,
        amount_mode: t.amount_mode || 'per_period',
        occ_index: occIndex,
        status,
        transaction_id: links[iso] || null,
        finance_document_id: financeDocLinks[iso] || null,
      });
    });
  });

  return out;
};

const horizonEndIso = (months) => {
  const d = new Date();
  d.setMonth(d.getMonth() + months);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

/** Planned one-offs + recurring occurrences in the next `months` (for cash-position / reports).
 * Includes overdue incomplete items (still open); excludes done. */
export const getExpensePlanHorizonSummary = (months = 6) => {
  const from = horizonStartIso();
  const to = horizonEndIso(Math.max(1, parseInt(months, 10) || 6));
  const oneOff = getItems()
    .filter(isActivePlanItem)
    .filter((i) => {
      const d = String(i.plan_date || '').slice(0, 10);
      if (!d) return false;
      return d <= to;
    });
  const projected = projectRecurringOccurrences(getRecurring(), from, to)
    .filter((r) => rowStatusOf(r) !== 'done');
  const items = [
    ...oneOff.map((i) => ({
      source: 'oneoff',
      date: String(i.due_date || i.plan_date || '').slice(0, 10),
      amount: parseFloat(i.amount) || 0,
      cat: i.cat,
      title: i.description || i.vendor_name || 'Planned',
      vendor_name: i.vendor_name,
    })),
    ...projected.map((r) => ({
      source: 'recurring',
      date: String(r.due_date || r.plan_date || '').slice(0, 10),
      amount: parseFloat(r.amount) || 0,
      cat: r.cat,
      title: r.title || r.description || r.vendor_name || 'Recurring',
      vendor_name: r.vendor_name,
    })),
  ].sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.title).localeCompare(String(b.title)));
  const total = round2(items.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0));
  return {
    months: Math.max(1, parseInt(months, 10) || 6),
    from,
    to,
    oneOffCount: oneOff.length,
    recurringCount: projected.length,
    count: items.length,
    total,
    items,
  };
};

const buildTimelineRaw = () => {
  const from = horizonStartIso();
  const to = horizonEndIso(horizonMonths);
  const oneOff = getItems()
    .filter((i) => {
      const d = String(i.plan_date || '').slice(0, 10);
      if (!d || d > to) return false;
      const done = isDonePlanItem(i);
      // Keep older incomplete items visible; drop old completed beyond lookback.
      if (done && d < from) return false;
      return true;
    })
    .map((i) => ({
      source: 'oneoff',
      key: `one:${i.id}`,
      id: i.id,
      plan_date: String(i.plan_date).slice(0, 10),
      due_date: i.due_date ? String(i.due_date).slice(0, 10) : String(i.plan_date).slice(0, 10),
      amount: parseFloat(i.amount) || 0,
      cat: i.cat,
      vendor_name: i.vendor_name,
      description: i.description,
      notes: i.notes,
      title: i.description || i.vendor_name || 'Planned',
      status: isDonePlanItem(i) ? 'done' : 'planned',
      completed_at: i.completed_at || null,
      transaction_id: i.transaction_id || null,
      finance_document_id: i.finance_document_id || null,
    }));

  const projected = projectRecurringOccurrences(getRecurring(), from, to);
  return [...oneOff, ...projected].sort((a, b) => {
    const da = String(a.due_date || a.plan_date);
    const db = String(b.due_date || b.plan_date);
    return da.localeCompare(db) || String(a.title || '').localeCompare(String(b.title || ''));
  });
};

const buildTimeline = () => buildTimelineRaw().filter((r) => matchesStatusFilter(r));

/** Full unfiltered timeline (for summary counts). */
const buildTimelineAll = () => buildTimelineRaw();

const catOptionsList = () => buildCategoryOptions(false);

const fmtDate = (iso) => {
  if (!iso) return '—';
  return new Date(`${String(iso).slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', {
    day: '2-digit', month: 'short', year: '2-digit',
  });
};

const closeModal = () => {
  const modal = document.getElementById('fn-eplan-modal');
  if (modal) modal.hidden = true;
  editingItemId = null;
  editingRecurringId = null;
  convertFromOneOffId = null;
  convertFromRecurringId = null;
  window.__eplanEditingPeriodAmounts = [];
  window.__eplanEditingPeriodPercents = [];
  window.__eplanEditingPeriodDates = [];
  splitScheduleDirty = false;
  resetAttachDraft([]);
};

const dayFromIso = (iso, fallback = 1) => {
  const d = String(iso || '').slice(8, 10);
  const n = parseInt(d, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(28, Math.max(1, n));
};

const readOneOffDraft = () => ({
  description: document.getElementById('fn-eplan-item-desc')?.value?.trim() || '',
  title: document.getElementById('fn-eplan-item-desc')?.value?.trim() || '',
  cat: document.getElementById('fn-eplan-item-cat')?.value?.trim() || 'Other',
  vendor_name: document.getElementById('fn-eplan-item-vendor')?.value?.trim() || '',
  amount: parseFloat(document.getElementById('fn-eplan-item-amount')?.value || '') || 0,
  ...readTaxAmountTable(oneOffTaxEls()),
  plan_date: document.getElementById('fn-eplan-item-date')?.value || todayISO(),
  due_date: document.getElementById('fn-eplan-item-due')?.value
    || document.getElementById('fn-eplan-item-date')?.value
    || todayISO(),
});

const readRecurringDraft = () => {
  const start = document.getElementById('fn-eplan-rec-start')?.value || todayISO();
  const day = parseInt(document.getElementById('fn-eplan-rec-day')?.value || '1', 10) || 1;
  const dueDay = parseInt(document.getElementById('fn-eplan-rec-due-day')?.value || String(day), 10) || day;
  const amount = parseFloat(document.getElementById('fn-eplan-rec-amount')?.value || '') || 0;
  const y = Number(start.slice(0, 4));
  const m = Number(start.slice(5, 7)) - 1;
  const planDate = start;
  const dueDate = toIsoLocal(addMonthsClamped(y, m, dueDay));
  return {
    title: document.getElementById('fn-eplan-rec-title')?.value?.trim() || '',
    description: document.getElementById('fn-eplan-rec-title')?.value?.trim() || '',
    cat: document.getElementById('fn-eplan-rec-cat')?.value?.trim() || 'Other',
    vendor_name: '',
    amount,
    ...readTaxAmountTable(recTaxEls()),
    plan_date: planDate,
    due_date: dueDate,
    start_date: start,
    day_of_month: day,
    due_day_of_month: dueDay,
    cadence: document.getElementById('fn-eplan-rec-cadence')?.value || 'monthly',
    amount_mode: 'per_period',
  };
};

/** Switch one-off form → recurring form (keeps typed values). */
const convertOneOffFormToRecurring = () => {
  const draft = readOneOffDraft();
  const sourceId = editingItemId;
  convertFromOneOffId = sourceId;
  convertFromRecurringId = null;
  editingItemId = null;
  editingRecurringId = null;

  const one = document.getElementById('fn-eplan-modal-oneoff');
  const rec = document.getElementById('fn-eplan-modal-recurring');
  const title = document.getElementById('fn-eplan-modal-title');
  const saveRec = document.getElementById('fn-eplan-rec-save');
  if (one) one.hidden = true;
  if (rec) rec.hidden = false;

  fillRecurringForm({
    title: draft.description || draft.title,
    cat: draft.cat,
    amount: draft.amount,
    start_date: draft.plan_date,
    day_of_month: dayFromIso(draft.plan_date, 1),
    due_day_of_month: dayFromIso(draft.due_date, dayFromIso(draft.plan_date, 1)),
    cadence: 'monthly',
    amount_mode: 'per_period',
    term_count: null,
    attachment_urls: attachDraft.keepAttachments,
  });
  // Keep pending files across convert; fillRecurringForm resets keep from attachment_urls.
  renderAttachChips();
  if (title) {
    title.textContent = sourceId
      ? 'Convert to recurring template'
      : 'Add recurring template';
  }
  if (saveRec) {
    saveRec.textContent = sourceId ? 'Save as recurring' : 'Save recurring';
  }
  setTimeout(() => document.getElementById('fn-eplan-rec-title')?.focus(), 40);
};

/** Switch recurring form → one-off form (keeps typed values). */
const convertRecurringFormToOneOff = () => {
  const draft = readRecurringDraft();
  const sourceId = editingRecurringId;
  convertFromRecurringId = sourceId;
  convertFromOneOffId = null;
  editingItemId = null;
  editingRecurringId = null;

  const one = document.getElementById('fn-eplan-modal-oneoff');
  const rec = document.getElementById('fn-eplan-modal-recurring');
  const title = document.getElementById('fn-eplan-modal-title');
  const saveOne = document.getElementById('fn-eplan-item-save');
  if (rec) rec.hidden = true;
  if (one) one.hidden = false;

  fillOneOffForm({
    description: draft.title || draft.description,
    cat: draft.cat,
    vendor_name: draft.vendor_name,
    amount: draft.amount,
    plan_date: draft.plan_date || draft.start_date,
    due_date: draft.due_date || draft.plan_date || draft.start_date,
    attachment_urls: attachDraft.keepAttachments,
  });
  renderAttachChips();
  if (title) {
    title.textContent = sourceId
      ? 'Convert to one-off expense'
      : 'Add one-off expense';
  }
  if (saveOne) {
    saveOne.textContent = sourceId ? 'Save as one-off' : 'Save one-off';
  }
  setTimeout(() => document.getElementById('fn-eplan-item-desc')?.focus(), 40);
};

const fillOneOffForm = (item) => {
  const dateEl = document.getElementById('fn-eplan-item-date');
  const dueEl = document.getElementById('fn-eplan-item-due');
  const desc = document.getElementById('fn-eplan-item-desc');
  const vendor = document.getElementById('fn-eplan-item-vendor');
  const cat = document.getElementById('fn-eplan-item-cat');
  if (dateEl) dateEl.value = item?.plan_date ? String(item.plan_date).slice(0, 10) : todayISO();
  if (dueEl) {
    dueEl.value = item?.due_date
      ? String(item.due_date).slice(0, 10)
      : (item?.plan_date ? String(item.plan_date).slice(0, 10) : todayISO());
    if (item) dueEl.dataset.touched = '1';
    else delete dueEl.dataset.touched;
  }
  if (item?.amount != null || item?.taxable_amount != null || item?.tax_percent != null) {
    fillTaxAmountTable(oneOffTaxEls(), item);
  } else {
    resetTaxAmountTable(oneOffTaxEls());
  }
  if (desc) desc.value = item?.description || item?.title || '';
  if (vendor) vendor.value = item?.vendor_name || '';
  if (cat) {
    const v = item?.cat || '';
    cat.value = v;
    setClassifyInputState(cat, v);
  }
  const pending = [...attachDraft.pendingFiles];
  resetAttachDraft(attachmentsOf(item));
  attachDraft.pendingFiles = pending;
  renderAttachChips();
};

const readRecurringFormMeta = () => {
  const cadence = document.getElementById('fn-eplan-rec-cadence')?.value || 'monthly';
  const day_of_month = parseInt(document.getElementById('fn-eplan-rec-day')?.value || '1', 10);
  const start_date = document.getElementById('fn-eplan-rec-start')?.value || todayISO();
  const termRaw = document.getElementById('fn-eplan-rec-term')?.value?.trim();
  const term_count = termRaw ? Math.min(120, Math.max(1, parseInt(termRaw, 10) || 0)) : null;
  const amount_mode = document.getElementById('fn-eplan-rec-amount-mode')?.value || 'per_period';
  const amountInput = parseFloat(document.getElementById('fn-eplan-rec-amount')?.value || '');
  return {
    cadence,
    day_of_month,
    start_date,
    term_count: term_count || null,
    amount_mode,
    amountInput: Number.isFinite(amountInput) ? amountInput : null,
  };
};

const collectManualPeriodAmounts = () => {
  const inputs = [...document.querySelectorAll('#fn-eplan-rec-periods-list [data-eplan-period-amt]')];
  return inputs.map((el) => round2(parseFloat(el.value) || 0));
};

/** Per-row date overrides — index-aligned; null keeps the computed cadence date. */
const collectManualPeriodDates = () =>
  [...document.querySelectorAll('#fn-eplan-rec-periods-list [data-eplan-period-date]')]
    .map((el) => {
      const v = String(el.value || '').slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(v) && el.dataset.overridden === '1' ? v : null;
    });

const refreshRecurringAmountUi = () => {
  const mode = document.getElementById('fn-eplan-rec-amount-mode')?.value || 'per_period';
  const label = document.getElementById('fn-eplan-rec-amount-label');
  const amountWrap = document.getElementById('fn-eplan-rec-amount-wrap');
  const hint = document.getElementById('fn-eplan-rec-split-hint');
  const periods = document.getElementById('fn-eplan-rec-periods');
  const meta = readRecurringFormMeta();

  if (label) {
    label.textContent = !meta.term_count && mode === 'per_period'
      ? 'Amount each period — fill any two, the rest compute'
      : 'Total amount — fill any two, the rest compute';
  }
  if (amountWrap) amountWrap.hidden = false;

  const needsTerm = mode === 'total_split' || mode === 'percent_split' || mode === 'manual';
  if (hint) {
    if (needsTerm && !meta.term_count) {
      hint.hidden = false;
      hint.textContent = 'Set Term (periods) so the lump sum can be split across the schedule.';
    } else if (meta.term_count && meta.amountInput != null && !splitScheduleDirty && mode !== 'percent_split') {
      const each = splitEqualAmounts(meta.amountInput, meta.term_count);
      hint.hidden = false;
      hint.textContent = `Equal split · ${meta.term_count} periods · edit any row below`
        + (each.some((a) => a !== each[0]) ? ` (last balances to ${formatMoney(each[each.length - 1])})` : ` · ${formatMoney(each[0])} each`);
    } else if (mode === 'percent_split' && meta.term_count && meta.amountInput != null) {
      hint.hidden = false;
      hint.textContent = 'Edit % weights below — amounts recalculate from the lump sum (must total 100%).';
    } else if (mode === 'per_period' && !meta.term_count) {
      hint.hidden = false;
      hint.textContent = 'Leave Term blank for ongoing, or set how many periods this should run.';
    } else {
      hint.hidden = true;
      hint.textContent = '';
    }
  }

  if (periods) {
    const showSchedule = Boolean(meta.term_count)
      && (mode === 'manual' || mode === 'total_split' || mode === 'percent_split' || mode === 'per_period');
    periods.hidden = !showSchedule;
    if (showSchedule) renderPeriodSchedule();
  }
  const emptyHint = document.getElementById('fn-eplan-rec-periods-empty');
  if (emptyHint) {
    const showSchedule = Boolean(meta.term_count)
      && (mode === 'manual' || mode === 'total_split' || mode === 'percent_split' || mode === 'per_period');
    emptyHint.hidden = showSchedule;
  }
};

const updatePeriodSumFooter = () => {
  const sumEl = document.getElementById('fn-eplan-rec-periods-total');
  const headEl = document.getElementById('fn-eplan-rec-periods-sum');
  const meta = readRecurringFormMeta();
  const vals = collectManualPeriodAmounts();
  const rowSum = round2(vals.reduce((s, a) => s + a, 0));
  const target = meta.amountInput != null ? round2(meta.amountInput) : null;
  const delta = target != null ? round2(rowSum - target) : 0;
  const pctMode = meta.amount_mode === 'percent_split';
  const pcts = pctMode ? collectManualPeriodPercents() : null;
  const pctSum = pcts ? round2(pcts.reduce((s, p) => s + p, 0)) : null;

  let text = `${formatMoney(rowSum)}`;
  if (target != null && Math.abs(delta) > 0.004) {
    text += ` · Δ ${delta > 0 ? '+' : ''}${formatMoney(delta)} vs total`;
  }
  if (pctSum != null) {
    const pctOk = Math.abs(pctSum - 100) < 0.05;
    text += ` · ${pctSum}%${pctOk ? '' : ' (should be 100%)'}`;
  }
  if (sumEl) {
    sumEl.textContent = text;
    sumEl.classList.toggle('eplan-rec-periods__total--mismatch', Math.abs(delta) > 0.004 && target != null);
  }
  if (headEl) {
    headEl.textContent = target != null
      ? `${formatMoney(rowSum)} of ${formatMoney(target)}`
      : `Sum ${formatMoney(rowSum)}`;
  }
};

const renderPeriodSchedule = () => {
  const list = document.getElementById('fn-eplan-rec-periods-list');
  const table = list?.closest('#fn-eplan-rec-periods');
  const headEl = document.getElementById('fn-eplan-rec-periods-sum');
  if (!list) return;
  const meta = readRecurringFormMeta();
  if (!meta.term_count) {
    list.innerHTML = '';
    const totalEl = document.getElementById('fn-eplan-rec-periods-total');
    if (totalEl) totalEl.textContent = '';
    if (headEl) headEl.textContent = '';
    return;
  }

  const computedDates = listOccurrenceDates({
    startDate: meta.start_date,
    cadence: meta.cadence,
    termCount: meta.term_count,
  });
  const savedDates = Array.isArray(window.__eplanEditingPeriodDates)
    ? window.__eplanEditingPeriodDates
    : [];
  const dates = computedDates.map((iso, i) => savedDates[i] || iso);

  const mode = meta.amount_mode;
  const existingManual = collectManualPeriodAmounts();
  const existingPct = collectManualPeriodPercents();
  let amounts;
  let percents = null;

  if (mode === 'percent_split') {
    if (splitScheduleDirty && existingPct.length === dates.length) {
      percents = existingPct;
    } else if (window.__eplanEditingPeriodPercents?.length === dates.length) {
      percents = window.__eplanEditingPeriodPercents.map((v) => round2(v));
    } else {
      percents = equalPercents(dates.length);
    }
    window.__eplanEditingPeriodPercents = percents.slice();
    const total = meta.amountInput != null ? meta.amountInput : 0;
    amounts = splitByPercents(total, percents);
    window.__eplanEditingPeriodAmounts = amounts.slice();
  } else {
    if (splitScheduleDirty && existingManual.length === dates.length) {
      amounts = existingManual;
    } else if (window.__eplanEditingPeriodAmounts?.length === dates.length) {
      amounts = window.__eplanEditingPeriodAmounts.map((v) => round2(v));
    } else if (meta.amountInput != null) {
      amounts = splitEqualAmounts(meta.amountInput, dates.length);
    } else {
      amounts = dates.map(() => 0);
    }
    window.__eplanEditingPeriodAmounts = amounts.slice();
  }

  const editablePct = mode === 'percent_split';
  table?.querySelectorAll('[data-eplan-pct-col]').forEach((el) => { el.hidden = !editablePct; });

  list.innerHTML = dates.map((iso, i) => {
    const overridden = savedDates[i] && savedDates[i] !== computedDates[i];
    return `<tr class="eplan-rec-period-row${overridden ? ' eplan-rec-period-row--date-override' : ''}">
      <td class="eplan-rec-period-row__idx">#${i + 1}</td>
      <td><input type="date" class="expense-combobox eplan-rec-period-row__date" data-eplan-period-date="${i}" value="${esc(iso)}"${overridden ? ' data-overridden="1"' : ''} /></td>
      ${editablePct
        ? `<td><label class="eplan-rec-period-row__pct"><input type="number" class="expense-combobox" data-eplan-period-pct="${i}" step="0.01" min="0" max="100" value="${percents[i]}" />%</label></td>`
        : ''}
      <td><input type="number" class="expense-combobox eplan-rec-period-row__amt" data-eplan-period-amt="${i}" step="0.01" min="0" value="${amounts[i]}" /></td>
    </tr>`;
  }).join('');

  updatePeriodSumFooter();

  list.querySelectorAll('[data-eplan-period-date]').forEach((input) => {
    input.addEventListener('input', () => {
      const v = String(input.value || '').slice(0, 10);
      const idx = Number(input.dataset.eplanPeriodDate);
      const computed = computedDates[idx];
      input.dataset.overridden = v && v !== computed ? '1' : '';
      input.closest('.eplan-rec-period-row')?.classList
        .toggle('eplan-rec-period-row--date-override', !!input.dataset.overridden);
      window.__eplanEditingPeriodDates = collectManualPeriodDates();
    });
  });

  list.querySelectorAll('[data-eplan-period-amt]').forEach((input) => {
    input.addEventListener('input', () => {
      splitScheduleDirty = true;
      window.__eplanEditingPeriodAmounts = collectManualPeriodAmounts();
      updatePeriodSumFooter();
    });
  });

  list.querySelectorAll('[data-eplan-period-pct]').forEach((input) => {
    input.addEventListener('input', () => {
      splitScheduleDirty = true;
      const pcts = collectManualPeriodPercents();
      window.__eplanEditingPeriodPercents = pcts;
      const amts = splitByPercents(meta.amountInput != null ? meta.amountInput : 0, pcts);
      window.__eplanEditingPeriodAmounts = amts;
      list.querySelectorAll('[data-eplan-period-amt]').forEach((amtInput, i) => {
        amtInput.value = amts[i] != null ? String(amts[i]) : '';
      });
      updatePeriodSumFooter();
    });
  });
};

const fillRecurringForm = (t) => {
  const startEl = document.getElementById('fn-eplan-rec-start');
  const titleEl = document.getElementById('fn-eplan-rec-title');
  const day = document.getElementById('fn-eplan-rec-day');
  const dueDay = document.getElementById('fn-eplan-rec-due-day');
  const cadence = document.getElementById('fn-eplan-rec-cadence');
  const term = document.getElementById('fn-eplan-rec-term');
  const modeEl = document.getElementById('fn-eplan-rec-amount-mode');
  const cat = document.getElementById('fn-eplan-rec-cat');

  const mode = t?.amount_mode || 'per_period';
  const periodAmounts = parsePeriodAmounts(t?.period_amounts) || [];
  const periodPercents = parsePeriodPercents(t?.period_percents) || [];
  window.__eplanEditingPeriodAmounts = periodAmounts.slice();
  window.__eplanEditingPeriodPercents = periodPercents.slice();
  window.__eplanEditingPeriodDates = Array.isArray(t?.period_dates) ? t.period_dates.slice() : [];
  // Preserve saved custom splits when editing; otherwise recompute from lump sum.
  splitScheduleDirty = Boolean(
    (mode === 'total_split' || mode === 'percent_split' || mode === 'manual')
    && periodAmounts.length,
  );

  if (startEl) startEl.value = t?.start_date ? String(t.start_date).slice(0, 10) : todayISO();
  if (titleEl) titleEl.value = t?.title || '';
  if (modeEl) {
    const known = ['per_period', 'total_split', 'percent_split', 'manual'];
    modeEl.value = known.includes(mode) ? mode : 'per_period';
  }
  // Total field is the lump sum: prefer total_amount; derive from per-period
  // amount × term for legacy per_period templates.
  const termN = parseInt(t?.term_count, 10) || null;
  const recAmountValue = t?.total_amount != null
    ? t.total_amount
    : (t?.amount != null && termN ? round2(Number(t.amount) * termN) : t?.amount);
  if (t) {
    fillTaxAmountTable(recTaxEls(), { ...t, amount: recAmountValue });
  } else {
    resetTaxAmountTable(recTaxEls());
  }
  if (day) day.value = String(t?.day_of_month ?? 1);
  if (dueDay) {
    dueDay.value = String(t?.due_day_of_month ?? t?.day_of_month ?? 1);
    if (t) dueDay.dataset.touched = '1';
    else delete dueDay.dataset.touched;
  }
  if (cadence) cadence.value = t?.cadence || 'monthly';
  if (term) term.value = t?.term_count != null ? String(t.term_count) : '';
  if (cat) {
    const v = t?.cat || '';
    cat.value = v;
    setClassifyInputState(cat, v);
  }
  const pending = [...attachDraft.pendingFiles];
  resetAttachDraft(attachmentsOf(t));
  attachDraft.pendingFiles = pending;
  renderAttachChips();
  refreshRecurringAmountUi();
};

const openModal = (kind, record = null) => {
  const modal = document.getElementById('fn-eplan-modal');
  const one = document.getElementById('fn-eplan-modal-oneoff');
  const rec = document.getElementById('fn-eplan-modal-recurring');
  const title = document.getElementById('fn-eplan-modal-title');
  const saveOne = document.getElementById('fn-eplan-item-save');
  const saveRec = document.getElementById('fn-eplan-rec-save');
  if (!modal || !one || !rec) return;

  closeDetail();
  editingItemId = null;
  editingRecurringId = null;
  convertFromOneOffId = null;
  convertFromRecurringId = null;
  attachDraft.pendingFiles = [];

  one.hidden = kind !== 'oneoff';
  rec.hidden = kind !== 'recurring';

  if (kind === 'oneoff') {
    editingItemId = record?.id || null;
    fillOneOffForm(record);
    if (title) title.textContent = editingItemId ? 'Edit one-off expense' : 'Add one-off expense';
    if (saveOne) saveOne.textContent = editingItemId ? 'Save changes' : 'Save one-off';
  } else {
    editingRecurringId = record?.id || null;
    fillRecurringForm(record);
    if (title) title.textContent = editingRecurringId ? 'Edit recurring template' : 'Add recurring template';
    if (saveRec) saveRec.textContent = editingRecurringId ? 'Save changes' : 'Save recurring';
  }

  modal.hidden = false;
  const focusId = kind === 'oneoff' ? 'fn-eplan-item-desc' : 'fn-eplan-rec-title';
  setTimeout(() => document.getElementById(focusId)?.focus(), 40);
};

const openEditOneOff = (id) => {
  const item = getItems().find((x) => x.id === id);
  if (!item) return;
  openModal('oneoff', item);
};

const openEditRecurring = (id) => {
  const t = getRecurring().find((x) => x.id === id);
  if (!t) return;
  openModal('recurring', t);
};

const closeDetail = () => {
  selectedKey = null;
  const modal = document.getElementById('fn-eplan-detail-modal');
  if (modal) modal.hidden = true;
  document.querySelectorAll('.eplan-row--selected').forEach((r) => r.classList.remove('eplan-row--selected'));
};

const openDetailModal = (titleText) => {
  const modal = document.getElementById('fn-eplan-detail-modal');
  const title = document.getElementById('fn-eplan-detail-title');
  if (title) title.textContent = titleText || 'Details';
  if (modal) modal.hidden = false;
};

/** Pending complete / link action for the ledger picker modal. */
let completeLinkCtx = null;
let completeLinkSearchTimer = null;
let completeLinkSearchSeq = 0;
/** Txns fetched for the picker / recently linked (so detail can show a label without a full ledger pack). */
const linkedTxnCache = new Map();

const findLedgerTxn = (id) => {
  if (!id) return null;
  const key = String(id);
  return linkedTxnCache.get(key)
    || (fnFinances().txns || []).find((t) => String(t.id) === key)
    || null;
};

const rememberLedgerTxns = (rows) => {
  (rows || []).forEach((t) => {
    if (t?.id) linkedTxnCache.set(String(t.id), t);
  });
};

const defaultLedgerSearchSeed = (plan) => {
  const amt = Math.abs(parseFloat(plan?.amount) || 0);
  if (amt > 0) return String(Math.round(amt));
  return String(plan?.cat || plan?.title || plan?.description || '').trim();
};

const planDateWindow = (plan) => {
  const iso = String(plan?.plan_date || plan?.due_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return {};
  const d = new Date(`${iso}T12:00:00`);
  const from = new Date(d.getFullYear(), d.getMonth() - 2, 1);
  const to = new Date(d.getFullYear(), d.getMonth() + 3, 0);
  const fmt = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  return { date_from: fmt(from), date_to: fmt(to) };
};

const ledgerTxnLabel = (txn) => {
  if (!txn) return '—';
  const d = txn.date
    ? new Date(`${String(txn.date).slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', {
      day: '2-digit', month: 'short', year: '2-digit',
    })
    : '—';
  const desc = (txn.description || txn.vendor_name || '').slice(0, 72);
  return `${d} · ${txn.wallet || 'CASH'} · ${categoryDisplayLabel(txn.cat) || txn.cat || '—'} · ${formatMoney(txn.amount)}${desc ? ` · ${desc}` : ''}`;
};

const linkedLedgerBlock = (transactionId) => {
  const txn = findLedgerTxn(transactionId);
  if (!transactionId) {
    return `<div class="eplan-dl__block"><dt>Ledger</dt><dd class="muted">Not linked</dd></div>`;
  }
  const label = txn ? ledgerTxnLabel(txn) : `Linked · id ${esc(String(transactionId).slice(0, 8))}…`;
  return `<div class="eplan-dl__block"><dt>Ledger</dt><dd>
    <button type="button" class="fdoc-chip__open" data-eplan-open-ledger="${esc(transactionId)}" title="View ledger entry">${esc(label)}</button>
  </dd></div>`;
};

const linkedFinanceDocBlock = (financeDocId) => {
  if (!financeDocId) {
    return '';
  }
  const docs = fnFinances().financeDocuments || [];
  const doc = docs.find((d) => d.id === financeDocId);
  const label = doc
    ? `${doc.vendor_name || doc.description || '—'} · ${formatMoney(doc.amount)} · ${String(doc.doc_date || '').slice(0, 10)}`
    : `Bill created · id ${String(financeDocId).slice(0, 8)}…`;
  return `<div class="eplan-dl__block"><dt>Bill</dt><dd>
    <button type="button" class="fdoc-chip__open" data-eplan-open-bill="${esc(financeDocId)}" title="View bill">${esc(label)}</button>
  </dd></div>`;
};

/** Fetch a single ledger txn by id (cache → server), then cache it. */
const fetchLedgerTxnById = async (txnId) => {
  if (!txnId) return null;
  const cached = findLedgerTxn(txnId);
  if (cached) return cached;
  const json = await financeNewFetch('/api/finance/ledger', {
    query: { transaction_id: txnId, limit: 1, offset: 0 },
    timeout: 15000,
  });
  const rows = json.rows || json.entries || [];
  const txn = rows.find((t) => String(t.id) === String(txnId)) || rows[0] || null;
  if (txn) {
    rememberLedgerTxns([txn]);
    if (!(fnFinances().txns || []).find((t) => String(t.id) === String(txn.id))) {
      (fnFinances().txns = fnFinances().txns || []).push(txn);
    }
  }
  return txn;
};

let billFetchPromise = null;
const fetchBillById = async (financeDocId) => {
  if (!financeDocId) return null;
  const docs = fnFinances().financeDocuments || [];
  const cached = docs.find((d) => d.id === financeDocId);
  if (cached) return cached;

  // Fetch on-demand from server
  if (billFetchPromise) {
    const cachedResult = await billFetchPromise;
    const fromPromise = cachedResult.find((d) => d.id === financeDocId);
    if (fromPromise) return fromPromise;
  }

  const apt = portalState.access?.activeApartmentId;
  billFetchPromise = postFnMutation('listFinanceDocuments', {
    apartment_id: apt,
    document_ids: [financeDocId],
  });
  const result = await billFetchPromise;
  billFetchPromise = null;

  const fetched = result.documents || [];
  if (fetched.length > 0) {
    if (!fnFinances().financeDocuments) fnFinances().financeDocuments = [];
    fetched.forEach((d) => {
      const idx = fnFinances().financeDocuments.findIndex((x) => x.id === d.id);
      if (idx >= 0) {
        fnFinances().financeDocuments[idx] = d;
      } else {
        fnFinances().financeDocuments.push(d);
      }
    });
    return fetched.find((d) => d.id === financeDocId) || null;
  }
  return null;
};

const scoreLedgerCandidate = (txn, plan) => {
  const planAmt = Math.abs(parseFloat(plan?.amount) || 0);
  const txnAmt = Math.abs(parseFloat(txn?.amount) || 0);
  let score = 0;
  if (planAmt > 0 && Math.abs(planAmt - txnAmt) < 0.02) score += 5;
  else if (planAmt > 0 && Math.abs(planAmt - txnAmt) / planAmt < 0.05) score += 2;
  const planDate = String(plan?.plan_date || plan?.due_date || '').slice(0, 10);
  const txnDate = String(txn?.date || '').slice(0, 10);
  if (planDate && txnDate) {
    if (planDate === txnDate) score += 3;
    else if (planDate.slice(0, 7) === txnDate.slice(0, 7)) score += 1;
  }
  const planCat = String(plan?.cat || '').toLowerCase();
  const txnCat = String(txn?.cat || '').toLowerCase();
  if (planCat && txnCat && planCat === txnCat) score += 2;
  return score;
};

/** On-demand ledger OUT search for the complete/link picker (does not load the full ledger). */
const searchLedgerOutForPlan = async (plan, query = '') => {
  const raw = String(query || '').trim();
  const asNum = parseFloat(raw.replace(/,/g, ''));
  const isAmountish = raw !== ''
    && Number.isFinite(asNum)
    && /[\d.]/.test(raw)
    && !/[a-zA-Z]/.test(raw);
  // Use a wider date window (12 months total, +/-6 months from plan date)
  // so users can find payments made earlier/later in the year.
  const planDate = plan?.plan_date || plan?.due_date;
  const shiftMonths = (iso, delta) => {
    const d = new Date(iso);
    d.setMonth(d.getMonth() + delta);
    return d.toISOString().slice(0, 10);
  };
  const window = planDate
    ? { date_from: shiftMonths(planDate, -6), date_to: shiftMonths(planDate, 6) }
    : {};

  const fetchOut = async (extra) => {
    const json = await financeNewFetch('/api/finance/ledger', {
      query: {
        type: 'OUT',
        limit: 200, // increased from 80 to capture more results
        offset: 0,
        ...extra,
      },
      timeout: 15000,
    });
    return Array.isArray(json.entries) ? json.entries : [];
  };

  let entries;
  if (isAmountish || !raw) {
    // Pull a wide date window without category filtering — lets users find payments
    // made outside the narrow category/date constraints.
    entries = await fetchOut({ ...window });
    if (isAmountish) {
      const target = Math.abs(asNum);
      let matched = entries.filter((t) => Math.abs(Math.abs(parseFloat(t.amount) || 0) - target) < 1);
      if (!matched.length) {
        // Retry without amount filtering if no matches — the wide date window should surface results.
        entries = await fetchOut({ ...window });
      } else {
        entries = matched;
      }
    }
  } else {
    // Text search — query by vendor/description, still within the wide date window.
    entries = await fetchOut({ q: raw, ...window });
  }

  rememberLedgerTxns(entries);
  return entries
    .slice()
    .sort((a, b) => {
      const sa = scoreLedgerCandidate(a, plan);
      const sb = scoreLedgerCandidate(b, plan);
      if (sb !== sa) return sb - sa;
      return String(b.date || '').localeCompare(String(a.date || ''));
    });
};

const closeCompleteLinkModal = () => {
  completeLinkCtx = null;
  completeLinkSearchSeq += 1;
  if (completeLinkSearchTimer) {
    clearTimeout(completeLinkSearchTimer);
    completeLinkSearchTimer = null;
  }
  const modal = document.getElementById('fn-eplan-complete-modal');
  if (modal) modal.hidden = true;
  const search = document.getElementById('fn-eplan-complete-search');
  if (search) search.value = '';
  renderMultiSplit();
};

const renderCompleteLinkList = (rows, { loading = false, error = null } = {}) => {
  const list = document.getElementById('fn-eplan-complete-list');
  if (!list || !completeLinkCtx) return;
  if (loading) {
    list.innerHTML = '<p class="fa-panel__hint" style="margin:0.5rem 0;">Searching ledger…</p>';
    return;
  }
  if (error) {
    list.innerHTML = `<p class="fa-panel__hint" style="margin:0.5rem 0;">${esc(error)}</p>`;
    return;
  }
  if (!rows?.length) {
    list.innerHTML = '<p class="fa-panel__hint" style="margin:0.5rem 0;">No matching OUT payments. Try amount, category, vendor, or date — or complete without a link.</p>';
    return;
  }
  list.innerHTML = rows.map((t) => {
    const score = scoreLedgerCandidate(t, completeLinkCtx.plan);
    const match = score >= 5 ? ' · strong match' : (score >= 3 ? ' · likely' : '');
    const picked = completeLinkCtx.transaction && String(completeLinkCtx.transaction.id) === String(t.id);
    return `<button type="button" class="fdoc-link-row${picked ? ' eplan-split-pick' : ''}" data-eplan-complete-txn="${esc(t.id)}"${picked ? ' aria-pressed="true"' : ''}>
      <span class="fdoc-link-row__main">${esc(ledgerTxnLabel(t))}</span>
      <span class="fdoc-link-row__sub">${esc(t.type || 'OUT')}${match}${picked ? ' · ✓ selected' : ''}</span>
    </button>`;
  }).join('');
};

const runCompleteLinkSearch = async () => {
  if (!completeLinkCtx) return;
  const seq = ++completeLinkSearchSeq;
  const search = document.getElementById('fn-eplan-complete-search')?.value || '';
  renderCompleteLinkList([], { loading: true });
  try {
    const rows = await searchLedgerOutForPlan(completeLinkCtx.plan, search);
    if (seq !== completeLinkSearchSeq || !completeLinkCtx) return;
    completeLinkCtx.results = rows;
    renderCompleteLinkList(rows);
  } catch (err) {
    if (seq !== completeLinkSearchSeq || !completeLinkCtx) return;
    renderCompleteLinkList([], { error: err?.message || 'Could not search ledger.' });
  }
};

const scheduleCompleteLinkSearch = (delayMs = 280) => {
  if (completeLinkSearchTimer) clearTimeout(completeLinkSearchTimer);
  completeLinkSearchTimer = setTimeout(() => {
    completeLinkSearchTimer = null;
    void runCompleteLinkSearch();
  }, delayMs);
};

/**
 * Open picker to mark complete (and optionally link a ledger OUT row).
 * mode: 'complete' | 'link'
 * kind: 'oneoff' | 'recurring'
 */
const openCompleteLinkModal = ({ mode = 'complete', kind, id, planDate = null, plan, installments = null, correction = null }) => {
  if (!canEditPlan()) {
    alert('You do not have permission to edit the expense plan.');
    return;
  }
  completeLinkCtx = {
    mode,
    kind,
    id,
    planDate: planDate || installments?.[0]?.date || null,
    plan,
    results: [],
    installments,
    base: installments ? [...installments] : [],
    extra: [],
    excessMode: 'close',
    transaction: correction?.transaction || null,
    correction,
  };
  const modal = document.getElementById('fn-eplan-complete-modal');
  const title = document.getElementById('fn-eplan-complete-title');
  const summary = document.getElementById('fn-eplan-complete-summary');
  const hint = document.getElementById('fn-eplan-complete-hint');
  const nolink = document.getElementById('fn-eplan-complete-nolink');
  const searchEl = document.getElementById('fn-eplan-complete-search');
  if (!modal) return;

  const multi = mode === 'multi';
  const plannedTotal = multi ? round2(installments.reduce((s, i) => s + i.amount, 0)) : 0;
  const count = multi ? `${installments.length} installment${installments.length === 1 ? '' : 's'}` : '';
  if (title) {
    title.textContent = correction
      ? `Change ledger payment · ${count}`
      : (multi
        ? (installments.length === 1 ? 'Mark complete' : `Close ${count} together`)
        : (mode === 'link' ? 'Link ledger payment' : 'Mark complete'));
  }
  if (summary) {
    summary.textContent = multi
      ? [plan?.title || 'Recurring', `planned ${formatMoney(plannedTotal)}`].join(' · ')
      : [
        plan?.title || plan?.description || 'Planned expense',
        plan?.amount != null ? formatMoney(plan.amount) : null,
        plan?.plan_date ? `planned ${fmtDate(plan.plan_date)}` : null,
      ].filter(Boolean).join(' · ');
  }
  if (hint) {
    hint.textContent = correction
      ? 'Pick the ledger payment these closed installments should point to, then adjust how it splits across them.'
      : multi
        ? 'Pick the ledger payment that covered these installments, then confirm how it splits across them.'
      : (mode === 'link'
        ? 'Search ledger OUT payments (amount, category, vendor). Results load on demand.'
        : 'Search for the booked ledger payment — or complete without a link.');
  }
  if (nolink) {
    nolink.hidden = mode !== 'complete';
    nolink.textContent = 'Complete without link';
  }
  renderMultiSplit();
  if (searchEl) searchEl.value = defaultLedgerSearchSeed(plan);
  modal.hidden = false;
  renderCompleteLinkList([], { loading: true });
  void runCompleteLinkSearch();
  setTimeout(() => searchEl?.focus(), 40);
};

/** Plan header for a multi-close, plus the default date for a carried balance (the next scheduled installment). */
const multiPlanFor = (tmpl, installments) => {
  const first = installments.reduce((m, i) => (i.date < m ? i.date : m), installments[0].date);
  const last = installments.reduce((m, i) => (i.date > m ? i.date : m), installments[0].date);
  const schedule = installmentSchedule(tmpl);
  const next = schedule.find((s) => s.iso > last)?.iso;
  const fallback = new Date(`${last}T12:00:00`);
  fallback.setMonth(fallback.getMonth() + 1);
  const pool = schedule
    .filter((s) => !s.done && !installments.some((i) => i.date === s.iso))
    .slice(0, 12)
    .map((s) => ({ date: s.iso, amount: s.planned, index: String(s.index + 1) }));
  return {
    title: tmpl?.title || tmpl?.description || 'Recurring',
    plan_date: first,
    carry_default: next || toIsoLocal(fallback),
    pool,
  };
};

/** Open the picker to re-point a closed group at another ledger payment, starting from its current split. */
const openRegroupModal = async (recurringId, txnId) => {
  const tmpl = getRecurring().find((t) => t.id === recurringId);
  if (!tmpl || !txnId) return;
  const payTxn = await fetchLedgerTxnById(txnId);
  if (!payTxn) throw new Error('Ledger payment not found.');
  const group = installmentSchedule(tmpl).filter((s) => String(tmpl.occurrence_links?.[s.iso] || '') === String(txnId));
  if (!group.length) return;
  openCompleteLinkModal({
    mode: 'multi',
    kind: 'recurring',
    id: recurringId,
    plan: { title: tmpl.title || tmpl.description || 'Recurring', plan_date: group[0].iso },
    installments: group.map((s) => ({ date: s.iso, amount: s.planned, index: String(s.index + 1) })),
    correction: { transaction: payTxn, prefill: group.map((s) => s.paid) },
  });
};

/** Default split of one payment across installments (date order): fill each to its planned amount, last takes the rest. */
const splitPaymentAcrossInstallments = (paid, installments) => {
  let remaining = round2(paid);
  return installments.map((inst, k) => {
    const amt = k === installments.length - 1 ? remaining : Math.min(round2(inst.amount), remaining);
    const v = round2(Math.max(0, amt));
    remaining = round2(remaining - v);
    return v;
  });
};

const multiPaidAmount = () => round2(Math.abs(parseFloat(completeLinkCtx?.transaction?.amount) || 0));

const updateSplitTotal = () => {
  const saveBtn = document.getElementById('fn-eplan-complete-split-save');
  const totalEl = document.getElementById('fn-eplan-split-total');
  const inputs = [...document.querySelectorAll('#fn-eplan-complete-split .eplan-split__input')];
  const paid = multiPaidAmount();
  const values = inputs.map((el) => round2(parseFloat(el.value) || 0));
  const sum = round2(values.reduce((s, v) => s + v, 0));
  const ok = values.length > 0 && values.every((v) => v > 0) && Math.abs(sum - paid) <= 0.01;
  if (totalEl) totalEl.textContent = `Allocated ${formatMoney(sum)} of ${formatMoney(paid)}${ok ? ' ✓' : ' — must equal the payment'}`;
  if (saveBtn) saveBtn.disabled = !ok;
};

/** Rebuild the picked installments from the base selection plus any advance-applied open installments. */
const setPickerInstallments = () => {
  const ctx = completeLinkCtx;
  ctx.installments = [...ctx.base, ...ctx.extra].sort((a, b) => a.date.localeCompare(b.date));
};

/** Overpayment choice: close the selected installments, or apply the extra as an advance to open ones. */
const setExcessMode = (mode) => {
  const ctx = completeLinkCtx;
  if (!ctx) return;
  ctx.excessMode = mode;
  ctx.extra = [];
  if (mode === 'advance') {
    let need = round2(multiPaidAmount() - ctx.base.reduce((s, i) => s + i.amount, 0));
    for (const p of ctx.plan?.pool || []) {
      if (need <= 0.01) break;
      ctx.extra.push(p);
      need = round2(need - p.amount);
    }
  }
  setPickerInstallments();
  renderMultiSplit();
};

const togglePoolInstallment = (date, on) => {
  const ctx = completeLinkCtx;
  const item = (ctx?.plan?.pool || []).find((p) => p.date === date);
  if (!item) return;
  ctx.extra = on
    ? [...ctx.extra.filter((p) => p.date !== date), item]
    : ctx.extra.filter((p) => p.date !== date);
  setPickerInstallments();
  renderMultiSplit();
};

/** Unlinked OUT bills that could belong to this payment, best match first (amount, date, vendor). */
/** Bills already attached to this payment (ledger link set), so the picker can keep them instead of creating a duplicate. */
const attachedBillsFor = async (txn) => {
  const json = await financeNewFetch('/api/finance/vouchers', {
    query: { limit: 20, offset: 0, kind: 'OUT', status: 'all', transaction_ids: String(txn.id) },
    timeout: 15000,
  });
  return (Array.isArray(json.rows) ? json.rows : [])
    .filter((d) => String(d.transaction_id || d.ledgerEntryId || '') === String(txn.id))
    .map((d) => ({ ...d, id: d.id || d._id }));
};

/** Plan-link check for a bill: does it belong to the plan item/installments being closed? */
const billBelongsToThisPlan = (d, ctx) => {
  if (!ctx) return false;
  if (ctx.kind === 'oneoff') return String(d.expense_plan_item_id || '') === String(ctx.id);
  const dates = new Set((ctx.installments || []).map((i) => i.date));
  return String(d.expense_plan_recurring_id || '') === String(ctx.id)
    && dates.has(String(d.expense_plan_date || '').slice(0, 10));
};

/**
 * Bills that can be attached to this payment. Two links are tracked separately:
 *  - ledger link (transaction_id): the bill is already paid by a payment → excluded;
 *  - plan link (expense_plan_item_id / expense_plan_recurring_id): the bill is planned → kept,
 *    and bills for this plan item rank first.
 */
const billCandidates = async (txn, query = '', ctx = null) => {
  const q = String(query || '').trim().toLowerCase();
  const json = await financeNewFetch('/api/finance/vouchers', {
    query: { limit: 60, offset: 0, unlinked: '1', kind: 'OUT', status: 'all', ...(q ? { q } : {}) },
    timeout: 15000,
  });
  const rows = Array.isArray(json.rows) ? json.rows : [];
  const amt = Math.abs(parseFloat(txn.amount) || 0);
  const day = String(txn.date || '').slice(0, 10);
  return rows
    .filter((d) => !d.transaction_id && !d.ledgerEntryId && d.status !== 'void')
    .map((d) => {
      const dAmt = Math.abs(parseFloat(d.amount) || 0);
      const forThisPlan = billBelongsToThisPlan(d, ctx);
      const planLinked = !!(d.expense_plan_item_id || d.expense_plan_recurring_id);
      const score = (Math.abs(dAmt - amt) < 0.01 ? 5 : 0)
        + (String(d.doc_date || '').slice(0, 10) === day ? 1 : 0)
        + (txn.vendor_name && d.vendor_name && d.vendor_name === txn.vendor_name ? 2 : 0)
        + (forThisPlan ? 10 : 0);
      return { ...d, id: d.id || d._id, score, forThisPlan, planLinked, otherPlan: planLinked && !forThisPlan };
    })
    .sort((a, b) => b.score - a.score);
};

/** Bill step under the picked payment: pick a matching bill, create one, or link none. */
const renderBillStep = () => {
  const el = document.getElementById('fn-eplan-bill-step');
  const ctx = completeLinkCtx;
  if (!el) return;
  const show = !!ctx?.transaction && !ctx.correction;
  el.hidden = !show;
  if (!show) {
    el.innerHTML = '';
    return;
  }
  const cur = ctx.bill || { mode: 'none' };
  const checked = (mode, id = null) => (cur.mode === mode && (mode !== 'link' || cur.document_id === id) ? ' checked' : '');
  const opts = ctx.billOptions || [];
  const billRow = (d) => `<label class="eplan-split__choice"><input type="radio" name="eplan-bill" value="link:${esc(d.id)}"${checked('link', d.id)} /> ${esc(d.vendor_name || d.description || 'Bill')} · ${formatMoney(d.amount)} · ${esc(fmtDate(d.doc_date))}${d.forThisPlan ? ' <span class="eplan-bill__match">this plan</span>' : ''}${d.score >= 5 && !d.forThisPlan ? ' <span class="eplan-bill__match">amount match</span>' : ''}${d.otherPlan ? ' <span class="eplan-bill__match">planned for another item</span>' : ''}</label>`;
  const planned = opts.filter((d) => d.forThisPlan);
  const others = opts.filter((d) => !d.forThisPlan);
  if ((ctx.billAttached || []).length) {
    el.innerHTML = `
      <p class="eplan-split__head">Bill for this payment</p>
      ${ctx.billAttached.map((d) => `<div class="eplan-split__choice">${esc(d.vendor_name || d.description || 'Bill')} · ${formatMoney(d.amount)} · ${esc(fmtDate(d.doc_date))} <span class="eplan-bill__match">linked</span></div>`).join('')}`;
    ctx.bill = { mode: 'link', document_id: ctx.billAttached[0].id };
    return;
  }
  el.innerHTML = `
    <p class="eplan-split__head">Bill for this payment</p>
    <input type="search" id="fn-eplan-bill-q" class="expense-combobox" placeholder="Search bills by vendor, description or amount…" value="${esc(ctx.billQuery || '')}" />
    ${ctx.billError ? `<p class="eplan-split__head">${esc(ctx.billError)}</p>` : ''}
    ${planned.length ? `<p class="eplan-split__head">Planned for this item</p>${planned.map(billRow).join('')}` : ''}
    ${others.length ? `<p class="eplan-split__head">${planned.length ? 'Other unlinked bills' : 'Unlinked bills'}</p>${others.map(billRow).join('')}` : ''}
    ${!opts.length ? `<p class="eplan-split__head">${ctx.billQuery ? 'No bills match this search.' : 'No unlinked bills yet.'}</p>` : ''}
    <label class="eplan-split__choice"><input type="radio" name="eplan-bill" value="create"${checked('create')} /> Create a new bill from this payment</label>
    <label class="eplan-split__choice"><input type="radio" name="eplan-bill" value="none"${checked('none')} /> Don't link a bill</label>`;
  const qEl = el.querySelector('#fn-eplan-bill-q');
  if (qEl) {
    let timer = null;
    qEl.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        ctx.billQuery = qEl.value;
        try {
          ctx.billOptions = await billCandidates(ctx.transaction, ctx.billQuery, ctx);
          ctx.billError = null;
        } catch (err) {
          ctx.billOptions = [];
          ctx.billError = err?.message || 'Could not search bills.';
        }
        if (completeLinkCtx === ctx) renderBillStep();
      }, 250);
    });
  }
  el.querySelectorAll('input[name="eplan-bill"]').forEach((r) => r.addEventListener('change', () => {
    const [mode, id] = r.value.split(':');
    ctx.bill = mode === 'link' ? { mode, document_id: id } : { mode };
  }));
};

/** Save the chosen bill and link it to the payment, plus the plan origin where one applies. */
const attachBillToPayment = async (txn, bill, { recurringId = null, recurringDate = null, oneOffId = null } = {}) => {
  if (!txn || !bill || bill.mode === 'none') return;
  const apt = portalState.access?.activeApartmentId;
  let docId = bill.mode === 'link' ? bill.document_id : null;
  if (bill.mode === 'create') {
    const res = await postFnMutation('saveFinanceDocument', {
      apartment_id: apt,
      document: {
        kind: 'OUT',
        doc_date: String(txn.date || '').slice(0, 10) || todayISO(),
        amount: Math.abs(parseFloat(txn.amount) || 0),
        cat: txn.cat || 'Other',
        sub_category: txn.sub_category || null,
        vendor_name: txn.vendor_name || null,
        description: txn.description || null,
        transaction_id: null,
        source: 'expense_plan',
        ...(oneOffId ? { expense_plan_item_id: oneOffId } : {}),
      },
      keepAttachments: [],
      removeAttachments: [],
      newAttachmentFiles: [],
    });
    docId = res.document?.id || null;
    if (!docId) throw new Error('Could not create the bill.');
  }
  if (!docId) return;
  await postFnMutation('linkFinanceDocuments', { apartment_id: apt, transaction_id: txn.id, document_ids: [docId] });
  if (oneOffId) await postFnMutation('linkExpensePlanItemDoc', { apartment_id: apt, id: oneOffId, finance_document_id: docId });
  if (recurringId && recurringDate) {
    const r = await postFnMutation('linkExpensePlanOccurrenceDoc', {
      apartment_id: apt,
      recurring_id: recurringId,
      plan_date: recurringDate,
      finance_document_id: docId,
    });
    if (r.recurring) applyRecurringLocally(r.recurring);
  }
};

const renderMultiSplit = () => {
  const panel = document.getElementById('fn-eplan-complete-split');
  const saveBtn = document.getElementById('fn-eplan-complete-split-save');
  const nolinkBtn = document.getElementById('fn-eplan-complete-nolink');
  const ctx = completeLinkCtx;
  const picked = !!ctx?.transaction;
  const isMulti = ctx?.mode === 'multi';
  const show = isMulti && picked;
  if (saveBtn) {
    saveBtn.hidden = !picked;
    saveBtn.disabled = false;
    saveBtn.textContent = isMulti
      ? (ctx.installments.length > 1 ? 'Close together' : 'Mark complete')
      : 'Save';
  }
  if (nolinkBtn && ctx) {
    nolinkBtn.hidden = isMulti
      ? (picked || !!ctx.correction || ctx.installments.length !== 1)
      : (picked || ctx.mode !== 'complete');
  }
  renderBillStep();
  if (!panel) return;
  panel.hidden = !show;
  if (!show) {
    panel.innerHTML = '';
    return;
  }
  const paid = multiPaidAmount();
  const saved = ctx.correction?.prefill;
  const keepsSavedSplit = ctx.correction?.transaction && String(ctx.correction.transaction.id) === String(ctx.transaction.id)
    && Array.isArray(saved) && saved.every((v) => v != null)
    && Math.abs(round2(saved.reduce((s, v) => s + v, 0)) - paid) <= 0.01;
  const prefill = keepsSavedSplit ? saved : splitPaymentAcrossInstallments(paid, ctx.installments);
  const plannedTotal = round2(ctx.installments.reduce((s, i) => s + i.amount, 0));
  const short = round2(plannedTotal - paid);
  const baseTotal = round2(ctx.base.reduce((s, i) => s + i.amount, 0));
  const baseExcess = round2(paid - baseTotal);
  const advanceMode = ctx.excessMode === 'advance';
  const poolRows = (ctx.plan?.pool || []).map((p) => {
    const on = ctx.extra.some((x) => x.date === p.date);
    return `<label class="eplan-split__choice"><input type="checkbox" class="eplan-split__pool" data-date="${esc(p.date)}" ${on ? 'checked' : ''} /> #${esc(p.index)} · ${esc(fmtDate(p.date))} · planned ${formatMoney(p.amount)}</label>`;
  }).join('');
  const excessHtml = !ctx.correction && baseExcess > 0.01
    ? `<div class="eplan-split__short eplan-split__excess">
        <p class="eplan-split__head">Paid ${formatMoney(paid)} against ${formatMoney(baseTotal)} planned — <strong>${formatMoney(baseExcess)}</strong> more than planned.</p>
        <label class="eplan-split__choice"><input type="radio" name="eplan-excess" value="close" ${advanceMode ? '' : 'checked'} /> Close these installments — the extra is added to the last one's paid amount</label>
        <label class="eplan-split__choice"><input type="radio" name="eplan-excess" value="advance" ${advanceMode ? 'checked' : ''} /> Apply the extra as an advance to open installments</label>
        ${advanceMode ? (poolRows ? `<div class="eplan-split__pool-list">${poolRows}</div>` : '<p class="eplan-split__head">No open installments to apply this to.</p>') : ''}
      </div>`
    : '';
  const shortHtml = !ctx.correction && short > 0.01
    ? `<div class="eplan-split__short" data-short="${short}">
        <p class="eplan-split__head">Paid ${formatMoney(paid)} against ${formatMoney(plannedTotal)} planned — short by <strong>${formatMoney(short)}</strong>.</p>
        <label class="eplan-split__choice"><input type="radio" name="eplan-short" value="close" checked /> Close fully — these installments settle at the amount paid</label>
        <label class="eplan-split__choice"><input type="radio" name="eplan-short" value="carry" /> Keep ${formatMoney(short)} open as another installment on <input type="date" id="fn-eplan-short-date" class="expense-combobox" value="${esc(ctx.plan?.carry_default || '')}" /></label>
      </div>`
    : '';
  panel.innerHTML = `
    <p class="eplan-split__head">Split the ${formatMoney(paid)} payment across these installments. Edit the amounts if they differ (e.g. paid without GST).</p>
    <table class="eplan-split__table">
      <tbody>${ctx.installments.map((inst, k) => `<tr>
        <td>#${esc(inst.index)} · ${esc(fmtDate(inst.date))}</td>
        <td class="eplan-split__planned">planned ${formatMoney(inst.amount)}</td>
        <td><input type="number" step="0.01" min="0" class="expense-combobox eplan-split__input" data-split-date="${esc(inst.date)}" value="${prefill[k]}" aria-label="Amount for ${esc(fmtDate(inst.date))}" /></td>
      </tr>`).join('')}</tbody>
    </table>
    <p class="eplan-split__total" id="fn-eplan-split-total"></p>
    ${excessHtml}
    ${shortHtml}`;
  panel.querySelectorAll('.eplan-split__input').forEach((el) => el.addEventListener('input', updateSplitTotal));
  panel.querySelectorAll('input[name="eplan-excess"]').forEach((r) => r.addEventListener('change', () => setExcessMode(r.value)));
  panel.querySelectorAll('.eplan-split__pool').forEach((cb) => cb.addEventListener('change', () => togglePoolInstallment(cb.dataset.date, cb.checked)));
  updateSplitTotal();
};

const selectMultiTxn = async (txnId) => {
  const ctx = completeLinkCtx;
  if (!ctx) return;
  ctx.transaction = ctx.results.find((t) => String(t.id) === String(txnId)) || null;
  ctx.billError = null;
  ctx.billAttached = ctx.transaction ? await attachedBillsFor(ctx.transaction).catch(() => []) : [];
  ctx.billOptions = ctx.transaction
    ? await billCandidates(ctx.transaction, ctx.billQuery || '', ctx).catch((err) => {
      ctx.billError = err?.message || 'Could not load bills.';
      return [];
    })
    : [];
  if (completeLinkCtx !== ctx) return;
  const best = ctx.billOptions.find((d) => d.forThisPlan) || ctx.billOptions.find((d) => d.score >= 5 && !d.otherPlan);
  const attached = (ctx.billAttached || [])[0];
  ctx.bill = attached
    ? { mode: 'link', document_id: attached.id }
    : (best ? { mode: 'link', document_id: best.id } : { mode: 'create' });
  renderCompleteLinkList(ctx.results);
  renderMultiSplit();
};

const submitMultiClose = async () => {
  const ctx = completeLinkCtx;
  if (!ctx || ctx.mode !== 'multi' || !ctx.transaction) return;
  const allocations = Object.fromEntries(
    [...document.querySelectorAll('#fn-eplan-complete-split .eplan-split__input')]
      .map((el) => [el.dataset.splitDate, round2(parseFloat(el.value) || 0)]),
  );
  const action = ctx.correction ? 'relinkExpensePlanOccurrencesTogether' : 'closeExpensePlanOccurrencesTogether';
  const shortBox = document.querySelector('#fn-eplan-complete-split .eplan-split__short[data-short]');
  const carrying = !ctx.correction && !!shortBox
    && document.querySelector('#fn-eplan-complete-split input[name="eplan-short"]:checked')?.value === 'carry';
  const carry = carrying
    ? {
      carry: { amount: round2(parseFloat(shortBox.dataset.short) || 0), plan_date: document.getElementById('fn-eplan-short-date')?.value || '' },
      planned: Object.fromEntries(ctx.installments.map((i) => [i.date, i.amount])),
    }
    : {};
  const result = await postFnMutation(action, {
    apartment_id: portalState.access?.activeApartmentId,
    recurring_id: ctx.id,
    transaction_id: ctx.transaction.id,
    allocations,
    ...carry,
  });
  if (result.recurring) applyRecurringLocally(result.recurring);
  const pick = completeLinkCtx;
  if (pick?.transaction) {
    try {
      await attachBillToPayment(pick.transaction, pick.bill, {
        recurringId: pick.id,
        recurringDate: Object.keys(allocations).sort()[0],
      });
    } catch (err) {
      alert(`Saved, but the bill could not be linked: ${err?.message || err}`);
    }
  }
  closeCompleteLinkModal();
  closeDetail();
  await renderExpensePlanPage();
};

/**
 * Create a finance document (bill/receipt) from a planned expense item.
 * If the item is already linked to a ledger transaction, defer to
 * createFinanceDocumentFromLedgerTxn for a proper link.
 */
const createBillFromPlanItem = async (item) => {
  const txnId = item.transaction_id;

  if (txnId) {
    const { createFinanceDocumentFromLedgerTxn } = await import('./financeDocuments.js');
    return await createFinanceDocumentFromLedgerTxn(txnId, { openEditor: true });
  }

  const amount = Math.abs(parseFloat(item.amount) || 0);
  if (!(amount > 0)) throw new Error('Plan item has no amount.');

  const result = await postFnMutation('saveFinanceDocument', {
    document: {
      kind: 'OUT',
      doc_date: String(item.plan_date || item.due_date || '').slice(0, 10) || todayISO(),
      amount,
      cat: item.cat || 'Other',
      sub_category: item.sub_category || null,
      vendor_name: item.vendor_name || null,
      description: item.description || item.title || null,
      notes: item.notes || null,
      transaction_id: null,
      source: 'expense_plan',
      expense_plan_item_id: item.id || null,
      expense_plan_recurring_id: item.recurring_id || null,
      expense_plan_date: item.recurring_id ? (item.plan_date || null) : null,
    },
    keepAttachments: Array.isArray(item.attachment_urls) ? item.attachment_urls : [],
    removeAttachments: [],
    newAttachmentFiles: [],
  });

  const doc = result.document;
  if (!doc?.id) throw new Error('Could not create bill.');

  // Save the finance document ID back to the expense plan item
  if (item.id) {
    const apt = portalState.access?.activeApartmentId;
    const updateResult = await postFnMutation('saveExpensePlanItem', {
      apartment_id: apt,
      item: {
        id: item.id,
        finance_document_id: doc.id,
      },
    });
    if (updateResult.item) {
      if (item.source === 'oneoff') {
        applyItemLocally(updateResult.item);
      } else if (item.recurring_id) {
        applyRecurringLocally(updateResult.item);
      }
    }
  } else if (item.recurring_id && item.plan_date) {
    // For recurring occurrences, link the bill without touching status or ledger links
    const apt = portalState.access?.activeApartmentId;
    const updateResult = await postFnMutation('linkExpensePlanOccurrenceDoc', {
      apartment_id: apt,
      recurring_id: item.recurring_id,
      plan_date: item.plan_date,
      finance_document_id: doc.id,
    });
    if (updateResult.recurring) {
      applyRecurringLocally(updateResult.recurring);
    }
  }

  const { refreshFinanceDocumentsAfterSave } = await import('./financeDocuments.js');
  const { openFinanceDocumentModal } = await import('./accountsChrome.js');
  refreshFinanceDocumentsAfterSave(doc);
  window.refreshLedgerLinkedDocsPanel?.();
  window.renderCashLedger?.();

  // Refresh the expense plan detail modal to show the new bill link
  if (selectedKey) {
    const updatedTimeline = buildTimeline();
    const updatedRow = updatedTimeline.find((r) => r.key === selectedKey);
    if (updatedRow) {
      await showDetail(updatedRow);
    }
  }

  if (openFinanceDocumentModal) await openFinanceDocumentModal(doc);
  return doc;
};

const submitCompleteLink = async (transactionId) => {
  if (!completeLinkCtx) return;
  const apt = portalState.access?.activeApartmentId;
  const { mode, kind, id, planDate } = completeLinkCtx;
  if (kind === 'oneoff') {
    if (mode === 'link') {
      const result = await postFnMutation('linkExpensePlanItem', {
        apartment_id: apt,
        id,
        transaction_id: transactionId,
      });
      if (result.item) applyItemLocally(result.item);
    } else {
      const result = await postFnMutation('completeExpensePlanItem', {
        apartment_id: apt,
        id,
        ...(transactionId ? { transaction_id: transactionId } : {}),
      });
      if (result.item) applyItemLocally(result.item);
      else removeItemLocally(id);
    }
  } else {
    const result = await postFnMutation('setExpensePlanOccurrenceStatus', {
      apartment_id: apt,
      recurring_id: id,
      plan_date: planDate,
      status: 'done',
      transaction_id: transactionId || null,
    });
    if (result.recurring) applyRecurringLocally(result.recurring);
  }
  const pick = completeLinkCtx;
  if (transactionId && pick?.transaction) {
    try {
      await attachBillToPayment(pick.transaction, pick.bill, {
        recurringId: kind === 'oneoff' ? null : id,
        recurringDate: kind === 'oneoff' ? null : planDate,
        oneOffId: kind === 'oneoff' ? id : null,
      });
    } catch (err) {
      alert(`Saved, but the bill could not be linked: ${err?.message || err}`);
    }
  }
  closeCompleteLinkModal();
  closeDetail();
  await renderExpensePlanPage();
};

const selectedInstallmentsFromDetail = ({ openOnly = false } = {}) => [...document.querySelectorAll('#fn-eplan-detail-body .eplan-inst-check:checked')]
  .filter((cb) => !openOnly || cb.dataset.open === '1')
  .map((cb) => ({ date: cb.dataset.date, amount: parseFloat(cb.dataset.amount) || 0, index: cb.dataset.index }))
  .sort((a, b) => a.date.localeCompare(b.date));

const paymentLabel = (txn, id) => {
  if (!txn) return `Ledger payment · id ${String(id).slice(0, 8)}…`;
  const cat = categoryDisplayLabel(txn.cat) || txn.cat || '—';
  const vendor = txn.vendor_name ? ` · ${txn.vendor_name}` : '';
  return `${fmtDate(txn.date)} · ${txn.wallet || 'BANK'} · ${cat} · ${formatMoney(Math.abs(parseFloat(txn.amount) || 0))}${vendor}`;
};

const ledgerFetchTried = new Set();

/** One panel for the row-specific details: the checked installments' payments and amounts, plus the viewed installment's dates. */
const renderSelectionPanel = (root, args) => {
  const { tmpl, focus, installmentLabel, totalLabel } = args;
  const panel = root.querySelector('#fn-eplan-sel-panel');
  if (!panel || !tmpl) return;
  const sched = new Map(installmentSchedule(tmpl).map((s) => [s.iso, s]));
  const links = tmpl.occurrence_links && typeof tmpl.occurrence_links === 'object' ? tmpl.occurrence_links : {};
  const checked = [...root.querySelectorAll('.eplan-inst-check:checked')].map((cb) => cb.dataset.date).sort();
  const sum = (dates, key) => round2(dates.reduce((s, d) => s + (sched.get(d)?.[key] || 0), 0));
  const payIds = [...new Set(checked.map((d) => links[d]).filter(Boolean).map(String))];
  const missing = payIds.filter((id) => !findLedgerTxn(id) && !ledgerFetchTried.has(id));
  if (missing.length) {
    missing.forEach((id) => ledgerFetchTried.add(id));
    void Promise.all(missing.map((id) => fetchLedgerTxnById(id).catch(() => null)))
      .then(() => renderSelectionPanel(root, args));
  }
  const payments = payIds.map((id) => {
    const covers = Object.keys(links).filter((d) => String(links[d]) === id).sort();
    const coverIdx = covers.map((d) => `#${(sched.get(d)?.index ?? 0) + 1}`).join(', ');
    return `<div class="eplan-sel__pay">
      <button type="button" class="fdoc-chip__open" data-eplan-open-ledger="${esc(id)}" title="View ledger entry">${esc(paymentLabel(findLedgerTxn(id), id))}</button>
      <div class="eplan-sel__meta">${covers.length > 1 ? 'Paid together' : 'Paid'} · covers ${esc(coverIdx)} · planned ${formatMoney(sum(covers, 'planned'))} · paid ${formatMoney(sum(covers, 'paid'))}</div>
      <div class="eplan-sel__actions" data-cap="accounts.plan_edit">
        <button type="button" class="btn btn-outline btn--small" data-eplan-regroup="${esc(`${tmpl.id}|${id}`)}">
          <i class="fa-solid fa-link" aria-hidden="true"></i> Change ledger payment
        </button>
        <button type="button" class="btn btn-outline btn--small btn--danger" data-eplan-unlink="${esc(`${tmpl.id}|${covers[0]}`)}">
          <i class="fa-solid fa-link-slash" aria-hidden="true"></i> Unlink payment
        </button>
      </div>
    </div>`;
  }).join('');
  const unlinkedN = checked.filter((d) => !links[d]).length;
  const focusIso = String(focus?.plan_date || '').slice(0, 10);
  const focusSched = sched.get(focusIso);
  panel.innerHTML = `
    <div class="eplan-sel__head">
      <span class="eplan-sel__count">${checked.length ? `${checked.length} selected` : 'Select installments to see their payments'}</span>
      ${checked.length ? `<span>Planned <strong>${formatMoney(sum(checked, 'planned'))}</strong> · Paid <strong>${formatMoney(sum(checked, 'paid'))}</strong></span>` : ''}
    </div>
    ${payments}
    ${checked.length && unlinkedN ? `<div class="eplan-sel__meta">${unlinkedN} selected with no ledger payment</div>` : ''}
    <dl class="eplan-dl eplan-dl--meta-only eplan-sel__dates">
      <div><dt>Installment</dt><dd>${esc(installmentLabel)}${focusSched ? ` · planned ${formatMoney(focusSched.planned)}` : ''}${esc(totalLabel)}</dd></div>
      <div><dt>Planned for</dt><dd>${esc(fmtDate(focus?.plan_date))}</dd></div>
      <div><dt>Due by</dt><dd>${esc(fmtDate(focus?.due_date || focus?.plan_date))}</dd></div>
      <div><dt>Starts</dt><dd>${esc(fmtDate(focus?.start_date || tmpl.start_date))}</dd></div>
      <div><dt>Ends</dt><dd>${esc(focus?.end_date || tmpl.end_date ? fmtDate(focus?.end_date || tmpl.end_date) : 'Ongoing')}</dd></div>
    </dl>`;
};

/** Action buttons follow the checkbox selection: open rows complete, linked rows unlink. */
const syncSelectedInstallmentsButton = (root) => {
  const checked = [...root.querySelectorAll('.eplan-inst-check:checked')];
  const openN = checked.filter((cb) => cb.dataset.open === '1').length;
  const closedN = checked.length - openN;
  const linkedN = checked.filter((cb) => cb.dataset.open !== '1' && cb.dataset.linked === '1').length;
  const completeBtn = root.querySelector('[data-eplan-complete-occ]');
  if (completeBtn) {
    completeBtn.disabled = openN === 0;
    const label = completeBtn.querySelector('[data-label]');
    if (label) label.textContent = openN > 1 ? `Mark ${openN} complete` : 'Mark complete';
  }
  const unlinkBtn = root.querySelector('[data-eplan-unlink-selected]');
  if (unlinkBtn) {
    unlinkBtn.disabled = closedN === 0;
    const label = unlinkBtn.querySelector('[data-label]');
    if (label) label.textContent = linkedN ? (linkedN > 1 ? `Unlink ${linkedN}` : 'Unlink payment') : (closedN > 1 ? `Reopen ${closedN}` : 'Reopen');
  }
};

const showDetail = async (row) => {
  const body = document.getElementById('fn-eplan-detail-body');
  if (!body || !row) return;
  selectedKey = row.key;

  document.querySelectorAll('.eplan-row--selected').forEach((r) => r.classList.remove('eplan-row--selected'));
  document.querySelectorAll(`.eplan-row[data-eplan-key="${CSS.escape(row.key)}"]`)
    .forEach((r) => r.classList.add('eplan-row--selected'));

  if (row.source === 'oneoff') {
    const done = rowStatusOf(row) === 'done';
    const stored = getItems().find((x) => x.id === row.id) || row;
    const txnId = stored.transaction_id || row.transaction_id || null;
    const financeDocId = stored.finance_document_id || row.finance_document_id || null;

    // Fetch bill on-demand if not in cache
    if (financeDocId) {
      await fetchBillById(financeDocId);
    }

    openDetailModal(row.title || row.description || 'Planned expense');
    body.innerHTML = `
      <p class="eplan-detail__title">${esc(row.title || row.description || 'Planned expense')}</p>
      <dl class="eplan-dl">
        <div class="eplan-dl__block"><dt>What’s it for</dt><dd>${esc(row.description || row.notes || row.title || '—')}</dd></div>
        <div class="eplan-dl__block"><dt>Category</dt><dd>${esc(categoryDisplayLabel(row.cat) || row.cat || '—')}</dd></div>
        <div class="eplan-dl__block"><dt>Vendor</dt><dd>${esc(row.vendor_name || '—')}</dd></div>
        <div class="eplan-dl__block"><dt>Planned</dt><dd>${formatMoney(stored.planned_amount ?? row.amount)}</dd></div>
        <div class="eplan-dl__block"><dt>Paid</dt><dd>${done && (stored.planned_amount != null || txnId) ? formatMoney(row.amount) : '<span class="muted">—</span>'}</dd></div>
        ${linkedLedgerBlock(txnId)}
        ${linkedFinanceDocBlock(financeDocId)}
        ${attachDetailBlock(attachmentsOf(stored))}
        <div class="eplan-dl__meta">
          <div><dt>Type</dt><dd>One-off</dd></div>
          <div><dt>Status</dt><dd>${done ? 'Done' : (rowIsOverdue(row) ? 'Open · overdue' : 'Open')}</dd></div>
          <div><dt>Planned for</dt><dd>${esc(fmtDate(row.plan_date))}</dd></div>
          <div><dt>Due by</dt><dd>${esc(fmtDate(row.due_date || row.plan_date))}</dd></div>
        </div>
      </dl>
      ${detailActionsHtml({
        editAttr: 'data-eplan-edit-item',
        editValue: row.id,
        delAttr: 'data-eplan-del-item',
        delValue: row.id,
        delLabel: 'Remove from plan',
        ...(done
          ? { reopenAttr: 'data-eplan-reopen-item', reopenValue: row.id }
          : {
            completeAttr: 'data-eplan-complete-item',
            completeValue: row.id,
            deferValue: row.id,
          }),
      })}
      ${!done
        ? `<div class="eplan-detail__actions" data-cap="accounts.plan_edit" style="margin-top:0.5rem;">
            <button type="button" class="btn btn-outline btn--small" data-eplan-create-bill-item="${esc(row.id)}">
              <i class="fa-solid fa-file-invoice" aria-hidden="true"></i> Create bill
            </button>
            <button type="button" class="btn btn-outline btn--small" data-eplan-link-item="${esc(row.id)}">
              <i class="fa-solid fa-link" aria-hidden="true"></i> ${txnId ? 'Change ledger link' : 'Link to payment'}
            </button>
          </div>`
        : ''}
      ${done
        ? `<div class="eplan-detail__actions" data-cap="accounts.plan_edit" style="margin-top:0.5rem;">
            <button type="button" class="btn btn-outline btn--small" data-eplan-link-item="${esc(row.id)}">
              <i class="fa-solid fa-link" aria-hidden="true"></i> ${txnId ? 'Change ledger link' : 'Link ledger payment'}
            </button>
          </div>`
        : ''}
    `;
    body.dataset.eplanAttSource = `one:${row.id}`;
    refreshCapabilityGates(body);
    return;
  }

  const tmpl = getRecurring().find((t) => t.id === row.recurring_id);
  const done = rowStatusOf(row) === 'done';
  const txnId = row.transaction_id
    || (tmpl?.occurrence_links && tmpl.occurrence_links[row.plan_date])
    || null;
  const financeDocId = row.finance_document_id
    || (tmpl?.occurrence_finance_docs && tmpl.occurrence_finance_docs[row.plan_date])
    || null;

  // Fetch bill on-demand if not in cache
  if (financeDocId) {
    await fetchBillById(financeDocId);
  }

  const occIndex = row.occ_index != null ? Number(row.occ_index) + 1 : null;
  const termN = row.term_count ?? tmpl?.term_count ?? null;
  const tmplTotal = tmpl?.total_amount != null ? Number(tmpl.total_amount)
    : (termN != null ? round2((parseFloat(tmpl?.amount) || 0) * termN) : null);
  const installmentLabel = occIndex != null && termN
    ? `Installment ${occIndex} of ${termN}`
    : (occIndex != null ? `Installment ${occIndex}` : 'Recurring');
  const totalLabel = tmplTotal != null ? ` of ${formatMoney(tmplTotal)} total` : '';
  const cadenceLabel = `${esc(row.cadence || tmpl?.cadence || '—')} · day ${esc(row.day_of_month ?? tmpl?.day_of_month ?? '—')} · due ${esc(row.due_day_of_month ?? tmpl?.due_day_of_month ?? row.day_of_month ?? '—')}`;
  const statusLabel = done ? 'Done' : (rowIsOverdue(row) ? 'Overdue' : 'Open');
  const statusCls = done ? 'eplan-badge--done' : (rowIsOverdue(row) ? 'eplan-badge--overdue' : 'eplan-badge--open');

  // Installment list — all periods for term'd templates; window around the
  // current index for ongoing templates.
  const completedSet = new Set(
    (Array.isArray(tmpl?.completed_dates) ? tmpl.completed_dates : [])
      .map((d) => String(d).slice(0, 10)),
  );
  const links = tmpl?.occurrence_links && typeof tmpl.occurrence_links === 'object' ? tmpl.occurrence_links : {};
  const docLinks = tmpl?.occurrence_finance_docs && typeof tmpl.occurrence_finance_docs === 'object' ? tmpl.occurrence_finance_docs : {};
  const occAmounts = tmpl?.occurrence_amounts && typeof tmpl.occurrence_amounts === 'object' ? tmpl.occurrence_amounts : {};
  const allDates = tmpl
    ? listOccurrenceDates({
      startDate: String(tmpl.start_date || '').slice(0, 10),
      cadence: tmpl.cadence,
      termCount: termN || 120,
      periodDates: Array.isArray(tmpl.period_dates) ? tmpl.period_dates : null,
    })
    : [];
  let instIdxs = allDates.map((_, i) => i);
  if (!termN && occIndex != null && instIdxs.length > 5) {
    const cur = occIndex - 1;
    instIdxs = instIdxs.slice(Math.max(0, cur - 2), cur + 3);
  } else if (instIdxs.length > 24) {
    const cur = occIndex != null ? occIndex - 1 : 0;
    instIdxs = instIdxs.slice(Math.max(0, cur - 2), cur + 22);
  }
  const todayIso = todayISO();
  const instRows = instIdxs.map((i) => {
    const iso = allDates[i];
    const planned = plannedAmountForIdx(tmpl, i);
    const paid = occAmounts[iso] != null ? round2(occAmounts[iso]) : null;
    const isDone = completedSet.has(iso);
    const isCurrent = iso === String(row.plan_date).slice(0, 10);
    const overdue = !isDone && iso < todayIso;
    const status = isDone ? 'Done' : (overdue ? 'Overdue' : 'Open');
    const chips = [
      links[iso] ? `<button type="button" class="fdoc-chip__open" data-eplan-open-ledger="${esc(links[iso])}" title="View ledger payment">linked</button>` : '',
      docLinks[iso] ? 'doc' : '',
    ].filter(Boolean);
    return `<tr class="eplan-inst-row${isCurrent ? ' eplan-inst-row--current' : ''}${isDone ? ' eplan-inst-row--done' : ''}">
      <td class="eplan-inst-row__idx">${row.recurring_id ? `<input type="checkbox" class="eplan-inst-check" data-date="${esc(iso)}" data-amount="${planned}" data-index="${i + 1}" data-open="${isDone ? '' : '1'}" data-linked="${links[iso] ? '1' : ''}" aria-label="Select installment #${i + 1}"${iso === String(row.plan_date).slice(0, 10) ? ' checked' : ''} />` : ''}#${i + 1}</td>
      <td class="eplan-inst-row__date">${esc(fmtDate(iso))}</td>
      <td class="eplan-inst-row__amt">${formatMoney(planned)}</td>
      <td class="eplan-inst-row__amt">${paid != null ? formatMoney(paid) : (isDone ? formatMoney(planned) : '<span class="muted">—</span>')}</td>
      <td class="eplan-inst-row__status">${isDone ? '✓ ' : ''}${status}${chips.length ? ` · ${chips.join(' · ')}` : ''}${links[iso] && row.recurring_id ? ` <button type="button" class="btn btn-outline btn--small btn--danger eplan-inst-unlink" data-cap="accounts.plan_edit" data-eplan-unlink="${esc(`${row.recurring_id}|${iso}`)}">Unlink</button>` : ''}</td>
    </tr>`;
  }).join('');

  const totalPlanned = round2(instIdxs.reduce((s, i) => s + plannedAmountForIdx(tmpl, i), 0));
  const totalPaid = round2(instIdxs.reduce((s, i) => {
    const iso = allDates[i];
    return s + (occAmounts[iso] != null ? round2(occAmounts[iso]) : (completedSet.has(iso) ? plannedAmountForIdx(tmpl, i) : 0));
  }, 0));

  openDetailModal(row.title || 'Recurring');
  body.innerHTML = `
    <div class="eplan-inst-head">
      <div class="eplan-inst-head__meta">
        <p class="eplan-detail__title">${esc(row.title || 'Recurring')}</p>
        <p class="eplan-inst-head__sub">Recurring · ${cadenceLabel} · ${esc(categoryDisplayLabel(row.cat) || row.cat || '—')}</p>
      </div>
      <span class="eplan-badge ${statusCls}">${statusLabel}</span>
    </div>
    <table class="eplan-inst-list">
      <thead><tr><th>#</th><th>Date</th><th>Planned</th><th>Paid</th><th>Status</th></tr></thead>
      <tbody>${instRows}</tbody>
      <tfoot>
        <tr class="eplan-inst-total">
          <td></td><td>Total</td>
          <td class="eplan-inst-row__amt">${formatMoney(totalPlanned)}</td>
          <td class="eplan-inst-row__amt">${formatMoney(totalPaid)}</td>
          <td></td>
        </tr>
      </tfoot>
    </table>
    <div id="fn-eplan-sel-panel" class="eplan-sel"></div>
    ${row.recurring_id
      ? `<div class="eplan-detail__actions eplan-inst-actions" data-cap="accounts.plan_edit">
          <button type="button" class="btn btn-outline btn--small" data-eplan-complete-occ="${esc(row.recurring_id)}">
            <i class="fa-solid fa-check" aria-hidden="true"></i> <span data-label>Mark complete</span>
          </button>
          <button type="button" class="btn btn-outline btn--small btn--danger" data-eplan-unlink-selected="${esc(row.recurring_id)}">
            <i class="fa-solid fa-link-slash" aria-hidden="true"></i> <span data-label>Unlink payment</span>
          </button>
        </div>`
      : ''}
    ${attachDocsSection(attachmentsOf(tmpl))}
    <dl class="eplan-dl eplan-dl--meta-only">
      ${linkedFinanceDocBlock(financeDocId)}
    </dl>
    ${row.recurring_id
      ? detailActionsHtml({
        editAttr: 'data-eplan-edit-recurring',
        editValue: row.recurring_id,
        delAttr: 'data-eplan-del-recurring',
        delValue: row.recurring_id,
        delLabel: 'Delete template',
        ...(done
          ? {
            reopenAttr: 'data-eplan-reopen-occ',
            reopenValue: `${row.recurring_id}|${row.plan_date}`,
            reopenLabel: 'Reopen this period',
          }
          : {}),
      })
      : ''}
    ${!done && row.recurring_id
      ? `<div class="eplan-detail__actions" data-cap="accounts.plan_edit" style="margin-top:0.5rem;">
          <button type="button" class="btn btn-outline btn--small" data-eplan-create-bill-occ="${esc(`${row.recurring_id}|${row.plan_date}`)}">
            <i class="fa-solid fa-file-invoice" aria-hidden="true"></i> Create bill
          </button>
          <button type="button" class="btn btn-outline btn--small" data-eplan-link-occ="${esc(`${row.recurring_id}|${row.plan_date}`)}">
            <i class="fa-solid fa-link" aria-hidden="true"></i> ${txnId ? 'Change ledger link' : 'Link to payment'}
          </button>
        </div>`
      : ''}
    ${done && row.recurring_id && !txnId
      ? `<div class="eplan-detail__actions" data-cap="accounts.plan_edit" style="margin-top:0.5rem;">
          <button type="button" class="btn btn-outline btn--small" data-eplan-link-occ="${esc(`${row.recurring_id}|${row.plan_date}`)}">
            <i class="fa-solid fa-link" aria-hidden="true"></i> Link ledger payment
          </button>
        </div>`
      : ''}
  `;
  const refreshSelection = () => {
    syncSelectedInstallmentsButton(body);
    renderSelectionPanel(body, { tmpl, focus: row, installmentLabel, totalLabel });
  };
  body.querySelectorAll('.eplan-inst-check').forEach((cb) => cb.addEventListener('change', refreshSelection));
  refreshSelection();
  body.dataset.eplanAttSource = tmpl ? `tmpl:${tmpl.id}` : '';
  refreshCapabilityGates(body);
};

/** Synthetic occurrence row for a template: its first open installment (else the last), so the template opens the installment table. */
const templateFocusRow = (t) => {
  const sched = installmentSchedule(t);
  const pick = sched.find((s) => !s.done) || sched[sched.length - 1];
  if (!pick) return null;
  const dueDay = t.due_day_of_month ?? t.day_of_month;
  return {
    source: 'recurring',
    key: `rec:${t.id}:${pick.iso}`,
    recurring_id: t.id,
    plan_date: pick.iso,
    due_date: dueIsoForPlan(pick.iso, dueDay),
    amount: pick.planned,
    cat: t.cat,
    vendor_name: t.vendor_name,
    description: t.description,
    title: t.title || t.description,
    cadence: t.cadence,
    day_of_month: t.day_of_month,
    due_day_of_month: dueDay,
    start_date: t.start_date,
    end_date: t.end_date,
    term_count: t.term_count || null,
    amount_mode: t.amount_mode || 'per_period',
    occ_index: pick.index,
    status: pick.done ? 'done' : 'planned',
    transaction_id: t.occurrence_links?.[pick.iso] || null,
    finance_document_id: t.occurrence_finance_docs?.[pick.iso] || null,
  };
};

const showTemplateDetail = (t) => {
  const body = document.getElementById('fn-eplan-detail-body');
  if (!body || !t) return;
  selectedKey = `tmpl:${t.id}`;
  const focus = templateFocusRow(t);
  if (focus) {
    void showDetail(focus);
    selectedKey = `tmpl:${t.id}`;
    return;
  }
  document.querySelectorAll('.eplan-row--selected').forEach((r) => r.classList.remove('eplan-row--selected'));
  document.querySelector(`[data-eplan-recurring="${CSS.escape(t.id)}"]`)?.classList.add('eplan-row--selected');
  openDetailModal(t.title || 'Recurring template');
  body.innerHTML = `
    <p class="eplan-detail__title">${esc(t.title)}</p>
    <dl class="eplan-dl">
      <div class="eplan-dl__block"><dt>What’s it for</dt><dd>${esc(t.title)}</dd></div>
      <div class="eplan-dl__block"><dt>Category</dt><dd>${esc(categoryDisplayLabel(t.cat) || t.cat || '—')}</dd></div>
      <div class="eplan-dl__block"><dt>Vendor</dt><dd>${esc(t.vendor_name || '—')}</dd></div>
      <div class="eplan-dl__block"><dt>Amount</dt><dd>${
        t.total_amount != null
          ? `${formatMoney(t.total_amount)} total · ~${formatMoney(t.amount)} / period`
          : `${formatMoney(t.amount)} / period`
      }</dd></div>
      ${attachDetailBlock(attachmentsOf(t))}
      <div class="eplan-dl__meta">
        <div><dt>Type</dt><dd>Recurring template</dd></div>
        <div><dt>Cadence</dt><dd>${esc(t.cadence)} · on day ${esc(t.day_of_month)} · due day ${esc(t.due_day_of_month ?? t.day_of_month)}</dd></div>
        <div><dt>Term</dt><dd>${t.term_count ? `${esc(t.term_count)} period${t.term_count === 1 ? '' : 's'}` : 'Ongoing'}${t.end_date ? ` · ends ${esc(fmtDate(t.end_date))}` : ''}</dd></div>
        <div><dt>Amount mode</dt><dd>${esc(amountModeLabel(t.amount_mode))}</dd></div>
        <div><dt>Starts</dt><dd>${esc(fmtDate(t.start_date))}</dd></div>
        <div><dt>Active</dt><dd>${t.active !== false ? 'Yes' : 'No'}</dd></div>
      </div>
    </dl>
    ${detailActionsHtml({
      editAttr: 'data-eplan-edit-recurring',
      editValue: t.id,
      delAttr: 'data-eplan-del-recurring',
      delValue: t.id,
      delLabel: 'Delete template',
    })}
  `;
  body.dataset.eplanAttSource = `tmpl:${t.id}`;
  refreshCapabilityGates(body);
};

const attachmentsForTimelineRow = (r) => {
  if (r?.source === 'oneoff') {
    return attachmentsOf(getItems().find((x) => x.id === r.id) || r);
  }
  if (r?.recurring_id) {
    return attachmentsOf(getRecurring().find((t) => t.id === r.recurring_id));
  }
  return [];
};

const monthLabel = (y, m) =>
  new Date(y, m, 1).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });

/** Forward months from current month for the expense-plan horizon. */
const buildForwardMonthRange = (count) => {
  const months = [];
  const now = new Date();
  for (let i = 0; i < count; i += 1) {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    months.push({
      y: d.getFullYear(),
      m: d.getMonth(),
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      label: monthLabel(d.getFullYear(), d.getMonth()),
    });
  }
  return months;
};

/** Forward horizon plus any past months that still have incomplete one-offs. */
const buildPlanMonthRange = (count, timeline) => {
  const forward = buildForwardMonthRange(count);
  const byKey = new Map(forward.map((mo) => [mo.key, mo]));
  const now = new Date();
  const curKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  (timeline || []).forEach((item) => {
    const key = monthKeyFromIso(item.plan_date);
    if (!key || byKey.has(key) || key >= curKey) return;
    const [y, m] = key.split('-').map(Number);
    byKey.set(key, {
      y,
      m: m - 1,
      key,
      label: monthLabel(y, m - 1),
    });
  });
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
};

const monthKeyFromIso = (iso) => {
  const s = String(iso || '').slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : '';
};

/** Pivot row identity: one row per one-off, or per recurring template. */
const pivotRowKey = (r) => (
  r.source === 'recurring' && r.recurring_id
    ? `rec:${r.recurring_id}`
    : `one:${r.id || r.key}`
);

const buildMonthPivot = (timeline, months) => {
  const monthIndex = new Map(months.map((mo, i) => [mo.key, i]));
  const rowsMap = new Map();

  timeline.forEach((item) => {
    const mk = monthKeyFromIso(item.plan_date);
    const mi = monthIndex.get(mk);
    if (mi == null) return;
    const key = pivotRowKey(item);
    if (!rowsMap.has(key)) {
      rowsMap.set(key, {
        key,
        label: item.title || item.description || 'Planned',
        cat: item.cat || 'Other',
        catLabel: categoryDisplayLabel(item.cat || 'Other') || item.cat || 'Other',
        source: item.source,
        recurring_id: item.recurring_id || null,
        id: item.id || null,
        sampleKey: item.key,
        cells: months.map(() => 0),
        doneCells: months.map(() => 0),
        total: 0,
        doneTotal: 0,
      });
    }
    const row = rowsMap.get(key);
    const amt = round2(parseFloat(item.amount) || 0);
    const isDone = rowStatusOf(item) === 'done';
    row.cells[mi] = round2(row.cells[mi] + amt);
    if (isDone) row.doneCells[mi] = round2(row.doneCells[mi] + amt);
    row.total = round2(row.total + amt);
    if (isDone) row.doneTotal = round2(row.doneTotal + amt);
  });

  const rows = [...rowsMap.values()].sort((a, b) =>
    String(a.catLabel).localeCompare(String(b.catLabel))
    || b.total - a.total
    || String(a.label).localeCompare(String(b.label)),
  );

  const groups = [];
  const byCat = new Map();
  rows.forEach((r) => {
    const ck = r.cat || 'Other';
    if (!byCat.has(ck)) {
      const g = {
        key: `cat:${ck}`,
        cat: ck,
        label: r.catLabel,
        rows: [],
        cells: months.map(() => 0),
        doneCells: months.map(() => 0),
        total: 0,
        doneTotal: 0,
      };
      byCat.set(ck, g);
      groups.push(g);
    }
    const g = byCat.get(ck);
    g.rows.push(r);
    r.cells.forEach((v, i) => {
      g.cells[i] = round2(g.cells[i] + v);
      g.doneCells[i] = round2(g.doneCells[i] + (r.doneCells[i] || 0));
    });
    g.total = round2(g.total + r.total);
    g.doneTotal = round2(g.doneTotal + (r.doneTotal || 0));
  });

  const colTotals = months.map((_, i) =>
    round2(groups.reduce((s, g) => s + (g.cells[i] || 0), 0)),
  );
  const doneColTotals = months.map((_, i) =>
    round2(groups.reduce((s, g) => s + (g.doneCells[i] || 0), 0)),
  );
  const grandTotal = round2(colTotals.reduce((s, v) => s + v, 0));
  const doneGrandTotal = round2(doneColTotals.reduce((s, v) => s + v, 0));
  const maxCell = Math.max(0, ...rows.flatMap((r) => r.cells), ...colTotals);
  return { groups, rows, colTotals, doneColTotals, grandTotal, doneGrandTotal, maxCell };
};

/** Collapsed category keys in the month pivot (session UI state). */
const collapsedPivotCats = new Set();

const heatClass = (value, maxCell) => {
  if (value <= 0.001 || maxCell <= 0.001) return '';
  const ratio = value / maxCell;
  if (ratio >= 0.66) return ' eplan-pivot-heat--high';
  if (ratio >= 0.33) return ' eplan-pivot-heat--mid';
  return ' eplan-pivot-heat--low';
};

const renderMonthPivot = (timeline) => {
  const el = document.getElementById('fn-eplan-month-pivot');
  const meta = document.getElementById('fn-eplan-pivot-meta');
  if (!el) return;

  const months = buildPlanMonthRange(horizonMonths, timeline);
  const { groups, colTotals, doneColTotals, grandTotal, doneGrandTotal, maxCell } = buildMonthPivot(timeline, months);
  const now = new Date();
  const currentKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const openGrandTotal = round2(grandTotal - doneGrandTotal);

  if (meta) {
    meta.textContent = groups.length
      ? `${groups.length} categor${groups.length === 1 ? 'y' : 'ies'} · ${formatMoney(openGrandTotal)} pending${doneGrandTotal > 0 ? ` · ${formatMoney(doneGrandTotal)} paid` : ''}`
      : 'No planned amounts in this horizon';
  }

  if (!groups.length) {
    el.innerHTML = '<p class="fa-panel__hint">Nothing to pivot yet. Add one-off or recurring spends for this horizon.</p>';
    return;
  }

  const monthTh = (m, i) => {
    const isCurrent = m.key === currentKey;
    return `<th class="fa-num eplan-pivot-month${isCurrent ? ' eplan-pivot-month--current' : ''}" data-month-idx="${i}">
      <span class="eplan-pivot-month__label">${esc(m.label)}</span>
      ${isCurrent ? '<span class="eplan-pivot-month__now">Now</span>' : ''}
    </th>`;
  };

  const amountTd = (v, { strong = false, isCurrent = false, isTotal = false, doneAmt = 0 } = {}) => {
    if (v <= 0.001) {
      return `<td class="fa-num eplan-pivot-cell${isCurrent ? ' eplan-pivot-col--current' : ''}${isTotal ? ' fa-col-total' : ''}"><span class="eplan-pivot-empty">—</span></td>`;
    }
    const allDone = doneAmt > 0.001 && Math.abs(doneAmt - v) < 0.02;
    const heat = allDone ? '' : heatClass(v, maxCell);
    const content = strong ? `<strong>${formatMoney(v)}</strong>` : formatMoney(v);
    const barPct = maxCell > 0 ? Math.max(8, Math.round((v / maxCell) * 100)) : 0;
    // Partial-done cell: split the value open/done.
    const split = !allDone && doneAmt > 0.001
      ? `<span class="eplan-pivot-done-sub">${formatMoney(doneAmt)} paid</span>`
      : '';
    return `<td class="fa-num eplan-pivot-cell${heat}${allDone ? ' eplan-pivot-cell--done' : ''}${isCurrent ? ' eplan-pivot-col--current' : ''}${isTotal ? ' fa-col-total' : ''}">
      <span class="eplan-pivot-val">${content}</span>${split}
      <span class="eplan-pivot-bar" style="width:${barPct}%" aria-hidden="true"></span>
    </td>`;
  };

  const bodyHtml = groups.map((g) => {
    const collapsed = collapsedPivotCats.has(g.key);
    const groupRow = `<tr class="eplan-pivot-group" data-eplan-pivot-group="${esc(g.key)}" title="Click to ${collapsed ? 'expand' : 'collapse'}">
      <td class="eplan-pivot-sticky eplan-pivot-group__label" colspan="1">
        <button type="button" class="eplan-pivot-toggle" aria-expanded="${collapsed ? 'false' : 'true'}">
          <i class="fa-solid fa-chevron-${collapsed ? 'right' : 'down'}" aria-hidden="true"></i>
        </button>
        <strong>${esc(g.label)}</strong>
        <span class="eplan-pivot-group__count">${g.rows.length}</span>
      </td>
      ${g.cells.map((v, i) => amountTd(v, { strong: true, isCurrent: months[i].key === currentKey, doneAmt: g.doneCells[i] })).join('')}
      ${amountTd(g.total, { strong: true, isTotal: true, doneAmt: g.doneTotal })}
    </tr>`;

    if (collapsed) return groupRow;

    const childRows = g.rows.map((r) => {
      const badge = r.source === 'recurring'
        ? '<span class="eplan-badge eplan-badge--recurring">Recurring</span>'
        : '<span class="eplan-badge">One-off</span>';
      return `<tr class="eplan-row eplan-pivot-row eplan-pivot-row--nested" data-eplan-pivot-key="${esc(r.key)}" data-eplan-key="${esc(r.sampleKey)}" title="View details">
        <td class="eplan-col-what eplan-pivot-sticky eplan-pivot-nested-label">
          <div class="eplan-what">${esc(r.label)}</div>
          <div class="eplan-what-meta">${badge}</div>
        </td>
        ${r.cells.map((v, i) => amountTd(v, { isCurrent: months[i].key === currentKey, doneAmt: r.doneCells[i] })).join('')}
        ${amountTd(r.total, { strong: true, isTotal: true, doneAmt: r.doneTotal })}
      </tr>`;
    }).join('');

    return groupRow + childRows;
  }).join('');

  el.innerHTML = `
    <div class="eplan-pivot-shell">
      <table class="fa-pivot-table eplan-month-pivot-table" aria-label="Planned expenses by month">
        <thead>
          <tr>
            <th class="eplan-pivot-sticky eplan-pivot-corner">
              <span class="eplan-pivot-corner__rows">Category / line</span>
              <span class="eplan-pivot-corner__cols">Months →</span>
            </th>
            ${months.map((m, i) => monthTh(m, i)).join('')}
            <th class="fa-num fa-col-total eplan-pivot-total-head">Total</th>
          </tr>
        </thead>
        <tbody>${bodyHtml}</tbody>
        <tfoot>
          <tr class="eplan-pivot-foot">
            <td class="eplan-pivot-sticky"><strong>Monthly total</strong></td>
            ${colTotals.map((v, i) => amountTd(v, { strong: true, isCurrent: months[i].key === currentKey, doneAmt: doneColTotals[i] })).join('')}
            ${amountTd(grandTotal, { strong: true, isTotal: true, doneAmt: doneGrandTotal })}
          </tr>
        </tfoot>
      </table>
    </div>`;

  el.querySelectorAll('[data-eplan-pivot-group]').forEach((tr) => {
    tr.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const key = tr.getAttribute('data-eplan-pivot-group');
      if (!key) return;
      if (collapsedPivotCats.has(key)) collapsedPivotCats.delete(key);
      else collapsedPivotCats.add(key);
      renderMonthPivot(lastTimeline);
    });
  });
};

const renderSummary = (timeline) => {
  const el = document.getElementById('fn-eplan-summary');
  if (!el) return;
  const all = buildTimelineAll();
  const openRows = all.filter((r) => matchesStatusFilter(r, 'open'));
  const overdueRows = all.filter((r) => matchesStatusFilter(r, 'overdue'));
  const doneRows = all.filter((r) => matchesStatusFilter(r, 'done'));
  const openTotal = round2(openRows.reduce((s, r) => s + (r.amount || 0), 0));
  const { book, hasBank, bankBalance, cash, pending } = getBookBalanceSummary();
  const after = round2(book - openTotal);
  const pendingHint = pending.total > 0.009
    ? `${pending.openCount || 0} bill commitment${(pending.openCount || 0) === 1 ? '' : 's'}${pending.unclearedCount ? ` · ${pending.unclearedCount} uncleared` : ''}`
    : 'No open bill commitments loaded';
  const filterCard = (key, icon, label, value, hint, count) => {
    const active = statusFilter === key ? ' ledger-kpi--active' : '';
    return `<button type="button" class="ledger-kpi ledger-kpi--filter${active}" data-eplan-status-filter="${key}" title="Show ${label.toLowerCase()} items">
      <i class="fa-solid ${icon}" aria-hidden="true"></i>
      <div class="ledger-kpi__body">
        <span class="ledger-kpi__label">${label}</span>
        <span class="ledger-kpi__value">${formatMoney(value)}</span>
        <span class="ledger-kpi__hint">${count} item(s)${hint ? ` · ${hint}` : ''}</span>
      </div>
    </button>`;
  };
  el.innerHTML = `
    <div class="ledger-kpi">
      <i class="fa-solid fa-vault" aria-hidden="true"></i>
      <div class="ledger-kpi__body">
        <span class="ledger-kpi__label">Book balance</span>
        <span class="ledger-kpi__value">${formatMoney(book)}</span>
        <span class="ledger-kpi__hint">${hasBank
          ? `${formatMoney(bankBalance)} − ${formatMoney(pending.total)} + ${formatMoney(cash)}`
          : formatMoney(cash)}</span>
        <span class="ledger-kpi__hint">${pendingHint}</span>
      </div>
    </div>
    ${filterCard('open', 'fa-circle-dot', 'Open', openTotal, `${horizonMonths} mo horizon`, openRows.length)}
    ${filterCard('overdue', 'fa-clock', 'Overdue', round2(overdueRows.reduce((s, r) => s + (r.amount || 0), 0)), 'past due unpaid', overdueRows.length)}
    ${filterCard('done', 'fa-check', 'Done', round2(doneRows.reduce((s, r) => s + (r.amount || 0), 0)), 'completed', doneRows.length)}
    ${filterCard('all', 'fa-list', 'All', round2(all.reduce((s, r) => s + (r.amount || 0), 0)), 'everything', all.length)}
    <div class="ledger-kpi">
      <i class="fa-solid fa-scale-balanced" aria-hidden="true"></i>
      <div class="ledger-kpi__body">
        <span class="ledger-kpi__label">After open plan</span>
        <span class="ledger-kpi__value">${formatMoney(after)}</span>
        <span class="ledger-kpi__hint">${after < -0.009 ? 'Shortfall vs book balance' : 'Left if open plan clears'}</span>
      </div>
    </div>
  `;
  // silence unused when filter shows empty timeline
  void timeline;
};

const renderTimeline = (timeline) => {
  const el = document.getElementById('fn-eplan-timeline');
  const meta = document.getElementById('fn-eplan-timeline-meta');
  if (meta) {
    const overdue = timeline.filter((r) => rowIsOverdue(r)).length;
    const filterLabel = statusFilter === 'open' ? 'open'
      : (statusFilter === 'overdue' ? 'overdue'
        : (statusFilter === 'done' ? 'done' : 'all'));
    meta.textContent = overdue && statusFilter !== 'done'
      ? `${timeline.length} ${filterLabel} · ${overdue} overdue`
      : `${timeline.length} ${filterLabel}`;
  }
  if (!el) return;
  if (!timeline.length) {
    el.innerHTML = `<p class="fa-panel__hint">Nothing ${statusFilter === 'all' ? 'planned' : statusFilter} in this horizon yet. Use <strong>Add one-off</strong> or <strong>Add recurring</strong>.</p>`;
    return;
  }
  const showActions = true;
  const rows = timeline.map((r) => {
    const selected = r.key === selectedKey ? ' eplan-row--selected' : '';
    const typeBadge = r.source === 'recurring'
      ? '<span class="eplan-badge eplan-badge--recurring">Recurring</span>'
      : '<span class="eplan-badge">One-off</span>';
    const badge = `${typeBadge}${statusBadgeHtml(r)}`;
    const due = r.due_date || r.plan_date;
    const overdue = rowIsOverdue(r);
    const done = rowStatusOf(r) === 'done';
    const actions = r.source === 'oneoff'
      ? rowActionsHtml({
        editAttr: 'data-eplan-edit-item',
        editValue: r.id,
        delAttr: 'data-eplan-del-item',
        delValue: r.id,
      })
      : rowActionsHtml({
        editAttr: 'data-eplan-edit-recurring',
        editValue: r.recurring_id,
        delAttr: 'data-eplan-del-recurring',
        delValue: r.recurring_id,
      });
    const atts = attachmentsForTimelineRow(r);
    const attBadge = atts.length
      ? `<button type="button" class="fdoc-attach-icon fdoc-attach-icon--count eplan-attach-count-btn" data-eplan-row-preview="${esc(r.key)}" title="${atts.length} file(s)" aria-label="Preview ${atts.length} file(s)"><i class="fa-solid fa-paperclip" aria-hidden="true"></i><span class="fdoc-attach-count">${atts.length}</span></button>`
      : '';
    return `<tr class="eplan-row${selected}${overdue ? ' eplan-row--overdue' : ''}${done ? ' eplan-row--done' : ''}" data-eplan-key="${esc(r.key)}" title="View details">
      <td class="eplan-col-what">
        <div class="eplan-what">${esc(r.title || '—')}</div>
        <div class="eplan-what-meta">${badge}${attBadge}</div>
      </td>
      <td>${esc(categoryDisplayLabel(r.cat) || r.cat || '—')}</td>
      <td class="cash-float-amt">${formatMoney(r.amount)}</td>
      <td>${esc(fmtDate(r.plan_date))}</td>
      <td class="${overdue ? 'eplan-due--late' : ''}">${esc(fmtDate(due))}</td>
      ${actions}
    </tr>`;
  }).join('');
  el.innerHTML = `<table class="fa-pivot-table cash-float-table eplan-table">
    <thead><tr>
      <th class="eplan-col-what">What’s it for</th>
      <th>Category</th>
      <th class="cash-float-amt">Amount</th>
      <th>Planned</th>
      <th>Due by</th>
      ${showActions ? '<th class="eplan-actions" data-cap="accounts.plan_edit"></th>' : ''}
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
  refreshCapabilityGates(el);
};

const renderRecurringList = () => {
  const el = document.getElementById('fn-eplan-recurring-list');
  const meta = document.getElementById('fn-eplan-recurring-meta');
  const rows = getRecurring();
  if (meta) meta.textContent = `${rows.length} template${rows.length === 1 ? '' : 's'}`;
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = '<p class="fa-panel__hint">No recurring templates yet.</p>';
    return;
  }
  const showActions = true;
  el.innerHTML = `<table class="fa-pivot-table cash-float-table eplan-table">
    <thead><tr>
      <th>Title</th><th>Cadence</th><th>Term</th><th class="cash-float-amt">Amount</th><th>Active</th>
      ${showActions ? '<th class="eplan-actions" data-cap="accounts.plan_edit"></th>' : ''}
    </tr></thead>
    <tbody>${rows.map((t) => {
      const termLabel = t.term_count
        ? `${t.term_count}×`
        : 'Ongoing';
      const amtLabel = t.total_amount != null
        ? formatMoney(t.total_amount)
        : formatMoney(t.amount);
      const amtHint = t.total_amount != null
        ? `title="${esc(`${formatMoney(t.amount)} each`)}"`
        : '';
      const atts = attachmentsOf(t);
      const attBtn = atts.length
        ? `<button type="button" class="fdoc-attach-icon fdoc-attach-icon--count eplan-attach-count-btn" data-eplan-tmpl-preview="${esc(t.id)}" title="${atts.length} file(s)" aria-label="Preview ${atts.length} file(s)"><i class="fa-solid fa-paperclip" aria-hidden="true"></i><span class="fdoc-attach-count">${atts.length}</span></button>`
        : '';
      return `<tr class="eplan-row eplan-row--template" data-eplan-recurring="${esc(t.id)}" title="View details">
      <td><span class="eplan-what-meta">${esc(t.title)}${attBtn}</span></td>
      <td>${esc(t.cadence)}</td>
      <td>${esc(termLabel)}</td>
      <td class="cash-float-amt" ${amtHint}>${amtLabel}</td>
      <td>${t.active !== false ? 'Yes' : 'No'}</td>
      ${rowActionsHtml({
        editAttr: 'data-eplan-edit-recurring',
        editValue: t.id,
        delAttr: 'data-eplan-del-recurring',
        delValue: t.id,
      })}
    </tr>`;
    }).join('')}</tbody>
  </table>`;
  refreshCapabilityGates(el);
};

export const renderExpensePlanPage = async () => {
  const horizonEl = document.getElementById('fn-eplan-horizon');
  if (horizonEl && !horizonEl.dataset.touched) {
    horizonEl.value = String(horizonMonths);
  }

  lastTimeline = buildTimeline();
  renderSummary(lastTimeline);
  renderMonthPivot(buildTimelineAll());
  renderTimeline(lastTimeline);
  document.querySelectorAll('#fn-eplan-filter-tabs [data-eplan-status-filter]').forEach((btn) => {
    btn.classList.toggle('eplan-detail-tab--active', btn.getAttribute('data-eplan-status-filter') === statusFilter);
  });
  renderRecurringList();
  refreshCapabilityGates(document.getElementById('fn-subview-expense-plan') || document);

  if (selectedKey) {
    const row = lastTimeline.find((r) => r.key === selectedKey);
    if (row) showDetail(row);
    else if (selectedKey.startsWith('tmpl:')) {
      const t = getRecurring().find((x) => `tmpl:${x.id}` === selectedKey);
      if (t) showTemplateDetail(t);
      else closeDetail();
    } else closeDetail();
  }
};

const saveOneOff = async () => {
  const apt = portalState.access?.activeApartmentId;
  if (!apt) throw new Error('Select an apartment first.');
  const plan_date = document.getElementById('fn-eplan-item-date')?.value;
  const due_date = document.getElementById('fn-eplan-item-due')?.value || plan_date;
  const amount = parseFloat(document.getElementById('fn-eplan-item-amount')?.value || '');
  const cat = document.getElementById('fn-eplan-item-cat')?.value?.trim() || 'Other';
  const description = document.getElementById('fn-eplan-item-desc')?.value?.trim() || '';
  const vendor_name = document.getElementById('fn-eplan-item-vendor')?.value?.trim() || '';
  if (!plan_date || !Number.isFinite(amount)) throw new Error('Planned date and amount are required.');
  if (!description) throw new Error('Say what this expense is for.');

  const result = await postFnMutation('saveExpensePlanItem', {
    apartment_id: apt,
    ...(editingItemId ? { id: editingItemId } : {}),
    plan_date,
    due_date,
    amount,
    ...readTaxAmountTable(oneOffTaxEls()),
    cat,
    description,
    vendor_name,
    status: editingItemId
      ? (getItems().find((x) => x.id === editingItemId)?.status || 'planned')
      : 'planned',
    ...(await attachPayloadFields()),
  });
  if (result.item) applyItemLocally(result.item);

  if (convertFromRecurringId) {
    const dropId = convertFromRecurringId;
    await postFnMutation('deleteExpensePlanRecurring', {
      apartment_id: apt,
      id: dropId,
      preserveAttachments: true,
    });
    removeRecurringLocally(dropId);
    convertFromRecurringId = null;
  }

  closeModal();
  await renderExpensePlanPage();
  if (result.item) {
    const key = `one:${result.item.id}`;
    const row = lastTimeline.find((r) => r.key === key)
      || {
        source: 'oneoff',
        key,
        id: result.item.id,
        plan_date: result.item.plan_date,
        due_date: result.item.due_date || result.item.plan_date,
        amount: result.item.amount,
        cat: result.item.cat,
        vendor_name: result.item.vendor_name,
        description: result.item.description,
        title: result.item.description || result.item.vendor_name || 'Planned',
      };
    await showDetail(row);
  }
};

const saveRecurring = async () => {
  const apt = portalState.access?.activeApartmentId;
  if (!apt) throw new Error('Select an apartment first.');
  const title = document.getElementById('fn-eplan-rec-title')?.value?.trim();
  const cadence = document.getElementById('fn-eplan-rec-cadence')?.value || 'monthly';
  const day_of_month = parseInt(document.getElementById('fn-eplan-rec-day')?.value || '1', 10);
  const due_day_of_month = parseInt(document.getElementById('fn-eplan-rec-due-day')?.value || String(day_of_month), 10);
  const start_date = document.getElementById('fn-eplan-rec-start')?.value || todayISO();
  const cat = document.getElementById('fn-eplan-rec-cat')?.value?.trim() || 'Other';
  const amount_mode = document.getElementById('fn-eplan-rec-amount-mode')?.value || 'per_period';
  const termRaw = document.getElementById('fn-eplan-rec-term')?.value?.trim();
  const term_count = termRaw ? Math.min(120, Math.max(1, parseInt(termRaw, 10) || 0)) : null;
  const amountInput = parseFloat(document.getElementById('fn-eplan-rec-amount')?.value || '');

  if (!title) throw new Error('Title is required.');
  if (!term_count && amount_mode !== 'per_period') {
    throw new Error('Set Term (periods) for lump-sum or manual amounts.');
  }

  let amount = 0;
  let total_amount = null;
  let period_amounts = null;
  let period_percents = null;
  let period_dates = null;

  if (!term_count) {
    // Ongoing — the Total field is the per-period amount (nothing to split).
    if (!Number.isFinite(amountInput) || amountInput <= 0) {
      throw new Error('Amount each period is required.');
    }
    amount = round2(amountInput);
  } else {
    // Term'd — the Total field is the lump sum; rows distribute it.
    if (!Number.isFinite(amountInput) || amountInput <= 0) {
      throw new Error('Total amount is required.');
    }
    total_amount = round2(amountInput);

    // Ensure the schedule reflects current inputs before collecting.
    renderPeriodSchedule();
    if (amount_mode === 'percent_split') {
      period_percents = collectManualPeriodPercents();
      if (period_percents.length !== term_count) period_percents = equalPercents(term_count);
      const pctSum = round2(period_percents.reduce((s, p) => s + p, 0));
      if (Math.abs(pctSum - 100) > 0.05) {
        throw new Error(`Percent weights must total 100% (currently ${pctSum}%).`);
      }
      period_amounts = splitByPercents(total_amount, period_percents);
    } else {
      period_amounts = collectManualPeriodAmounts();
      if (period_amounts.length !== term_count) {
        period_amounts = splitEqualAmounts(total_amount, term_count);
      }
    }
    const rowSum = round2(period_amounts.reduce((s, a) => s + a, 0));
    const delta = round2(rowSum - total_amount);
    if (Math.abs(delta) > 0.05) {
      throw new Error(
        `Period amounts add up to ${formatMoney(rowSum)} — ${delta > 0 ? 'over' : 'short of'} the ${formatMoney(total_amount)} total by ${formatMoney(Math.abs(delta))}. Adjust the rows or the total.`,
      );
    }
    // Reconcile rounding drift into the last row so the stored split sums exactly.
    if (delta !== 0) {
      period_amounts[period_amounts.length - 1] = round2(period_amounts[period_amounts.length - 1] - delta);
    }
    amount = period_amounts[0] || 0;

    const dateOverrides = collectManualPeriodDates();
    period_dates = dateOverrides.some(Boolean) ? dateOverrides : null;
  }

  const end_date = term_count
    ? endDateFromTerm(start_date, cadence, term_count, period_dates)
    : null;

  const existing = editingRecurringId
    ? getRecurring().find((x) => x.id === editingRecurringId)
    : null;

  const { amount: _recTotalInput, ...recTax } = readTaxAmountTable(recTaxEls());
  const result = await postFnMutation('saveExpensePlanRecurring', {
    apartment_id: apt,
    ...(editingRecurringId ? { id: editingRecurringId } : {}),
    title,
    amount,
    ...recTax,
    total_amount,
    amount_mode,
    term_count,
    period_amounts,
    period_percents,
    period_dates,
    completed_dates: existing?.completed_dates || [],
    occurrence_links: existing?.occurrence_links || {},
    cadence,
    day_of_month,
    due_day_of_month,
    start_date,
    end_date,
    cat,
    active: existing ? existing.active !== false : true,
    ...(await attachPayloadFields()),
  });
  if (result.recurring) applyRecurringLocally(result.recurring);

  if (convertFromOneOffId) {
    const dropId = convertFromOneOffId;
    await postFnMutation('deleteExpensePlanItem', {
      apartment_id: apt,
      id: dropId,
      preserveAttachments: true,
    });
    removeItemLocally(dropId);
    convertFromOneOffId = null;
  }

  closeModal();
  const panel = document.getElementById('fn-eplan-templates-panel');
  if (panel) panel.open = true;
  await renderExpensePlanPage();
  if (result.recurring) showTemplateDetail(result.recurring);
};

export const initExpensePlanPage = () => {
  const root = document.getElementById('fn-subview-expense-plan');
  if (!root) {
    renderExpensePlanPage();
    return;
  }
  // Finance shell: rewire on every visit — fragment DOM is fresh each mount.
  if (root.dataset.pageWired === '1') {
    renderExpensePlanPage();
    return;
  }
  root.dataset.pageWired = '1';
  wired = true;

  // Let bill↔ledger mutations refresh the open detail modal/timeline
  // (e.g. after linkFinanceDocuments auto-completes a plan item).
  bindFinanceNewWindow('refreshExpensePlanDetail', () => {
    if (document.getElementById('fn-eplan-detail-modal')?.hidden === false || selectedKey) {
      renderExpensePlanPage();
    }
  });

  wireClassifyCombobox(document.getElementById('fn-eplan-item-cat-wrap'), {
    getOptions: catOptionsList,
  });
  wireClassifyCombobox(document.getElementById('fn-eplan-rec-cat-wrap'), {
    getOptions: catOptionsList,
  });

  wireTaxAmountTable(oneOffTaxEls());
  wireTaxAmountTable(recTaxEls());

  // Keep due day in sync with on-day as a default when user hasn't touched due day.
  document.getElementById('fn-eplan-rec-day')?.addEventListener('input', (e) => {
    const due = document.getElementById('fn-eplan-rec-due-day');
    if (due && !due.dataset.touched) due.value = e.target.value || '1';
    refreshRecurringAmountUi();
  });
  document.getElementById('fn-eplan-rec-due-day')?.addEventListener('input', (e) => {
    e.target.dataset.touched = '1';
  });
  ['fn-eplan-rec-cadence', 'fn-eplan-rec-start', 'fn-eplan-rec-term', 'fn-eplan-rec-amount-mode', 'fn-eplan-rec-amount']
    .forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      const evt = el.tagName === 'SELECT' || el.type === 'date' ? 'change' : 'input';
      el.addEventListener(evt, () => {
        if (id === 'fn-eplan-rec-start') {
          const startVal = el.value;
          if (startVal) {
            const dayNum = Math.min(28, Math.max(1, parseInt(startVal.slice(8, 10), 10) || 1));
            const dayEl = document.getElementById('fn-eplan-rec-day');
            const dueEl = document.getElementById('fn-eplan-rec-due-day');
            if (dayEl) dayEl.value = String(dayNum);
            if (dueEl && !dueEl.dataset.touched) dueEl.value = String(dayNum);
          }
        }
        if (id === 'fn-eplan-rec-term' || id === 'fn-eplan-rec-amount-mode' || id === 'fn-eplan-rec-amount') {
          splitScheduleDirty = false;
          window.__eplanEditingPeriodAmounts = [];
          window.__eplanEditingPeriodPercents = [];
        }
        if (id === 'fn-eplan-rec-term' || id === 'fn-eplan-rec-start' || id === 'fn-eplan-rec-cadence' || id === 'fn-eplan-rec-amount-mode') {
          window.__eplanEditingPeriodDates = [];
        }
        refreshRecurringAmountUi();
      });
    });
  document.getElementById('fn-eplan-item-date')?.addEventListener('change', (e) => {
    const due = document.getElementById('fn-eplan-item-due');
    if (due && !due.dataset.touched) due.value = e.target.value;
  });
  document.getElementById('fn-eplan-item-due')?.addEventListener('change', (e) => {
    e.target.dataset.touched = '1';
  });

  document.getElementById('fn-eplan-horizon')?.addEventListener('change', (e) => {
    e.target.dataset.touched = '1';
    horizonMonths = parseInt(e.target.value, 10) || 6;
    renderExpensePlanPage();
  });

  // Status-filter chip clicks are handled in the root delegated listener below.

  document.getElementById('fn-eplan-add-oneoff')?.addEventListener('click', () => openModal('oneoff'));
  document.getElementById('fn-eplan-add-recurring')?.addEventListener('click', () => openModal('recurring'));
  document.getElementById('fn-eplan-defer-past')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-eplan-defer-past');
    if (!canEditPlan()) {
      alert('You do not have permission to edit the expense plan.');
      return;
    }
    const today = todayISO();
    const pastCount = getItems().filter((i) => {
      if (!isActivePlanItem(i)) return false;
      const plan = String(i.plan_date || '').slice(0, 10);
      const due = String(i.due_date || i.plan_date || '').slice(0, 10);
      return plan < today || due < today;
    }).length;
    if (!pastCount) {
      alert('No incomplete past expenses to defer.');
      return;
    }
    if (!confirm(`Defer ${pastCount} incomplete past expense(s) by 1 month?`)) return;
    void withButtonBusy(btn, 'Deferring…', async () => {
      const result = await postFnMutation('deferExpensePlanItems', {
        apartment_id: portalState.access?.activeApartmentId,
        scope: 'past',
        months: 1,
      });
      (result.items || []).forEach((item) => applyItemLocally(item));
      closeDetail();
      renderExpensePlanPage();
    }).catch((err) => alert(err?.message || 'Could not defer.'));
  });
  document.getElementById('fn-eplan-modal-close')?.addEventListener('click', closeModal);
  document.getElementById('fn-eplan-modal-backdrop')?.addEventListener('click', closeModal);
  document.getElementById('fn-eplan-detail-close')?.addEventListener('click', closeDetail);
  document.getElementById('fn-eplan-detail-backdrop')?.addEventListener('click', closeDetail);

  document.getElementById('fn-eplan-complete-close')?.addEventListener('click', closeCompleteLinkModal);
  document.getElementById('fn-eplan-complete-backdrop')?.addEventListener('click', closeCompleteLinkModal);
  document.getElementById('fn-eplan-complete-search')?.addEventListener('input', () => {
    scheduleCompleteLinkSearch();
  });
  document.getElementById('fn-eplan-complete-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (completeLinkSearchTimer) clearTimeout(completeLinkSearchTimer);
      void runCompleteLinkSearch();
    }
  });
  document.getElementById('fn-eplan-complete-nolink')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-eplan-complete-nolink');
    void withButtonBusy(btn, '…', () => submitCompleteLink(null))
      .catch((err) => alert(err?.message || 'Could not mark complete.'));
  });
  document.getElementById('fn-eplan-complete-list')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-eplan-complete-txn]');
    if (!row) return;
    const txnId = row.getAttribute('data-eplan-complete-txn');
    if (completeLinkCtx?.mode === 'multi' || completeLinkCtx?.kind === 'oneoff') {
      void selectMultiTxn(txnId);
      return;
    }
    void withButtonBusy(row, '…', () => submitCompleteLink(txnId))
      .catch((err) => alert(err?.message || 'Could not link ledger payment.'));
  });
  document.getElementById('fn-eplan-complete-split-save')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-eplan-complete-split-save');
    const run = completeLinkCtx?.mode === 'multi'
      ? submitMultiClose
      : () => submitCompleteLink(completeLinkCtx?.transaction?.id || null);
    void withButtonBusy(btn, 'Saving…', run)
      .catch((err) => alert(err?.message || 'Could not save.'));
  });

  document.getElementById('fn-eplan-item-save')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-eplan-item-save');
    void withButtonBusy(btn, 'Saving…', saveOneOff)
      .catch((err) => alert(err?.message || 'Could not save.'));
  });

  document.getElementById('fn-eplan-rec-save')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-eplan-rec-save');
    void withButtonBusy(btn, 'Saving…', saveRecurring)
      .catch((err) => alert(err?.message || 'Could not save.'));
  });

  document.getElementById('fn-eplan-item-to-recurring')?.addEventListener('click', () => {
    convertOneOffFormToRecurring();
  });
  document.getElementById('fn-eplan-rec-to-oneoff')?.addEventListener('click', () => {
    convertRecurringFormToOneOff();
  });

  const onAttachFilesSelected = (input) => {
    const files = [...(input?.files || [])];
    if (!files.length) return;
    attachDraft.pendingFiles.push(...files);
    input.value = '';
    renderAttachChips();
  };
  document.getElementById('fn-eplan-item-files')?.addEventListener('change', (e) => {
    onAttachFilesSelected(e.target);
  });
  document.getElementById('fn-eplan-rec-files')?.addEventListener('change', (e) => {
    onAttachFilesSelected(e.target);
  });

  const resolveAttachmentsFromSource = (source) => {
    if (!source) return [];
    if (source.startsWith('one:')) {
      return attachmentsOf(getItems().find((x) => x.id === source.slice(4)));
    }
    if (source.startsWith('tmpl:')) {
      return attachmentsOf(getRecurring().find((x) => x.id === source.slice(5)));
    }
    return [];
  };

  root.addEventListener('click', (e) => {
    const statusBtn = e.target.closest('[data-eplan-status-filter]');
    if (statusBtn) {
      e.preventDefault();
      statusFilter = statusBtn.getAttribute('data-eplan-status-filter') || 'open';
      renderExpensePlanPage();
      return;
    }
    const keepOpen = e.target.closest('[data-eplan-keep-open]');
    if (keepOpen) {
      e.preventDefault();
      e.stopPropagation();
      const idx = parseInt(keepOpen.getAttribute('data-eplan-keep-open'), 10) || 0;
      void openPlanAttachments(attachDraft.keepAttachments, idx);
      return;
    }
    const keepIdx = e.target.closest('[data-eplan-keep-idx]');
    if (keepIdx) {
      e.preventDefault();
      e.stopPropagation();
      const idx = parseInt(keepIdx.getAttribute('data-eplan-keep-idx'), 10);
      if (Number.isInteger(idx)) {
        attachDraft.keepAttachments.splice(idx, 1);
        renderAttachChips();
      }
      return;
    }
    const pendIdx = e.target.closest('[data-eplan-pend-idx]');
    if (pendIdx) {
      e.preventDefault();
      e.stopPropagation();
      const idx = parseInt(pendIdx.getAttribute('data-eplan-pend-idx'), 10);
      if (Number.isInteger(idx)) {
        attachDraft.pendingFiles.splice(idx, 1);
        renderAttachChips();
      }
      return;
    }
    const detailAtt = e.target.closest('[data-eplan-detail-att]');
    if (detailAtt) {
      e.preventDefault();
      e.stopPropagation();
      const idx = parseInt(detailAtt.getAttribute('data-eplan-detail-att'), 10) || 0;
      const body = document.getElementById('fn-eplan-detail-body');
      const source = body?.dataset?.eplanAttSource || selectedKey || '';
      const atts = source.startsWith('one:') || source.startsWith('tmpl:')
        ? resolveAttachmentsFromSource(source)
        : attachmentsForTimelineRow(lastTimeline.find((r) => r.key === selectedKey) || { key: selectedKey });
      if (atts.length) void openPlanAttachments(atts, idx);
      return;
    }
    const rowPreview = e.target.closest('[data-eplan-row-preview]');
    if (rowPreview) {
      e.preventDefault();
      e.stopPropagation();
      const key = rowPreview.getAttribute('data-eplan-row-preview');
      const row = lastTimeline.find((r) => r.key === key);
      const atts = attachmentsForTimelineRow(row);
      if (atts.length) void openPlanAttachments(atts, 0);
      return;
    }
    const tmplPreview = e.target.closest('[data-eplan-tmpl-preview]');
    if (tmplPreview) {
      e.preventDefault();
      e.stopPropagation();
      const id = tmplPreview.getAttribute('data-eplan-tmpl-preview');
      const atts = attachmentsOf(getRecurring().find((x) => x.id === id));
      if (atts.length) void openPlanAttachments(atts, 0);
      return;
    }

    const editItem = e.target.closest('[data-eplan-edit-item]');
    if (editItem) {
      e.preventDefault();
      e.stopPropagation();
      openEditOneOff(editItem.getAttribute('data-eplan-edit-item'));
      return;
    }
    const editRec = e.target.closest('[data-eplan-edit-recurring]');
    if (editRec) {
      e.preventDefault();
      e.stopPropagation();
      openEditRecurring(editRec.getAttribute('data-eplan-edit-recurring'));
      return;
    }

    const delItem = e.target.closest('[data-eplan-del-item]');
    if (delItem) {
      e.preventDefault();
      e.stopPropagation();
      if (!canDeletePlan()) {
        alert('You do not have permission to delete expense plan items.');
        return;
      }
      const id = delItem.getAttribute('data-eplan-del-item');
      if (!id || !confirm('Remove this planned item?')) return;
      void withButtonBusy(delItem, '…', async () => {
        await postFnMutation('deleteExpensePlanItem', {
          apartment_id: portalState.access?.activeApartmentId,
          id,
        });
        removeItemLocally(id);
        closeDetail();
        renderExpensePlanPage();
      }).catch((err) => alert(err?.message || 'Could not delete.'));
      return;
    }

    const completeItem = e.target.closest('[data-eplan-complete-item]');
    if (completeItem) {
      e.preventDefault();
      e.stopPropagation();
      const id = completeItem.getAttribute('data-eplan-complete-item');
      const plan = getItems().find((x) => x.id === id)
        || lastTimeline.find((r) => r.id === id);
      if (!id || !plan) return;
      openCompleteLinkModal({ mode: 'complete', kind: 'oneoff', id, plan });
      return;
    }

    const linkItem = e.target.closest('[data-eplan-link-item]');
    if (linkItem) {
      e.preventDefault();
      e.stopPropagation();
      const id = linkItem.getAttribute('data-eplan-link-item');
      const plan = getItems().find((x) => x.id === id)
        || lastTimeline.find((r) => r.id === id);
      if (!id || !plan) return;
      openCompleteLinkModal({ mode: 'link', kind: 'oneoff', id, plan });
      return;
    }

    const reopenItem = e.target.closest('[data-eplan-reopen-item]');
    if (reopenItem) {
      e.preventDefault();
      e.stopPropagation();
      if (!canEditPlan()) {
        alert('You do not have permission to edit the expense plan.');
        return;
      }
      const id = reopenItem.getAttribute('data-eplan-reopen-item');
      if (!id || !confirm('Reopen this expense as open / unpaid? Any ledger link will be cleared.')) return;
      void withButtonBusy(reopenItem, '…', async () => {
        const result = await postFnMutation('reopenExpensePlanItem', {
          apartment_id: portalState.access?.activeApartmentId,
          id,
        });
        if (result.item) applyItemLocally(result.item);
        closeDetail();
        renderExpensePlanPage();
      }).catch((err) => alert(err?.message || 'Could not reopen.'));
      return;
    }

    const unlink = e.target.closest('[data-eplan-unlink]');
    if (unlink) {
      e.preventDefault();
      e.stopPropagation();
      if (!canEditPlan()) {
        alert('You do not have permission to edit the expense plan.');
        return;
      }
      const [recurringId, planDate] = (unlink.getAttribute('data-eplan-unlink') || '').split('|');
      if (!recurringId || !planDate || !confirm('Unlink this ledger payment from the closed installments? They stay marked done, and their paid amounts go back to planned.')) return;
      void withButtonBusy(unlink, '…', async () => {
        const result = await postFnMutation('unlinkExpensePlanOccurrences', {
          apartment_id: portalState.access?.activeApartmentId,
          recurring_id: recurringId,
          plan_date: planDate,
        });
        if (result.recurring) applyRecurringLocally(result.recurring);
        await renderExpensePlanPage();
      }).catch((err) => alert(err?.message || 'Could not unlink payment.'));
      return;
    }

    const regroup = e.target.closest('[data-eplan-regroup]');
    if (regroup) {
      e.preventDefault();
      e.stopPropagation();
      const [recurringId, txnId] = (regroup.getAttribute('data-eplan-regroup') || '').split('|');
      void openRegroupModal(recurringId, txnId).catch((err) => alert(err?.message || 'Could not open ledger payment.'));
      return;
    }

    const completeOcc = e.target.closest('[data-eplan-complete-occ]');
    if (completeOcc) {
      e.preventDefault();
      e.stopPropagation();
      const recurringId = completeOcc.getAttribute('data-eplan-complete-occ') || '';
      const installments = selectedInstallmentsFromDetail({ openOnly: true });
      if (!recurringId || !installments.length) return;
      openCompleteLinkModal({
        mode: 'multi',
        kind: 'recurring',
        id: recurringId,
        plan: multiPlanFor(getRecurring().find((t) => t.id === recurringId), installments),
        installments,
      });
      return;
    }

    const unlinkSelected = e.target.closest('[data-eplan-unlink-selected]');
    if (unlinkSelected) {
      e.preventDefault();
      e.stopPropagation();
      if (!canEditPlan()) {
        alert('You do not have permission to edit the expense plan.');
        return;
      }
      const recurringId = unlinkSelected.getAttribute('data-eplan-unlink-selected') || '';
      const planDates = [...document.querySelectorAll('#fn-eplan-detail-body .eplan-inst-check:checked')]
        .filter((cb) => cb.dataset.open !== '1')
        .map((cb) => cb.dataset.date);
      if (!recurringId || !planDates.length) return;
      if (!confirm(`Reopen ${planDates.length} selected installment(s)? Any ledger payment on them is removed, and every installment that payment covered goes back to open.`)) return;
      void withButtonBusy(unlinkSelected, '…', async () => {
        const result = await postFnMutation('unlinkExpensePlanOccurrences', {
          apartment_id: portalState.access?.activeApartmentId,
          recurring_id: recurringId,
          plan_dates: planDates,
        });
        if (result.recurring) applyRecurringLocally(result.recurring);
        await renderExpensePlanPage();
      }).catch((err) => alert(err?.message || 'Could not unlink payment.'));
      return;
    }

    const linkOcc = e.target.closest('[data-eplan-link-occ]');
    if (linkOcc) {
      e.preventDefault();
      e.stopPropagation();
      const raw = linkOcc.getAttribute('data-eplan-link-occ') || '';
      const [recurringId, planDate] = raw.split('|');
      const plan = lastTimeline.find((r) => r.recurring_id === recurringId && r.plan_date === planDate)
        || { recurring_id: recurringId, plan_date: planDate, amount: 0, title: 'Recurring period' };
      if (!recurringId || !planDate) return;
      openCompleteLinkModal({
        mode: 'link',
        kind: 'recurring',
        id: recurringId,
        planDate,
        plan,
      });
      return;
    }

    const reopenOcc = e.target.closest('[data-eplan-reopen-occ]');
    if (reopenOcc) {
      e.preventDefault();
      e.stopPropagation();
      if (!canEditPlan()) {
        alert('You do not have permission to edit the expense plan.');
        return;
      }
      const raw = reopenOcc.getAttribute('data-eplan-reopen-occ') || '';
      const [recurringId, planDate] = raw.split('|');
      if (!recurringId || !planDate || !confirm('Reopen this period as unpaid? Any ledger link will be cleared.')) return;
      void withButtonBusy(reopenOcc, '…', async () => {
        const result = await postFnMutation('setExpensePlanOccurrenceStatus', {
          apartment_id: portalState.access?.activeApartmentId,
          recurring_id: recurringId,
          plan_date: planDate,
          status: 'planned',
        });
        if (result.recurring) applyRecurringLocally(result.recurring);
        closeDetail();
        renderExpensePlanPage();
      }).catch((err) => alert(err?.message || 'Could not reopen.'));
      return;
    }

    const deferItem = e.target.closest('[data-eplan-defer-item]');
    if (deferItem) {
      e.preventDefault();
      e.stopPropagation();
      if (!canEditPlan()) {
        alert('You do not have permission to edit the expense plan.');
        return;
      }
      const id = deferItem.getAttribute('data-eplan-defer-item');
      const monthsEl = document.querySelector(`[data-eplan-defer-months="${CSS.escape(id)}"]`);
      const months = Math.min(12, Math.max(1, parseInt(monthsEl?.value, 10) || 1));
      if (!id) return;
      void withButtonBusy(deferItem, '…', async () => {
        const result = await postFnMutation('deferExpensePlanItems', {
          apartment_id: portalState.access?.activeApartmentId,
          ids: [id],
          months,
        });
        (result.items || []).forEach((item) => applyItemLocally(item));
        closeDetail();
        renderExpensePlanPage();
      }).catch((err) => alert(err?.message || 'Could not defer.'));
      return;
    }

    const delRec = e.target.closest('[data-eplan-del-recurring]');
    if (delRec) {
      e.preventDefault();
      e.stopPropagation();
      if (!canDeletePlan()) {
        alert('You do not have permission to delete expense plan templates.');
        return;
      }
      const id = delRec.getAttribute('data-eplan-del-recurring');
      if (!id || !confirm('Delete this recurring template? Future planned occurrences will disappear.')) return;
      void withButtonBusy(delRec, '…', async () => {
        await postFnMutation('deleteExpensePlanRecurring', {
          apartment_id: portalState.access?.activeApartmentId,
          id,
        });
        removeRecurringLocally(id);
        closeDetail();
        renderExpensePlanPage();
      }).catch((err) => alert(err?.message || 'Could not delete.'));
      return;
    }

    const pivotRow = e.target.closest('tr.eplan-pivot-row');
    if (pivotRow && !e.target.closest('button')) {
      const pivotKey = pivotRow.dataset.eplanPivotKey || '';
      if (pivotKey.startsWith('rec:')) {
        const templateId = pivotKey.slice(4);
        // Open the first upcoming occurrence detail (not template detail),
        // so users can create bill / mark complete / link to payment per occurrence.
        const occurrence = lastTimeline.find((r) =>
          r.source === 'recurring' &&
          r.recurring_id === templateId &&
          rowStatusOf(r) !== 'done'
        );
        if (occurrence) {
          showDetail(occurrence);
          return;
        }
        // Fall back to template detail if all occurrences are done
        const t = getRecurring().find((x) => x.id === templateId);
        if (t) {
          showTemplateDetail(t);
          return;
        }
      }
      const pivotKeyOf = pivotRow.dataset.eplanKey;
      const hit = lastTimeline.find((r) => r.key === pivotKeyOf) || buildTimelineAll().find((r) => r.key === pivotKeyOf);
      if (hit) showDetail(hit);
      return;
    }

    const row = e.target.closest('tr.eplan-row[data-eplan-key]');
    if (row && !e.target.closest('button')) {
      const key = row.dataset.eplanKey;
      const hit = lastTimeline.find((r) => r.key === key) || buildTimelineAll().find((r) => r.key === key);
      if (hit) showDetail(hit);
      return;
    }
    const openLedgerBtn = e.target.closest('[data-eplan-open-ledger]');
    if (openLedgerBtn) {
      e.preventDefault();
      e.stopPropagation();
      const txnId = openLedgerBtn.getAttribute('data-eplan-open-ledger');
      void (async () => {
        try {
          const txn = await fetchLedgerTxnById(txnId);
          if (!txn) { alert('Could not find the linked ledger entry.'); return; }
          const { ensureFinanceModals } = await import('./accountsChrome.js');
          await ensureFinanceModals();
          window.viewLedgerTxn?.(txn);
        } catch (err) {
          alert(err?.message || 'Could not load the ledger entry.');
        }
      })();
      return;
    }

    const openBillBtn = e.target.closest('[data-eplan-open-bill]');
    if (openBillBtn) {
      e.preventDefault();
      e.stopPropagation();
      const docId = openBillBtn.getAttribute('data-eplan-open-bill');
      void (async () => {
        try {
          const doc = await fetchBillById(docId);
          if (!doc) {
            alert('Could not find the linked bill.');
            return;
          }
          const { openFinanceDocumentModal } = await import('./accountsChrome.js');
          await openFinanceDocumentModal(doc, { readOnly: true });
        } catch (err) {
          alert(err?.message || 'Could not load the bill.');
        }
      })();
      return;
    }

    const createBillItemBtn = e.target.closest('[data-eplan-create-bill-item]');
    if (createBillItemBtn) {
      e.preventDefault();
      e.stopPropagation();
      if (!canEditPlan()) {
        alert('You do not have permission to edit the expense plan.');
        return;
      }
      const id = createBillItemBtn.getAttribute('data-eplan-create-bill-item');
      const plan = getItems().find((x) => x.id === id)
        || lastTimeline.find((r) => r.id === id);
      if (!id || !plan) return;
      void withButtonBusy(createBillItemBtn, '...', async () => {
        await createBillFromPlanItem(plan);
      }).catch((err) => alert(err?.message || 'Could not create bill.'));
      return;
    }

    const createBillOccBtn = e.target.closest('[data-eplan-create-bill-occ]');
    if (createBillOccBtn) {
      e.preventDefault();
      e.stopPropagation();
      if (!canEditPlan()) {
        alert('You do not have permission to edit the expense plan.');
        return;
      }
      const raw = createBillOccBtn.getAttribute('data-eplan-create-bill-occ') || '';
      const [recurringId, planDate] = raw.split('|');
      const plan = lastTimeline.find((r) => r.recurring_id === recurringId && r.plan_date === planDate)
        || { recurring_id: recurringId, plan_date: planDate, amount: 0, title: 'Recurring period' };
      if (!recurringId || !planDate) return;
      void withButtonBusy(createBillOccBtn, '...', async () => {
        await createBillFromPlanItem(plan);
      }).catch((err) => alert(err?.message || 'Could not create bill.'));
      return;
    }

    const tmplRow = e.target.closest('tr[data-eplan-recurring]');
    if (tmplRow && !e.target.closest('button')) {
      const t = getRecurring().find((x) => x.id === tmplRow.dataset.eplanRecurring);
      if (t) showTemplateDetail(t);
    }
  });

  renderExpensePlanPage();
};
