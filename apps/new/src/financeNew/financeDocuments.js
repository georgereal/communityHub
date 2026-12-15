import { financeNewFetch } from './api.js';
import { navigateFinance } from '../financeApp/session.js';
/** Finance-New clone of classic module (financeDocuments.js) — Mongo-backed, isolated DOM (fn-*). */
import { fnFinances, fnLedger, ensureFnClassicShape } from './classicState.js';
import { getFinanceNew } from './state.js';
import { bindFinanceNewWindow } from './windowBridge.js';
/**
 * Bills & receipts — supporting vouchers with R2 attachments, linked to ledger lines.
 * Cash spends link 1→many to a Petty Cash / cash-float funding ledger line.
 */
import { portalState } from '../store.js';
import { logActivity } from '../activityAudit.js';
import {
  normalizeCategoryKey,
  categoryDisplayLabel,
} from '../expenseCategories.js';
import {
  buildCategoryOptions,
  buildSubCategoryOptions,
  registerCustomCategory,
  registerCustomSubCategory,
} from '../classifyOptions.js';
import { postFnMutation, filesToBase64Payload } from './mongoMutations.js';
import { renderFdocColHeader, wireFdocExcelColFilters, fdocServerListParams } from './docsColFilter.js';
import { withButtonBusy } from '../buttonBusy.js';
import { applySavedTransactionLocally } from './ledgerTxnLocal.js';
import { computeCashFloatStore, isBankPettyDeposit, isBankPettyFunding } from './cashFloat.js';
import {
  wireClassifyCombobox,
  setClassifyInputState,
  isExactListMatch,
} from '../classifyCombobox.js';
import {
  canManageFinanceDocs,
  canDeleteFinanceDocs,
  canEnterFinanceDocs,
  isStaffBillsOnly,
} from './financePermissions.js';
import { refreshCapabilityGates } from '../capUi.js';

export { canManageFinanceDocs, canDeleteFinanceDocs, canEnterFinanceDocs, isStaffBillsOnly };

const formatMoney = (n) =>
  `₹${parseFloat(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const todayISO = () => new Date().toISOString().slice(0, 10);

/** List cell: vendor — particulars, without repeating when they match. */
export function formatVendorParticulars(vendor, particular) {
  const v = String(vendor || '').trim();
  const p = String(particular || '').trim();
  if (v && p && v.toLowerCase() !== p.toLowerCase()) return `${v} — ${p}`;
  return v || p || '—';
}

export const applyFinanceDocsStaffMode = () => {
  const root = document.getElementById('fn-subview-finance-docs');
  if (!root) return;
  const staffOnly = isStaffBillsOnly();
  root.classList.toggle('fdoc-staff-mode', staffOnly);
  refreshCapabilityGates(root);
  refreshCapabilityGates(document.getElementById('fn-accounts-header-actions') || document);
};

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/"/g, '&quot;');

export const getFinanceDocuments = () =>
  (fnFinances().financeDocuments || []).filter((d) => d.status !== 'void');

/** Resolve bookkeeping status: unpaid → paid → linked (legacy `open` via payment notes). */
export const bookStatus = (doc) => {
  const raw = String(doc?.status || '').toLowerCase();
  if (raw === 'void') return 'void';
  if (raw === 'linked' || doc?.transaction_id) return 'linked';
  if (raw === 'unpaid' || raw === 'paid') return raw;
  // Legacy open / unknown
  const mode = paymentModeFromNotes(doc?.notes);
  return mode === 'cash' || mode === 'cheque' || mode === 'online' ? 'paid' : 'unpaid';
};

const paymentModeFromNotes = (notes) => {
  const text = String(notes || '').trim();
  if (/^Cheque:\s*.+/i.test(text)) return 'cheque';
  if (/^Online:\s*.+/i.test(text) || /Payment:\s*Online/i.test(text)) return 'online';
  if (/^Payment:\s*Cash$/i.test(text) || text.toLowerCase() === 'cash') return 'cash';
  if (/Payment:\s*Unpaid/i.test(text) || !text) return 'unpaid';
  return 'unknown';
};

/** Unpaid expense bills — still to pay (planned spend). */
export const getOpenExpenseDocuments = () =>
  getFinanceDocuments().filter((d) => d.kind === 'OUT' && bookStatus(d) === 'unpaid');

/** Cheque payment on a bill/receipt (notes: `Cheque: …`). */
export const isChequeFinanceDocument = (doc) =>
  /^Cheque:\s*.+/i.test(String(doc?.notes || '').trim());

/**
 * Cheque ready — cheque written/given, not yet linked to a bank ledger line.
 * (UI label; DB status remains `paid` until linked.)
 */
export const isChequeReadyFinanceDocument = (d) => {
  if (!d || d.kind !== 'OUT') return false;
  const st = bookStatus(d);
  if (st === 'linked' || st === 'void') return false;
  return isChequeFinanceDocument(d);
};

export const getChequeReadyExpenseDocuments = () =>
  getFinanceDocuments().filter(isChequeReadyFinanceDocument);

/**
 * Open commitments for book balance:
 * - unpaid expense bills
 * - cheque-ready bills (cheque given, not linked)
 * Uncleared ledger cheque OUTs are added separately in analytics.
 */
export const isPendingChequeExpenseDocument = (d) => {
  if (!d || d.kind !== 'OUT') return false;
  const st = bookStatus(d);
  if (st === 'linked' || st === 'void') return false;
  return isChequeFinanceDocument(d) || st === 'unpaid';
};

/** @deprecated name — unlinked cheque-ready + unpaid expenses. */
export const getOpenChequeExpenseDocuments = () =>
  getFinanceDocuments().filter(isPendingChequeExpenseDocument);

/** Display label for book status (cheque unlinked → “Cheque ready”, not “Paid”). */
export const bookStatusLabel = (doc) => {
  const st = bookStatus(doc);
  if (st === 'linked') return 'Linked';
  if (st === 'void') return 'Void';
  if (st === 'unpaid') return 'Unpaid';
  if (st === 'paid' && isChequeFinanceDocument(doc)) return 'Cheque ready';
  if (st === 'paid') return 'Paid';
  return st || '—';
};

/** Bills & receipts filtered to unpaid expenses. */
export const focusOpenExpenseBills = () => {
  docsReportFilter = null;
  filterState.kind = 'OUT';
  filterState.status = 'unpaid';
  filterState.pay = 'all';
  filterState.q = '';
  const kindEl = document.getElementById('fn-fdoc-filter-kind');
  const statusEl = document.getElementById('fn-fdoc-filter-status');
  const payEl = document.getElementById('fn-fdoc-filter-pay');
  const searchEl = document.getElementById('fn-fdoc-search');
  if (kindEl) kindEl.value = 'OUT';
  if (statusEl) statusEl.value = 'unpaid';
  if (payEl) payEl.value = 'all';
  if (searchEl) searchEl.value = '';
  invalidateFinanceDocsListCache();
  renderFdocReportBanner();
  navigateFinance('finance-docs');
  renderFinanceDocumentsPage();
};

/** Cheque-ready + unpaid expense bills on Bills & receipts. */
export const focusOpenChequeBills = () => {
  docsReportFilter = { pendingCheques: true, type: 'OUT', label: 'Cheque ready & unpaid (unlinked)' };
  filterState.kind = 'OUT';
  filterState.status = 'all';
  filterState.pay = 'all';
  filterState.q = '';
  const kindEl = document.getElementById('fn-fdoc-filter-kind');
  const statusEl = document.getElementById('fn-fdoc-filter-status');
  const payEl = document.getElementById('fn-fdoc-filter-pay');
  const searchEl = document.getElementById('fn-fdoc-search');
  if (kindEl) kindEl.value = 'OUT';
  if (statusEl) statusEl.value = 'all';
  if (payEl) payEl.value = 'all';
  if (searchEl) searchEl.value = '';
  invalidateFinanceDocsListCache();
  renderFdocReportBanner();
  navigateFinance('finance-docs');
  renderFinanceDocumentsPage();
};

const applyDocLocally = (doc) => {
  if (!fnFinances().financeDocuments) fnFinances().financeDocuments = [];
  const list = fnFinances().financeDocuments;
  const idx = list.findIndex((d) => d.id === doc.id);
  if (idx >= 0) list[idx] = doc;
  else list.unshift(doc);
  // List page cache may be stale relative to mutations
  listPageCache.clear();
  const i = listState.items.findIndex((d) => d.id === doc.id);
  if (i >= 0) listState.items[i] = doc;
  else if (listState.mode === 'forward' && listState.nextOffset === listState.items.length) {
    // New doc — show at top of current forward list
    listState.items.unshift(doc);
    listState.total = (listState.total || 0) + 1;
  }
  aggregatesCache = null;
};

export const refreshFinanceDocumentsAfterSave = (doc) => {
  if (doc) applyDocLocally(doc);
  renderFinanceDocumentsPage();
};

const removeDocLocally = (id) => {
  fnFinances().financeDocuments = (fnFinances().financeDocuments || [])
    .filter((d) => d.id !== id);
  listPageCache.clear();
  listState.items = listState.items.filter((d) => d.id !== id);
  if (listState.total > 0) listState.total -= 1;
  aggregatesCache = null;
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

/** Private R2: short-lived presigned GET via /api/storage (notebook pattern). */
async function signedAttachmentUrl(entry) {
  const key = attachmentKeyOf(entry);
  if (!key) return null;
  if (/^https?:\/\//i.test(key)) return key;
  const res = await fetch('/api/storage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ action: 'createSignedUrl', path: key, expiresIn: 120 }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'Could not open attachment.');
  return json.signedUrl || json.url || null;
}

const unwrapExcelValue = (raw) => {
  if (raw == null) return null;
  if (raw instanceof Date) return raw;
  if (typeof raw !== 'object') return raw;
  if (raw.result != null) return unwrapExcelValue(raw.result);
  if (raw.text != null) return String(raw.text);
  if (Array.isArray(raw.richText)) return raw.richText.map((p) => p?.text || '').join('');
  if (raw.sharedString != null) return String(raw.sharedString);
  if (raw.hyperlink && raw.text) return String(raw.text);
  return null;
};

const cellRaw = (row, colIdx) => {
  if (colIdx == null || !row) return null;
  return unwrapExcelValue(row.getCell(colIdx).value);
};

/** Calendar YYYY-MM-DD from a Date using local components (avoid UTC day-shift). */
const isoDateLocal = (d) => {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

/** Expand 2-digit year → 20xx (petty-cash / bank books use YY). */
const expandYear = (y) => {
  if (y >= 100) return y;
  if (y < 0 || !Number.isFinite(y)) return null;
  return 2000 + y;
};

const calendarDateISO = (year, month, day) => {
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

const parseDateDetailed = (val, preferredOrder = 'ddmm') => {
  const empty = { iso: null, rawText: '', parseType: 'missing', ambiguous: false, order: null };
  const v = unwrapExcelValue(val);
  if (v == null || v === '') return empty;
  if (v instanceof Date) {
    const iso = isoDateLocal(v);
    return { iso, rawText: iso || '', parseType: 'excel-date', ambiguous: false, order: null };
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    // Excel serial date (days since 1899-12-30)
    if (v > 20000 && v < 80000) {
      const utc = Date.UTC(1899, 11, 30) + Math.round(v * 86400000);
      return {
        iso: new Date(utc).toISOString().slice(0, 10),
        rawText: String(v),
        parseType: 'excel-serial',
        ambiguous: false,
        order: null,
      };
    }
    return { ...empty, rawText: String(v), parseType: 'invalid' };
  }
  const s = String(v).trim();
  if (!s || s === '-' || s === '–' || s === '—') return { ...empty, rawText: s };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map((x) => parseInt(x, 10));
    const iso = calendarDateISO(y, m, d);
    return { iso, rawText: s, parseType: iso ? 'iso' : 'invalid', ambiguous: false, order: null };
  }
  // Prefer explicit numeric dates before Date() — "25/07/26" is invalid / wrong under US parse.
  const parts = s.split(/[\/\-.]/).map((x) => x.trim());
  if (parts.length === 3 && parts.every((p) => /^\d{1,4}$/.test(p))) {
    const [a, b, c] = parts.map((x) => parseInt(x, 10));
    // YYYY-MM-DD or YYYY/MM/DD
    if (a > 1000) {
      const iso = calendarDateISO(a, b, c);
      if (iso) return { iso, rawText: s, parseType: 'iso', ambiguous: false, order: 'ymd' };
    }
    // DD/MM/YYYY or DD/MM/YY (Indian bank / cash books)
    const year = expandYear(c);
    const ddmmValid = year && a >= 1 && a <= 31 && b >= 1 && b <= 12 && calendarDateISO(year, b, a);
    const mmddValid = year && b >= 1 && b <= 31 && a >= 1 && a <= 12 && calendarDateISO(year, a, b);
    let order = null;
    if (preferredOrder === 'mmdd') order = mmddValid ? 'mmdd' : (ddmmValid ? 'ddmm' : null);
    else order = ddmmValid ? 'ddmm' : (mmddValid ? 'mmdd' : null);
    if (order) {
      const day = order === 'ddmm' ? a : b;
      const month = order === 'ddmm' ? b : a;
      const iso = calendarDateISO(year, month, day);
      if (iso) {
        return {
          iso,
          rawText: s,
          parseType: 'numeric-text',
          ambiguous: !!(ddmmValid && mmddValid),
          order,
        };
      }
    }
    return { ...empty, rawText: s, parseType: 'invalid' };
  }
  // Named months e.g. "1 Aug 2026"
  if (/[a-z]/i.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      return { iso: isoDateLocal(d), rawText: s, parseType: 'named', ambiguous: false, order: null };
    }
  }
  return { ...empty, rawText: s, parseType: 'invalid' };
};

const parseAmount = (val) => {
  const v = unwrapExcelValue(val);
  if (v == null || v === '') return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.abs(v);
  if (v instanceof Date) return 0;
  const cleaned = String(v).replace(/₹/g, '').replace(/Rs\.?/gi, '').replace(/,/g, '').trim();
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? Math.abs(n) : 0;
};

const cellStr = (cellOrVal) => {
  // Accept either a cell object or a raw/unwrapped value
  const v = cellOrVal && typeof cellOrVal === 'object' && 'value' in cellOrVal
    ? unwrapExcelValue(cellOrVal.value)
    : unwrapExcelValue(cellOrVal);
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).trim();
};

const resolveCat = (raw, kind) => {
  const t = String(raw ?? '').trim();
  if (!t) return kind === 'IN' ? 'Other Income' : 'Other';
  const key = normalizeCategoryKey(t);
  const allowed = buildCategoryOptions(kind === 'IN');
  if (allowed.includes(key)) return key;
  const lower = t.toLowerCase();
  const hit = allowed.find((c) => c.toLowerCase() === lower || categoryDisplayLabel(c).toLowerCase() === lower);
  return hit || t;
};

const filterState = {
  kind: 'all',
  status: 'all',
  pay: 'all',
  q: '',
};

/** Report pivot drill-down applied on Bills (cash expenses matching cat / month). */
let docsReportFilter = null;

/** Page size for infinite-scroll list fetches. */
const FDOC_PAGE_SIZE = 50;

/** Aggregates (KPIs / cash float working set) — session cache until mutation or hard refresh. */
let aggregatesCache = null;
let aggregatesInflight = null;
/** Bump when float total math changes so stale session caches (e.g. doubled −Bills) refresh. */
const FLOAT_TOTALS_VERSION = 2;

/**
 * Seed float aggregates cache from GET /api/finance/vouchers/aggregates
 * (so ledger Petty cash / Wallet Left works without visiting Bills first).
 */
export function hydrateFinanceDocsAggregatesFromApi(json = {}, apartmentId = null) {
  const apt = apartmentId
    || portalState.access?.activeApartmentId
    || getFinanceNew()?.bootApartmentId
    || null;
  if (!json?.summary) return null;
  mergeDocsIntoStore(json.documents || []);
  aggregatesCache = {
    apartmentId: apt,
    summary: json.summary,
    cashDocumentIds: json.cashDocumentIds || [],
    openDocumentIds: json.openDocumentIds || [],
    fundingBillTotals: json.fundingBillTotals || {},
    fundingTransactionIds: json.fundingTransactionIds || Object.keys(json.fundingBillTotals || {}),
    fundingEntries: json.fundingEntries || [],
    floatReady: true,
    commitmentsReady: true,
    floatVersion: FLOAT_TOTALS_VERSION,
    fetchedAt: Date.now(),
  };
  return aggregatesCache;
}

export function getFinanceDocumentsAggregatesCache() {
  return aggregatesCache;
}

/** Infinite-scroll list controller + per-filter page cache. */
const listPageCache = new Map();
let searchDebounceTimer = null;
let scrollObserver = null;

const listState = {
  filterKey: '',
  items: [],
  nextOffset: 0,
  total: 0,
  hasMore: true,
  loading: false,
  mode: 'forward', // 'forward' | 'tail'
  settled: false,
};

/** Adopt the first default vouchers page already fetched by the MPA loader. */
export function hydrateFinanceDocumentsFirstPage(json = {}) {
  const params = fdocServerListParams();
  const defaultParams = params.sort === 'doc_date'
    && params.sort_dir === 'desc'
    && Object.keys(params).every((k) => k === 'sort' || k === 'sort_dir');
  const defaultUiFilters = filterState.kind === 'all'
    && filterState.status === 'all'
    && filterState.pay === 'all'
    && !filterState.q.trim()
    && !docsReportFilter;
  const offset = Number(json.offset) || 0;
  if (!defaultParams || !defaultUiFilters || offset !== 0) return null;

  const docs = (json.rows || json.documents || []).map((v) => {
    const { ledgerEntryId, _schema, _remodeledAt, _id, ...rest } = v || {};
    return {
      ...rest,
      id: rest.id || _id,
      transaction_id: rest.transaction_id || ledgerEntryId || null,
    };
  }).filter((d) => d.id);
  if (!docs.length && !(Number(json.total) === 0)) return null;

  mergeDocsIntoStore(docs);
  const key = fdocFilterKey();
  const total = Number(json.total) || docs.length;
  const page = {
    documents: docs,
    total,
    offset: 0,
    limit: Number(json.limit) || FDOC_PAGE_SIZE,
    hasMore: json.hasMore ?? (docs.length < total),
  };
  listPageCache.set(`${key}@0`, page);
  listState.filterKey = key;
  listState.items = [...docs];
  listState.nextOffset = docs.length;
  listState.total = total;
  listState.hasMore = page.hasMore;
  listState.mode = 'forward';
  listState.loading = false;
  listState.settled = true;
  return listState;
}

const fdocFilterKey = () => {
  const report = docsReportFilter
    ? JSON.stringify({
      type: docsReportFilter.type,
      key: docsReportFilter.key,
      year: docsReportFilter.year,
      month: docsReportFilter.month,
      transactionId: docsReportFilter.transactionId,
      wallet: docsReportFilter.wallet,
      dimension: docsReportFilter.dimension,
      pendingCheques: !!docsReportFilter.pendingCheques,
    })
    : '';
  return [
    filterState.kind,
    filterState.status,
    filterState.pay,
    filterState.q.trim().toLowerCase(),
    report,
    JSON.stringify(fdocServerListParams()),
  ].join('|');
};

const mergeDocsIntoStore = (docs = []) => {
  if (!fnFinances().financeDocuments) fnFinances().financeDocuments = [];
  const list = fnFinances().financeDocuments;
  for (const doc of docs) {
    if (!doc?.id) continue;
    const idx = list.findIndex((d) => d.id === doc.id);
    if (idx >= 0) list[idx] = doc;
    else list.push(doc);
  }
};

const invalidateFinanceDocsListCache = () => {
  listPageCache.clear();
  listState.filterKey = '';
  listState.items = [];
  listState.nextOffset = 0;
  listState.total = 0;
  listState.hasMore = true;
  listState.mode = 'forward';
  listState.settled = false;
};

export const invalidateFinanceDocsCaches = ({ keepStore = true } = {}) => {
  aggregatesCache = null;
  aggregatesInflight = null;
  invalidateFinanceDocsListCache();
  if (!keepStore) fnFinances().financeDocuments = [];
};

const buildFundingBillTotalsFromDocs = (docs = []) => {
  const totals = {};
  let linkedCashAmt = 0;
  let linkedCashCount = 0;
  let openCashAmt = 0;
  let openCashCount = 0;
  const seen = new Set();
  for (const d of docs) {
    if (!d || d.status === 'void' || d.kind !== 'OUT') continue;
    const id = d.id ? String(d.id) : '';
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const notes = String(d.notes || '');
    const isCash = /Payment:\s*Cash/i.test(notes) || notes.trim().toLowerCase() === 'cash';
    if (!isCash) continue;
    const amt = round2(parseFloat(d.amount) || 0);
    const st = String(d.status || '').toLowerCase();
    const linked = st === 'linked' || !!d.transaction_id;
    if (linked && d.transaction_id) {
      const key = String(d.transaction_id);
      totals[key] = round2((totals[key] || 0) + amt);
      linkedCashAmt = round2(linkedCashAmt + amt);
      linkedCashCount += 1;
    } else if (st === 'paid' || st === 'open') {
      openCashAmt = round2(openCashAmt + amt);
      openCashCount += 1;
    }
  }
  return { totals, linkedCashAmt, linkedCashCount, openCashAmt, openCashCount };
};

/** Load every cash expense bill (paginated) so Petty Cash −Bills does not depend on a partial store. */
async function ensureCashDocsForFloat() {
  const apartmentId = portalState.access?.activeApartmentId;
  if (!apartmentId) return [];
  const all = [];
  let offset = 0;
  for (let guard = 0; guard < 40; guard += 1) {
    const result = await postFnMutation('listFinanceDocuments', {
      apartment_id: apartmentId,
      offset,
      limit: 100,
      kind: 'OUT',
      status: 'all',
      pay: 'cash',
      q: '',
    });
    const docs = result.documents || [];
    mergeDocsIntoStore(docs);
    all.push(...docs);
    if (!result.hasMore || !docs.length) break;
    offset += docs.length;
  }
  return all;
}

/** Page unpaid + cheque-ready bills so cash position / book balance are not cash-only after lazy-load. */
async function ensureCommitmentDocsForBalance() {
  const apartmentId = portalState.access?.activeApartmentId;
  if (!apartmentId) return [];
  const queries = [
    { kind: 'OUT', status: 'unpaid', pay: 'all' },
    { kind: 'OUT', status: 'paid', pay: 'cheque' },
  ];
  const all = [];
  for (const filter of queries) {
    let offset = 0;
    for (let guard = 0; guard < 40; guard += 1) {
      const result = await postFnMutation('listFinanceDocuments', {
        apartment_id: apartmentId,
        offset,
        limit: 100,
        kind: filter.kind,
        status: filter.status,
        pay: filter.pay,
        q: '',
      });
      const docs = result.documents || [];
      mergeDocsIntoStore(docs);
      all.push(...docs);
      if (!result.hasMore || !docs.length) break;
      offset += docs.length;
    }
  }
  return all;
}

export async function ensureFinanceDocumentsAggregates({ force = false } = {}) {
  const apartmentId = portalState.access?.activeApartmentId;
  if (!apartmentId) return null;
  const preloadedAggregates = getFinanceNew()?.voucherAggregates;
  if (
    !force
    && preloadedAggregates?.summary
    && (!aggregatesCache || aggregatesCache.apartmentId !== apartmentId)
  ) {
    hydrateFinanceDocsAggregatesFromApi(preloadedAggregates, apartmentId);
  }
  if (
    !force
    && aggregatesCache
    && aggregatesCache.apartmentId === apartmentId
    && aggregatesCache.floatReady
    && aggregatesCache.floatVersion === FLOAT_TOTALS_VERSION
    && aggregatesCache.commitmentsReady
  ) {
    return aggregatesCache;
  }
  if (!force && aggregatesInflight) return aggregatesInflight;

  aggregatesInflight = (async () => {
    const result = await postFnMutation('financeDocumentsAggregates', { apartment_id: apartmentId });
    if (!result?.summary) {
      throw new Error('Voucher aggregates response missing summary.');
    }
    mergeDocsIntoStore(result.documents || []);

    aggregatesCache = {
      apartmentId,
      summary: result.summary,
      cashDocumentIds: result.cashDocumentIds || [],
      openDocumentIds: result.openDocumentIds || [],
      fundingBillTotals: result.fundingBillTotals || {},
      fundingTransactionIds: result.fundingTransactionIds || Object.keys(result.fundingBillTotals || {}),
      fundingEntries: result.fundingEntries || [],
      floatReady: true,
      commitmentsReady: true,
      floatVersion: FLOAT_TOTALS_VERSION,
      fetchedAt: Date.now(),
    };
    try {
      const s = getFinanceNew();
      s.voucherAggregates = {
        ...(s.voucherAggregates || {}),
        summary: result.summary,
        cashDocumentIds: result.cashDocumentIds || [],
        openDocumentIds: result.openDocumentIds || [],
        fundingBillTotals: result.fundingBillTotals || {},
        fundingTransactionIds: result.fundingTransactionIds
          || Object.keys(result.fundingBillTotals || {}),
        fundingEntries: result.fundingEntries || [],
        documents: result.documents || s.voucherAggregates?.documents || [],
      };
      const { persistFinancePackCache } = await import('./packCache.js');
      persistFinancePackCache();
    } catch { /* pack cache is best-effort */ }
    return aggregatesCache;
  })();

  try {
    return await aggregatesInflight;
  } finally {
    aggregatesInflight = null;
  }
}

const fetchFinanceDocsPage = async (offset, { useCache = true } = {}) => {
  const apartmentId = portalState.access?.activeApartmentId;
  if (!apartmentId) {
    return { documents: [], total: 0, offset, limit: FDOC_PAGE_SIZE, hasMore: false };
  }
  const key = `${fdocFilterKey()}@${offset}`;
  if (useCache && listPageCache.has(key)) {
    return listPageCache.get(key);
  }
  const wantsUnlinked = filterState.status === 'unlinked';
  const result = await postFnMutation('listFinanceDocuments', {
    apartment_id: apartmentId,
    offset,
    limit: FDOC_PAGE_SIZE,
    kind: filterState.kind,
    // "unlinked" is not a stored status — it is the server's negative-link
    // query (no transaction_id, status not linked/void), so don't send it as status.
    status: wantsUnlinked ? 'all' : filterState.status,
    ...(wantsUnlinked ? { unlinked: '1' } : {}),
    pay: filterState.pay,
    q: filterState.q,
    ...fdocServerListParams(),
  });
  const page = {
    documents: result.documents || [],
    total: result.total ?? 0,
    offset: result.offset ?? offset,
    limit: result.limit ?? FDOC_PAGE_SIZE,
    hasMore: !!result.hasMore,
  };
  mergeDocsIntoStore(page.documents);
  listPageCache.set(key, page);
  return page;
};

/** Ensure first page (or current filter) is loaded for the Bills table. */
export async function ensureFinanceDocumentsListPage({ reset = false } = {}) {
  const key = fdocFilterKey();
  if (reset || listState.filterKey !== key) {
    listState.filterKey = key;
    listState.items = [];
    listState.nextOffset = 0;
    listState.total = 0;
    listState.hasMore = true;
    listState.mode = 'forward';
    listState.settled = false;
  }
  if (listState.settled && listState.filterKey === key && listState.mode === 'forward') {
    return listState;
  }
  if (listState.loading) return listState;
  return loadMoreFinanceDocuments();
}

export async function loadMoreFinanceDocuments() {
  if (listState.loading || listState.mode !== 'forward' || !listState.hasMore) {
    return listState;
  }
  listState.loading = true;
  try {
    const page = await fetchFinanceDocsPage(listState.nextOffset);
    listState.total = page.total;
    listState.items = listState.items.concat(page.documents);
    listState.nextOffset = listState.nextOffset + page.documents.length;
    listState.hasMore = page.hasMore;
    listState.filterKey = fdocFilterKey();
    listState.settled = true;
  } finally {
    listState.loading = false;
  }
  return listState;
}

/** Column filter / sort changed — reset to first page and repaint. */
export async function refetchFinanceDocsFromFilters() {
  listState.filterKey = '';
  listPageCache.clear();
  await ensureFinanceDocumentsListPage({ reset: true });
  paintFinanceDocumentsTable();
  renderFdocListChrome();
}

/** Prefetch docs linked to ledger rows (badges / open-bill actions). */
export async function ensureFinanceDocsForTransactions(txnIds = [], { force = false } = {}) {
  const ids = [...new Set((txnIds || []).filter(Boolean))];
  if (!ids.length) return [];
  const known = new Set(
    (fnFinances().financeDocuments || [])
      .filter((d) => d.transaction_id && d.status !== 'void')
      .map((d) => d.transaction_id),
  );
  const missing = force ? ids : ids.filter((id) => !known.has(id));
  if (!missing.length) {
    return (fnFinances().financeDocuments || []).filter(
      (d) => ids.includes(d.transaction_id) && d.status !== 'void',
    );
  }
  const apartmentId = portalState.access?.activeApartmentId;
  if (!apartmentId) return [];
  let offset = 0;
  let hasMore = true;
  const collected = [];
  while (hasMore) {
    const page = await postFnMutation('listFinanceDocuments', {
      apartment_id: apartmentId,
      transaction_ids: missing,
      offset,
      limit: FDOC_PAGE_SIZE,
    });
    const docs = page.documents || [];
    collected.push(...docs);
    mergeDocsIntoStore(docs);
    hasMore = !!page.hasMore;
    offset += docs.length;
    if (!docs.length) break;
  }
  return collected;
}

/** Fetch a single doc by id into the store (focus / deep-link). */
export async function ensureFinanceDocumentById(docId) {
  if (!docId) return null;
  const existing = (fnFinances().financeDocuments || []).find((d) => d.id === docId);
  if (existing) return existing;
  const apartmentId = portalState.access?.activeApartmentId;
  if (!apartmentId) return null;
  const page = await postFnMutation('listFinanceDocuments', {
    apartment_id: apartmentId,
    ids: [docId],
    offset: 0,
    limit: 1,
  });
  const doc = (page.documents || [])[0] || null;
  if (doc) mergeDocsIntoStore([doc]);
  return doc;
}

const renderFdocListChrome = () => {
  const meta = document.getElementById('fn-fdoc-meta');
  const sentinel = document.getElementById('fn-fdoc-scroll-sentinel');
  const summary = aggregatesCache?.summary;
  const staffOnly = isStaffBillsOnly();
  const loaded = listState.items.length;
  const total = summary?.total ?? listState.total ?? loaded;

  if (meta) {
    const chip = (label, cls = '') => `<span class="fdoc-meta-chip${cls ? ` ${cls}` : ''}">${esc(label)}</span>`;
    if (staffOnly) {
      meta.innerHTML = chip(`${total} bills`) + chip(`showing ${loaded}`) + chip('add & upload only');
    } else if (summary) {
      meta.innerHTML = chip(`${total} bills`)
        + chip(`showing ${loaded}`)
        + chip(`unpaid ${formatMoney(summary.unpaidOutAmt)}`, 'fdoc-meta-chip--warn')
        + chip(`cheque/paid ${formatMoney(summary.paidOutAmt)}`, 'fdoc-meta-chip--orange')
        + chip(`linked ${formatMoney(summary.linkedOutAmt)}`, 'fdoc-meta-chip--ok');
    } else {
      meta.innerHTML = chip(`${total} bills`) + chip(`showing ${loaded}`);
    }
  }

  const moreBtn = document.getElementById('fn-fdoc-more-btn');
  if (moreBtn) moreBtn.disabled = !!listState.loading;
  if (sentinel) {
    sentinel.hidden = listState.mode !== 'forward' || !listState.hasMore;
    sentinel.textContent = listState.loading ? 'Loading…' : 'Scroll for more';
  }
};

const wireFdocInfiniteScroll = () => {
  const sentinel = document.getElementById('fn-fdoc-scroll-sentinel');
  if (!sentinel) return;
  // Finance shell: re-target per mount — the previous sentinel died with the fragment.
  scrollObserver?.disconnect();
  scrollObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    if (listState.mode !== 'forward' || !listState.hasMore || listState.loading) return;
    void loadMoreFinanceDocuments()
      .then(() => {
        paintFinanceDocumentsTable();
        renderFdocListChrome();
      })
      .catch((err) => console.warn('[fdoc] load more failed:', err?.message || err));
  }, { root: null, rootMargin: '200px', threshold: 0 });
  scrollObserver.observe(sentinel);
};

const docMatchesReportFilter = (d, f) => {
  if (!f || !d) return true;
  if (f.pendingCheques) return isPendingChequeExpenseDocument(d);
  if (f.type === 'OUT' && d.kind !== 'OUT') return false;
  if (f.type === 'IN' && d.kind !== 'IN') return false;
  if (paymentInfo(d).mode !== 'cash') return false;
  // Bills linked to a specific Petty Cash funding bucket (pivot-style drill-down).
  if (f.transactionId) {
    return d.transaction_id === f.transactionId;
  }
  // Cash bills never belong under Bank in Cash / Bank → Category.
  if (f.wallet === 'BANK' || f.key === 'BANK') return false;
  if (f.key && f.key !== '__other__') {
    const dim = f.dimension || 'cat';
    if (dim === 'wallet_cat') {
      if (f.key.includes('|')) {
        const cat = f.key.split('|').slice(1).join('|');
        if (normalizeCategoryKey(d.cat || 'Other') !== cat) return false;
      }
      // else whole Cash group — any cash bill in range matches
    } else {
      let key;
      if (dim === 'sub_category') key = d.sub_category?.trim() || '(none)';
      else if (dim === 'vendor') key = d.vendor_name?.trim() || '(none)';
      else key = normalizeCategoryKey(d.cat || 'Other');
      if (key !== f.key) return false;
    }
  }
  const dateStr = String(d.doc_date || '').slice(0, 10);
  const dt = dateStr ? new Date(`${dateStr}T12:00:00`) : null;
  if (!dt || Number.isNaN(dt.getTime())) return false;
  if (f.year != null && f.month != null) {
    if (dt.getFullYear() !== f.year || dt.getMonth() !== f.month) return false;
  } else if (f.rangeStart != null && f.rangeEnd != null) {
    if (dt < f.rangeStart || dt > f.rangeEnd) return false;
  }
  return true;
};

export const applyFinanceDocsReportFilter = (filter) => {
  docsReportFilter = filter ? { ...filter } : null;
  if (docsReportFilter) {
    filterState.kind = docsReportFilter.type === 'IN' ? 'IN' : 'OUT';
    filterState.pay = 'cash';
    filterState.status = docsReportFilter.transactionId ? 'linked' : (filterState.status || 'all');
    const kindEl = document.getElementById('fn-fdoc-filter-kind');
    const payEl = document.getElementById('fn-fdoc-filter-pay');
    const statusEl = document.getElementById('fn-fdoc-filter-status');
    if (kindEl) kindEl.value = filterState.kind;
    if (payEl) payEl.value = 'cash';
    if (statusEl && docsReportFilter.transactionId) statusEl.value = 'linked';
  }
  invalidateFinanceDocsListCache();
  renderFdocReportBanner();
  renderFinanceDocumentsPage();
};

export const clearFinanceDocsReportFilter = () => {
  docsReportFilter = null;
  void import('./ledgerFilter.js').then(({ persistDocsReportFilter }) => {
    persistDocsReportFilter(null);
  }).catch(() => { /* ignore */ });
  renderFdocReportBanner();
  renderFinanceDocumentsPage();
};

/** Open Bills page and scroll/highlight a document (from ledger cash-bill row). */
export const focusFinanceDocument = async (docId) => {
  if (!docId) return;
  docsReportFilter = null;
  navigateFinance('finance-docs');
  filterState.kind = 'all';
  filterState.status = 'all';
  filterState.pay = 'all';
  filterState.q = '';
  const kindEl = document.getElementById('fn-fdoc-filter-kind');
  const statusEl = document.getElementById('fn-fdoc-filter-status');
  const payEl = document.getElementById('fn-fdoc-filter-pay');
  const searchEl = document.getElementById('fn-fdoc-search');
  if (kindEl) kindEl.value = 'all';
  if (statusEl) statusEl.value = 'all';
  if (payEl) payEl.value = 'all';
  if (searchEl) searchEl.value = '';
  renderFdocReportBanner();
  try {
    await ensureFinanceDocumentById(docId);
    await ensureFinanceDocumentsAggregates();
    await ensureFinanceDocumentsListPage({ reset: true });
  } catch (err) {
    console.warn('[fdoc] focus load failed:', err?.message || err);
  }
  renderFinanceDocumentsPage();
  requestAnimationFrame(() => {
    const row = document.querySelector(`tr.fdoc-row[data-doc-id="${CSS.escape(docId)}"]`);
    if (!row) return;
    row.classList.add('fdoc-row--highlight');
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => row.classList.remove('fdoc-row--highlight'), 2500);
  });
};

const describeDocsReportFilter = (f) => {
  if (!f) return '';
  if (f.pendingCheques) return f.label || 'Cheque ready & unpaid (unlinked bills)';
  const parts = [f.type === 'IN' ? 'Income' : 'Expense', 'cash bills'];
  if (f.transactionId) {
    parts.push(f.label || 'linked to Petty Cash bucket');
  } else if (f.key && f.key !== '__other__') {
    const dim = f.dimension === 'sub_category' ? 'sub-category' : f.dimension === 'vendor' ? 'vendor' : 'category';
    parts.push(`${dim}: ${categoryDisplayLabel(f.key)}`);
  }
  if (f.year != null && f.month != null) {
    parts.push(new Date(f.year, f.month, 1).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }));
  }
  return parts.join(' · ');
};

const renderFdocReportBanner = () => {
  const el = document.getElementById('fn-fdoc-report-banner');
  if (!el) return;
  if (!docsReportFilter) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = `
    <span class="ledger-pivot-banner__label"><i class="fa-solid fa-filter" aria-hidden="true"></i> ${esc(describeDocsReportFilter(docsReportFilter))}</span>
    <span class="ledger-pivot-banner__actions">
      <button type="button" class="btn btn-outline btn--small" id="fn-fdoc-report-back" title="Return to Financial reports">
        <i class="fa-solid fa-arrow-left" aria-hidden="true"></i> Back to reports
      </button>
      <button type="button" class="btn btn-outline btn--small" id="fn-fdoc-report-clear">Clear report filter</button>
    </span>`;
  el.querySelector('#fn-fdoc-report-back')?.addEventListener('click', () => {
    navigateFinance('finance-reports');
  }, { once: true });
  el.querySelector('#fn-fdoc-report-clear')?.addEventListener('click', () => {
    clearFinanceDocsReportFilter();
  }, { once: true });
};

const editing = {
  id: null,
  pendingFiles: [],
  keepAttachments: [],
};

const linkPicker = {
  docIds: [],
  mode: 'cash', // 'cash' | 'cheque' | 'cash-deposit' | 'attach-to-txn'
  search: '',
  includeWalletFloat: true,
  txnId: null,
};

/** Debounce delay for the API-backed link search (attach-to-txn mode). */
const LINK_SEARCH_DEBOUNCE_MS = 3000;
let linkSearchTimer = null;

const fillCatOptions = (kind) => {
  const sel = document.getElementById('fn-fdoc-cat');
  if (!sel) return;
  const isIncome = kind === 'IN';
  let cats = buildCategoryOptions(isIncome);
  if (!isIncome) cats = cats.filter((c) => c !== 'Petty Cash');
  const cur = sel.value;
  if (cur && !cats.includes(cur)) cats = [...cats, cur];
  sel.innerHTML = cats.map((c) =>
    `<option value="${esc(c)}">${esc(categoryDisplayLabel(c))}</option>`,
  ).join('');
  if (cats.includes(cur)) sel.value = cur;
};

const resetForm = () => {
  editing.id = null;
  editing.pendingFiles = [];
  editing.keepAttachments = [];
  const kindEl = document.getElementById('fn-fdoc-kind');
  const dateEl = document.getElementById('fn-fdoc-date');
  const amountEl = document.getElementById('fn-fdoc-amount');
  const vendorEl = document.getElementById('fn-fdoc-vendor');
  const descEl = document.getElementById('fn-fdoc-desc');
  const subEl = document.getElementById('fn-fdoc-sub');
  const filesEl = document.getElementById('fn-fdoc-files');
  if (kindEl) kindEl.value = 'OUT';
  if (dateEl) dateEl.value = todayISO();
  if (amountEl) amountEl.value = '';
  if (vendorEl) vendorEl.value = '';
  if (descEl) descEl.value = '';
  if (subEl) subEl.value = '';
  if (filesEl) filesEl.value = '';
  fillCatOptions('OUT');
  document.getElementById('fn-fdoc-form-title').textContent = 'Edit bill / receipt';
  const form = document.getElementById('fn-fdoc-form');
  if (form) form.hidden = true;
  renderAttachmentChips();
};

const openEdit = (doc) => {
  editing.id = doc.id;
  editing.pendingFiles = [];
  editing.keepAttachments = Array.isArray(doc.attachment_urls) ? [...doc.attachment_urls] : [];
  document.getElementById('fn-fdoc-kind').value = doc.kind === 'IN' ? 'IN' : 'OUT';
  fillCatOptions(doc.kind === 'IN' ? 'IN' : 'OUT');
  document.getElementById('fn-fdoc-date').value = String(doc.doc_date || '').slice(0, 10);
  document.getElementById('fn-fdoc-amount').value = doc.amount ?? '';
  document.getElementById('fn-fdoc-cat').value = doc.cat || '';
  document.getElementById('fn-fdoc-vendor').value = doc.vendor_name || '';
  document.getElementById('fn-fdoc-desc').value = doc.description || '';
  document.getElementById('fn-fdoc-sub').value = doc.sub_category || '';
  document.getElementById('fn-fdoc-form-title').textContent = 'Edit bill / receipt';
  const form = document.getElementById('fn-fdoc-form');
  if (form) form.hidden = false;
  renderAttachmentChips();
  form?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

const renderAttachmentChips = () => {
  const el = document.getElementById('fn-fdoc-attach-list');
  if (!el) return;
  const parts = [];
  editing.keepAttachments.forEach((att, i) => {
    const name = attachmentLabelOf(att, i);
    parts.push(`<span class="fdoc-chip"><button type="button" class="fdoc-chip__open" data-keep-open="${i}">${esc(name)}</button> <button type="button" data-keep-idx="${i}" aria-label="Remove">×</button></span>`);
  });
  editing.pendingFiles.forEach((file, i) => {
    parts.push(`<span class="fdoc-chip fdoc-chip--new">${esc(file.name)} <button type="button" data-pend-idx="${i}" aria-label="Remove">×</button></span>`);
  });
  el.innerHTML = parts.length ? parts.join('') : '<span class="fa-panel__hint">No attachments yet (stored in private R2).</span>';
};

async function saveDocumentFromForm() {
  const kind = document.getElementById('fn-fdoc-kind')?.value === 'IN' ? 'IN' : 'OUT';
  const doc_date = document.getElementById('fn-fdoc-date')?.value;
  const amount = parseFloat(document.getElementById('fn-fdoc-amount')?.value || '0');
  const cat = document.getElementById('fn-fdoc-cat')?.value || (kind === 'IN' ? 'Other Income' : 'Other');
  const vendor_name = document.getElementById('fn-fdoc-vendor')?.value?.trim() || null;
  const description = document.getElementById('fn-fdoc-desc')?.value?.trim() || null;
  const sub_category = document.getElementById('fn-fdoc-sub')?.value?.trim() || null;

  if (!doc_date) throw new Error('Date is required.');
  if (!(amount > 0)) throw new Error('Enter a valid amount.');
  if (kind === 'OUT' && !vendor_name) throw new Error('Vendor is required for expenses.');

  const existing = editing.id
    ? (fnFinances().financeDocuments || []).find((d) => d.id === editing.id)
    : null;
  const original = Array.isArray(existing?.attachment_urls) ? existing.attachment_urls : [];
  const keepKeys = new Set(editing.keepAttachments.map(attachmentKeyOf).filter(Boolean));
  const removeAttachments = original.filter((a) => !keepKeys.has(attachmentKeyOf(a)));

  const result = await postFnMutation('saveFinanceDocument', {
    document: {
      id: editing.id || undefined,
      kind,
      doc_date,
      amount: round2(amount),
      cat,
      vendor_name,
      description,
      sub_category,
      transaction_id: existing?.transaction_id || null,
      source: existing?.source || 'manual',
    },
    keepAttachments: editing.keepAttachments,
    removeAttachments,
    newAttachmentFiles: await filesToBase64Payload(editing.pendingFiles),
  });

  applyDocLocally(result.document);
  resetForm();
  renderFinanceDocumentsPage();
  void logActivity({
    entityType: 'VOUCHER',
    entityId: result.document?.id || editing.id || 'voucher',
    action: editing.id ? 'UPDATE' : 'CREATE',
    summary: `${editing.id ? 'Updated' : 'Added'} ${kind === 'IN' ? 'income' : 'expense'} voucher ₹${round2(amount)}`,
    newData: { kind, amount: round2(amount), cat, vendor_name },
  });
}

const isFundingLedgerTxn = (t) => {
  if (!t || t.excluded_from_ledger) return false;
  if (t.exclude_from_cash_float) return false;
  if (t.is_cash_float) return true;
  if (normalizeCategoryKey(t.cat) === 'Petty Cash') return true;
  return isBankPettyFunding(t);
};

/**
 * All funding ledger entries — the loaded txns page plus
 * aggregatesCache.fundingEntries (unpaginated, from voucher aggregates).
 * fnFinances().txns only holds ~50 rows, so buckets outside the page
 * would vanish from the link dialog and break the carry-forward chain.
 */
const allFundingLedgerTxns = () => {
  const txns = fnFinances().txns || [];
  const seen = new Set(txns.map((t) => String(t?.id || '')));
  const supplement = (aggregatesCache?.fundingEntries || [])
    .filter((e) => !seen.has(String(e?.id || '')));
  return [...txns, ...supplement]
    .filter(isFundingLedgerTxn)
    .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
};

/** Linked ledger line eligible for the Bills & Receipts wallet (cash-float) action. */
const canMarkLinkedTxnAsCashFloat = (t) => {
  if (!t || t.excluded_from_ledger) return false;
  if (t.is_cash_float || t.exclude_from_cash_float) return true;
  if (isBankPettyFunding(t)) return true;
  return t.type === 'OUT' && String(t.wallet || 'CASH').toUpperCase() === 'BANK';
};

const isLinkedTxnCashFloatActive = (t) =>
  !!(t?.is_cash_float && !t?.exclude_from_cash_float) || isBankPettyFunding(t);

const linkedCashTotalForTxn = (txnId) => {
  if (!txnId) return 0;
  const key = String(txnId);
  const fromAgg = aggregatesCache?.fundingBillTotals?.[key];
  if (fromAgg != null && Number.isFinite(Number(fromAgg))) return round2(Number(fromAgg));
  return round2(
    getFinanceDocuments()
      .filter((d) => String(d.transaction_id || '') === key && d.kind === 'OUT' && paymentInfo(d).mode === 'cash')
      .reduce((s, d) => s + (parseFloat(d.amount) || 0), 0),
  );
};

/** Negative opening = prior / untracked spend that must consume oldest bucket capacity first. */
const openingDeficitOf = (openingAmt) => round2(Math.max(0, -(Number(openingAmt) || 0)));

/**
 * Running cash through buckets (oldest → newest):
 *   carryIn (can be −ve) + bucket − linked bills = carryOut (can be −ve into next month).
 * Bills stay on their linked bucket; overspend is pocket/float shortfall carried forward.
 * No whole-bill forced moves — a month can finish negative.
 */
const planCashFloatBucketAllocation = (funding, openingAmt = getCashFloatOpeningConfig().amount) => {
  const list = [...(funding || [])].sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || '')),
  );

  const startCarry = openingAmt != null && Number.isFinite(Number(openingAmt))
    ? round2(Number(openingAmt))
    : 0;

  let carry = startCarry;
  const rows = [];

  for (const t of list) {
    const amt = Math.abs(parseFloat(t.amount) || 0);
    const carryIn = carry;
    const linkedBills = linkedCashTotalForTxn(t.id);
    const remaining = round2(carryIn + amt - linkedBills);
    // Prior shortfall absorbed into this bucket (up to bucket size), plus this month's bills.
    const broughtForward = carryIn < -0.009 ? round2(-carryIn) : 0;
    const effectiveUsed = round2(broughtForward + linkedBills);
    const pct = amt > 0 ? Math.min(100, Math.round((Math.min(effectiveUsed, amt) / amt) * 100)) : 0;
    const overdrawn = remaining < -0.009;

    rows.push({
      t,
      id: t.id,
      amt,
      carryIn,
      linkedBills,
      openingHit: broughtForward,
      billRoom: round2(Math.max(0, amt - broughtForward)),
      billUsed: linkedBills,
      assignedDocs: [],
      effectiveUsed,
      remaining,
      full: remaining <= 0.009,
      overdrawn,
      isUnused: effectiveUsed <= 0.009 && remaining > 0.009,
      pct: overdrawn ? 100 : pct,
    });

    carry = remaining;
  }

  const finalCarry = carry;
  const effectiveUnused = round2(Math.max(0, finalCarry));
  const openingAbsorbed = openingDeficitOf(openingAmt);
  const billsTotal = round2(rows.reduce((s, r) => s + r.linkedBills, 0));
  const funded = round2(rows.reduce((s, r) => s + r.amt, 0));
  // Used across the run = opening deficit + all bills (matches funded − final unused when final ≥ 0).
  const effectiveUsedTotal = round2(openingAbsorbed + billsTotal);

  return {
    rows,
    byTxnId: new Map(rows.map((r) => [r.id, r])),
    moves: [],
    effectiveUnused,
    effectiveUsedTotal: funded > 0 ? round2(funded - effectiveUnused) : effectiveUsedTotal,
    openingAbsorbed,
    finalCarry,
    deficit: openingAbsorbed,
  };
};

const fundingBucketOf = (txnId) => {
  const t = allFundingLedgerTxns().find((x) => x.id === txnId)
    || (fnFinances().txns || []).find((x) => x.id === txnId);
  if (!t) return null;
  const plan = planCashFloatBucketAllocation(allFundingLedgerTxns());
  const row = plan.byTxnId.get(txnId);
  if (row) {
    return {
      t,
      amt: row.amt,
      linked: row.linkedBills,
      // Room for new links = positive carry-out only (overdrawn months are full).
      remaining: round2(Math.max(0, row.remaining)),
      full: row.remaining <= 0.009,
      openingHit: row.openingHit,
    };
  }
  const amt = Math.abs(parseFloat(t.amount) || 0);
  const linked = linkedCashTotalForTxn(txnId);
  const remaining = round2(amt - linked);
  return { t, amt, linked, remaining, full: remaining <= 0.009, openingHit: 0 };
};

/** Fit selected cash bills into a funding bucket without exceeding remaining capacity. */
const fitCashDocsToBucket = (docs, remaining) => {
  const room = round2(Math.max(0, remaining));
  const ordered = [...docs].sort((a, b) => {
    const da = String(a.doc_date || '');
    const db = String(b.doc_date || '');
    if (da !== db) return da.localeCompare(db);
    return (parseFloat(a.amount) || 0) - (parseFloat(b.amount) || 0);
  });
  const fit = [];
  const overflow = [];
  let used = 0;
  for (const doc of ordered) {
    const amt = round2(parseFloat(doc.amount) || 0);
    if (amt <= 0) {
      overflow.push(doc);
      continue;
    }
    if (round2(used + amt) <= room + 0.009) {
      fit.push(doc);
      used = round2(used + amt);
    } else {
      overflow.push(doc);
    }
  }
  return { fit, overflow, used, room };
};

const docsLinkMode = (docs) => {
  const modes = new Set(docs.map((d) => paymentInfo(d).mode));
  const kinds = new Set(docs.map((d) => d.kind));
  const ledgerPay = [...modes].every((m) => m === 'unpaid' || m === 'unknown' || m === 'online' || m === 'cheque');
  if (ledgerPay && !modes.has('cash')) return 'cheque';
  if (modes.has('cheque') && !modes.has('cash')) return 'cheque';
  if (modes.has('cash') && modes.has('cheque')) return 'cheque';
  if (modes.has('cash')) {
    if (kinds.has('IN') && kinds.has('OUT')) return 'mixed-cash';
    if (kinds.has('IN')) return 'cash-deposit';
    return 'cash';
  }
  return 'cheque';
};

const ledgerCandidatesForCashLink = () => {
  const funding = allFundingLedgerTxns();
  const plan = planCashFloatBucketAllocation(funding);
  return funding
    .map((t) => {
      const row = plan.byTxnId.get(t.id);
      const amt = row?.amt ?? Math.abs(parseFloat(t.amount) || 0);
      const linked = row?.linkedBills ?? linkedCashTotalForTxn(t.id);
      const remaining = row
        ? round2(Math.max(0, row.remaining))
        : round2(amt - linked);
      return {
        t,
        linked,
        remaining,
        amt,
        full: remaining <= 0.009,
        openingHit: row?.openingHit || 0,
      };
    })
    // Oldest open bucket first — fill month-on-month (bills may land on the next month).
    .sort((a, b) => {
      if (a.full !== b.full) return a.full ? 1 : -1;
      return String(a.t.date || '').localeCompare(String(b.t.date || ''));
    });
};

/** Bank deposits that take cash off the desk (link cash receipts and/or wallet float here). */
const ledgerCandidatesForCashDeposit = async (docs, query) => {
  const q = String(query || '').trim().toLowerCase();
  const primary = docs[0];
  const docAmt = docs.length === 1 ? (parseFloat(primary?.amount) || 0) : 0;
  const selectedTotal = round2(docs.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));

  // Server-side search over the full ledger — not just the loaded page.
  const json = await financeNewFetch('/api/finance/ledger', {
    query: {
      q,
      type: 'IN',
      wallet: 'BANK',
      no_vouchers: '1',
      limit: 80,
      offset: 0,
    },
  });
  const txns = (Array.isArray(json.rows) ? json.rows : (Array.isArray(json.entries) ? json.entries : []))
    .filter((t) => !t.excluded_from_ledger);

  const scored = txns.map((t) => {
    const hay = [
      t.bank_reference,
      t.description,
      t.vendor_name,
      t.vendor_invoice,
      t.cat,
      categoryDisplayLabel(t.cat),
    ].join(' ').toLowerCase();
    let score = 1;
    if (q) {
      if (hay.includes(q)) score += 40;
      const ref = String(t.bank_reference || '').toLowerCase();
      if (ref && (ref === q || ref.includes(q) || q.includes(ref))) score += 50;
      q.split(/\s+/).filter(Boolean).forEach((tok) => {
        if (tok.length >= 2 && hay.includes(tok)) score += 8;
      });
    }
    const txnAmt = Math.abs(parseFloat(t.amount) || 0);
    if (docAmt > 0 && Math.abs(txnAmt - docAmt) < 0.02) score += 35;
    else if (selectedTotal > 0 && Math.abs(txnAmt - selectedTotal) < 0.02) score += 30;
    else if (selectedTotal > 0 && txnAmt > 0 && Math.abs(txnAmt - selectedTotal) / Math.max(txnAmt, selectedTotal) < 0.05) score += 15;
    return { t, score };
  });

  return scored
    .sort((a, b) => String(b.t.date || '').localeCompare(String(a.t.date || '')) || b.score - a.score)
    .slice(0, 40)
    .map((x) => x.t);
};

const walletLeftAvailable = () => {
  const s = computeBillsCashFloatSummary();
  return Math.max(0, s.unused || 0);
};

/** How a bank deposit splits across selected receipts + optional wallet float. */
const depositAllocation = (txn, docs, { includeWalletFloat = true, walletLeft = walletLeftAvailable() } = {}) => {
  const depositAmt = round2(Math.abs(parseFloat(txn?.amount) || 0));
  const receiptsAmt = round2(docs.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
  // Receipts being deposited are part of current Left — float can use the rest.
  const floatCap = round2(Math.max(0, walletLeft - receiptsAmt));
  const shortfall = round2(Math.max(0, depositAmt - receiptsAmt));
  const fromWallet = includeWalletFloat ? round2(Math.min(shortfall, floatCap)) : 0;
  const uncovered = round2(Math.max(0, shortfall - fromWallet));
  const covered = round2(receiptsAmt + fromWallet);
  return { depositAmt, receiptsAmt, fromWallet, uncovered, covered, floatCap };
};

const linkedLedgerTxnIds = () => {
  const ids = new Set();
  (fnFinances().financeDocuments || []).forEach((d) => {
    if (!d || d.status === 'void') return;
    if (d.transaction_id && (bookStatus(d) === 'linked' || d.status === 'linked')) {
      ids.add(String(d.transaction_id));
    }
  });
  (fnFinances().txns || []).forEach((t) => {
    if (Array.isArray(t.voucherIds) && t.voucherIds.length) ids.add(String(t.id));
  });
  return ids;
};

const ledgerCandidatesForChequeSearch = async (docs, query) => {
  const q = String(query || '').trim().toLowerCase();
  const primary = docs[0];
  const chequeHint = paymentInfo(primary).mode === 'cheque'
    ? String(paymentInfo(primary).short || '').toLowerCase()
    : '';
  const docAmt = docs.length === 1 ? (parseFloat(primary?.amount) || 0) : 0;
  const wantType = primary?.kind === 'IN' ? 'IN' : 'OUT';
  const taken = linkedLedgerTxnIds();
  const needle = q || chequeHint;
  if (!needle && !docAmt) return [];

  // Server-side search over the full ledger — not just the loaded page.
  const json = await financeNewFetch('/api/finance/ledger', {
    query: {
      q: needle || '',
      type: wantType,
      no_vouchers: '1',
      limit: 80,
      offset: 0,
    },
  });
  const rows = Array.isArray(json.rows) ? json.rows : (Array.isArray(json.entries) ? json.entries : []);

  const scored = rows
    .filter((t) => !t.excluded_from_ledger && !taken.has(String(t.id)))
    .map((t) => {
      const hay = [
        t.bank_reference,
        t.description,
        t.vendor_name,
        t.vendor_invoice,
        t.cat,
        categoryDisplayLabel(t.cat),
      ].join(' ').toLowerCase();
      let score = 0;
      if (needle) {
        if (hay.includes(needle)) score += 40;
        const ref = String(t.bank_reference || '').toLowerCase();
        if (ref && (ref === needle || ref.includes(needle) || needle.includes(ref))) score += 50;
        needle.split(/\s+/).filter((tok) => tok.length >= 4).forEach((tok) => {
          if (hay.includes(tok)) score += 8;
        });
      }
      const txnAmt = Math.abs(parseFloat(t.amount) || 0);
      if (docAmt > 0 && Math.abs(txnAmt - docAmt) < 0.02) score += 35;
      else if (docAmt > 0 && txnAmt > 0 && Math.abs(txnAmt - docAmt) / docAmt < 0.02) score += 20;
      if (score > 0 && (t.wallet || 'CASH') === 'BANK') score += 5;
      return { t, score };
    });
  // No score-based dropping — the server already filtered these rows by q
  // (including wildcard and date/month/range syntax, which never score here).
  // Score is ranking only; filtering again would lose valid matches.

  return scored
    .sort((a, b) => String(b.t.date || '').localeCompare(String(a.t.date || '')) || b.score - a.score)
    .slice(0, 40)
    .map((x) => x.t);
};

const renderLinkCandidateRows = (candidates, {
  cashMode = false,
  depositMode = false,
  selectedTotal = 0,
  docs = [],
} = {}) => {
  if (!candidates.length) {
    if (cashMode) {
      return '<p class="fa-panel__hint">No Petty Cash funding lines found. Mark a bank Petty Cash withdrawal on the Ledger (wallet icon), then link here — oldest bucket first.</p>';
    }
    if (depositMode) {
      return '<p class="fa-panel__hint">No bank credits found. Add or import the deposit on the Ledger (BANK income), then link receipts and/or wallet float here.</p>';
    }
    return '<p class="fa-panel__hint">Type a cheque number, vendor, or amount to find the matching ledger row.</p>';
  }
  const walletLeft = depositMode ? walletLeftAvailable() : 0;
  return candidates.map((item) => {
    const t = cashMode ? item.t : item;
    const d = t.date
      ? new Date(t.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
      : '—';
    if (cashMode) {
      const full = item.full || item.remaining <= 0.009;
      const canTake = !full && selectedTotal > 0 && selectedTotal - item.remaining > 0.009;
      const statusBadge = full
        ? '<span class="fdoc-status fdoc-status--full">Full</span>'
        : `<span class="fdoc-status fdoc-status--linked">Left ${formatMoney(item.remaining)}</span>`;
      const warn = canTake
        ? `<span class="fdoc-status fdoc-status--open">Selected ${formatMoney(selectedTotal)} &gt; left — will only allocate what fits</span>`
        : '';
      const disabled = full ? 'disabled aria-disabled="true"' : '';
      const rowClass = full ? 'fdoc-link-row fdoc-link-row--disabled' : 'fdoc-link-row';
      return `<button type="button" class="${rowClass}" data-link-txn="${esc(t.id)}" ${disabled}>
        <span class="fdoc-link-row__main">${esc(d)} · ${esc(categoryDisplayLabel(t.cat))} · Bucket ${formatMoney(item.amt)}</span>
        <span class="fdoc-link-row__sub">${esc((t.description || t.vendor_name || '').slice(0, 80))}
          <span class="fdoc-chip">Used ${formatMoney(item.linked)}</span> ${statusBadge} ${warn}</span>
      </button>`;
    }
    if (depositMode) {
      const split = depositAllocation(t, docs, {
        includeWalletFloat: linkPicker.includeWalletFloat,
        walletLeft,
      });
      const bits = [
        docs.length ? `<span class="fdoc-chip">Receipts ${formatMoney(split.receiptsAmt)}</span>` : '',
        split.fromWallet > 0 ? `<span class="fdoc-chip">Wallet ${formatMoney(split.fromWallet)}</span>` : '',
        split.uncovered > 0.009 ? `<span class="fdoc-status fdoc-status--open">Short ${formatMoney(split.uncovered)}</span>` : '',
        split.receiptsAmt > split.depositAmt + 0.009
          ? `<span class="fdoc-status fdoc-status--open">Receipts exceed deposit</span>`
          : '',
      ].filter(Boolean).join(' ');
      return `<button type="button" class="fdoc-link-row" data-link-txn="${esc(t.id)}">
        <span class="fdoc-link-row__main">${esc(d)} · Bank deposit ${formatMoney(split.depositAmt)}</span>
        <span class="fdoc-link-row__sub">${esc((t.description || t.vendor_name || t.bank_reference || '').slice(0, 80))} ${bits}</span>
      </button>`;
    }
    const badges = [
      t.bank_reference ? `<span class="fdoc-chip">Ref ${esc(t.bank_reference)}</span>` : '',
    ].filter(Boolean).join(' ');
    return `<button type="button" class="fdoc-link-row" data-link-txn="${esc(t.id)}">
      <span class="fdoc-link-row__main">${esc(d)} · ${esc(t.wallet || 'CASH')} · ${esc(categoryDisplayLabel(t.cat))} · ${formatMoney(t.amount)}</span>
      <span class="fdoc-link-row__sub">${esc((t.description || t.vendor_name || '').slice(0, 80))} ${badges}</span>
    </button>`;
  }).join('');
};

const syncDepositWalletToggle = () => {
  const wrap = document.getElementById('fn-fdoc-link-wallet-wrap');
  const cb = document.getElementById('fn-fdoc-link-wallet-float');
  if (!wrap || !cb) return;
  const show = linkPicker.mode === 'cash-deposit';
  wrap.hidden = !show;
  cb.checked = !!linkPicker.includeWalletFloat;
};

/** Unlinked bills/receipts eligible to attach to a known ledger row. Server-side search. */
const unlinkedDocsForLedgerAttach = async (txnId, query = '') => {
  let preferKind = 'IN'; // default kind when no txnId
  let txn = null;
  if (txnId) {
    txn = (fnFinances().txns || []).find((t) => t.id === txnId);
    if (txn) {
      preferKind = txn?.type === 'IN' ? 'IN' : 'OUT';
    }
  }
  const q = String(query || '').trim().toLowerCase();
  const txnAmt = txn ? Math.abs(parseFloat(txn.amount) || 0) : 0;

  const json = await financeNewFetch('/api/finance/vouchers', {
    query: {
      limit: 60,
      offset: 0,
      unlinked: '1',
      ...(q ? { q } : {}),
      kind: preferKind,
      status: 'all',
    },
  });
  const rows = Array.isArray(json.rows) ? json.rows : (Array.isArray(json.entries) ? json.entries : []);

  // Rank results locally (ranking, not searching — the server already filtered).
  return rows
    .map((d) => {
      const amt = Math.abs(parseFloat(d.amount) || 0);
      let score = d.kind === preferKind ? 2 : 0;
      if (txnAmt > 0 && Math.abs(amt - txnAmt) < 0.02) score += 3;
      return { d, score };
    })
    .sort((a, b) => (b.score - a.score)
      || String(b.d.doc_date || '').localeCompare(String(a.d.doc_date || '')))
    .map((x) => x.d);
};

const renderAttachDocCandidateRows = (docs) => {
  if (!docs.length) {
    return '<p class="fa-panel__hint" style="margin:0.5rem 0;">No unlinked bills or receipts match. Create one from this ledger line, or clear the search.</p>';
  }
  const sel = linkPicker.attachSelection || new Set();
  return docs.map((d) => {
    const date = d.doc_date
      ? new Date(`${String(d.doc_date).slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', {
        day: '2-digit', month: 'short', year: '2-digit',
      })
      : '—';
    const on = sel.has(d.id);
    return `<button type="button" class="fdoc-link-row${on ? ' fdoc-link-row--selected' : ''}" data-link-doc="${esc(d.id)}" aria-pressed="${on}">
      <span class="fdoc-link-row__check" aria-hidden="true">${on ? '<i class="fa-solid fa-square-check"></i>' : '<i class="fa-regular fa-square"></i>'}</span>
      <span class="fdoc-link-row__main">${esc(date)} · ${d.kind === 'IN' ? 'Receipt' : 'Bill'} · ${esc(categoryDisplayLabel(d.cat))} · ${formatMoney(d.amount)}</span>
      <span class="fdoc-link-row__sub">${esc(formatVendorParticulars(d.vendor_name, d.description))} · ${esc(bookStatusLabel(d))}</span>
    </button>`;
  }).join('');
};

/** Sticky footer for attach-to-txn: live comparison of the ticked docs' total
 * against the ledger row amount — the intuitive cue for multi-bill payments. */
const syncAttachBar = () => {
  const bar = document.getElementById('fn-fdoc-link-attachbar');
  const summary = document.getElementById('fn-fdoc-link-attachbar-summary');
  const go = document.getElementById('fn-fdoc-link-attachbar-go');
  if (!bar) return;
  const active = linkPicker.mode === 'attach-to-txn';
  bar.hidden = !active;
  if (!active) return;

  const txn = (fnFinances().txns || []).find((t) => t.id === linkPicker.txnId);
  const txnAmt = txn ? Math.abs(parseFloat(txn.amount) || 0) : 0;
  const sel = linkPicker.attachSelection || new Set();
  const pool = linkPicker.attachPool || [];
  const total = round2(pool.filter((d) => sel.has(d.id)).reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
  const n = sel.size;

  if (go) {
    go.disabled = n === 0;
    go.textContent = n > 1 ? `Link ${n} bills` : 'Link';
  }
  if (summary) {
    if (!n) {
      summary.innerHTML = txnAmt > 0
        ? `Tick bills for this payment — ledger row <strong>${formatMoney(txnAmt)}</strong>`
        : 'Tick bills or receipts to link';
      return;
    }
    const base = `<strong>${n} selected</strong> · total <strong>${formatMoney(total)}</strong>`;
    if (!(txnAmt > 0)) {
      summary.innerHTML = base;
      return;
    }
    const diff = round2(txnAmt - total);
    const chip = Math.abs(diff) < 0.02
      ? '<span class="fdoc-status fdoc-status--linked">matches the payment</span>'
      : diff > 0
        ? `<span class="fdoc-status fdoc-status--open">${formatMoney(diff)} short of ${formatMoney(txnAmt)}</span>`
        : `<span class="fdoc-status fdoc-status--open">${formatMoney(-diff)} over ${formatMoney(txnAmt)}</span>`;
    summary.innerHTML = `${base} ${chip}`;
  }
};

const refreshAfterLedgerDocLink = () => {
  renderFinanceDocumentsPage();
  window.renderCashLedger?.();
  window.refreshLedgerLinkedDocsPanel?.();
  window.refreshExpensePlanDetail?.();
};

const linkDocsToKnownTxn = async (docIds) => {
  const txnId = linkPicker.txnId;
  const ids = Array.isArray(docIds) ? docIds.filter(Boolean) : [docIds].filter(Boolean);
  if (!txnId || !ids.length) return;
  const result = await postFnMutation('linkFinanceDocuments', {
    transaction_id: txnId,
    document_ids: ids,
    sync_categories: true,
  });
  (result.documents || []).forEach(applyDocLocally);
  if (result.transaction) applySavedTransactionLocally(result.transaction);
  closeLinkModal();
  refreshAfterLedgerDocLink();
};

/**
 * From a ledger row: pick an existing unlinked bill/receipt and link it here.
 */
export const openAttachDocsToLedgerModal = (txnId) => {
  if (!txnId) return;
  if (!canManageFinanceDocs()) {
    alert('You do not have permission to link bills or receipts.');
    return;
  }
  ensureLinkModalWired();
  const modal = document.getElementById('fn-fdoc-link-modal');
  const hint = document.getElementById('fn-fdoc-link-hint');
  const searchWrap = document.getElementById('fn-fdoc-link-search-wrap');
  const searchEl = document.getElementById('fn-fdoc-link-search');
  const titleEl = document.getElementById('fn-fdoc-link-title');


  linkPicker.docIds = [];
  linkPicker.mode = 'attach-to-txn';
  linkPicker.txnId = txnId;
  linkPicker.search = '';
  linkPicker.includeWalletFloat = true;
  linkPicker.attachSelection = new Set();
  linkPicker.attachPool = [];

  if (titleEl) titleEl.textContent = 'Link bills or receipts';
  if (hint) {
    hint.textContent = 'Tick one or more unlinked bills for this payment — several bills can share one bank row. The footer compares their total against the payment.';
  }
  if (searchWrap) searchWrap.hidden = false;
  if (searchEl) {
    searchEl.value = '';
    searchEl.placeholder = 'Search vendor, amount, date, category…';
  }
  syncDepositWalletToggle();
  refreshLinkModalList();
  modal.hidden = false;
  setTimeout(() => searchEl?.focus(), 40);
  void ensureFinanceDocumentsAggregates()
    .then(() => refreshLinkModalList())
    .catch((err) => console.warn('[fdoc] attach modal aggregates:', err?.message || err));
};

let linkListSeq = 0;
const refreshLinkModalList = async () => {
  const list = document.getElementById('fn-fdoc-link-list');
  if (!list) return;
  const seq = ++linkListSeq;

  // attach-to-txn searches the docs API (debounced by the input handler).
  if (linkPicker.mode === 'attach-to-txn') {
    const results = await unlinkedDocsForLedgerAttach(linkPicker.txnId, linkPicker.search);
    if (seq !== linkListSeq) return;
    // merge into the pool so selections survive searches that hide a row
    const pool = linkPicker.attachPool || [];
    const known = new Set(pool.map((d) => d.id));
    results.forEach((d) => { if (!known.has(d.id)) pool.push(d); });
    linkPicker.attachPool = pool;
    list.innerHTML = renderAttachDocCandidateRows(results);
    syncAttachBar();
    return;
  }

  if (linkPicker.mode !== 'cash-deposit' && !linkPicker.docIds.length) return;

  const docs = linkPicker.docIds
    .map((id) => (fnFinances().financeDocuments || []).find((d) => d.id === id))
    .filter(Boolean);

  if (linkPicker.mode === 'cash') {
    const selectedTotal = round2(docs.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
    list.innerHTML = renderLinkCandidateRows(ledgerCandidatesForCashLink(), {
      cashMode: true,
      selectedTotal,
    });
    return;
  }
  if (linkPicker.mode === 'cash-deposit') {
    const candidates = await ledgerCandidatesForCashDeposit(docs, linkPicker.search);
    if (seq !== linkListSeq) return;
    list.innerHTML = renderLinkCandidateRows(
      candidates,
      { depositMode: true, docs, selectedTotal: round2(docs.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0)) },
    );
    return;
  }
  const candidates = await ledgerCandidatesForChequeSearch(docs, linkPicker.search);
  if (seq !== linkListSeq) return;
  list.innerHTML = renderLinkCandidateRows(
    candidates,
    { cashMode: false },
  );
};

const closeLinkModal = () => {
  const modal = document.getElementById('fn-fdoc-link-modal');
  if (modal) modal.hidden = true;
  if (linkSearchTimer) {
    clearTimeout(linkSearchTimer);
    linkSearchTimer = null;
  }
  linkPicker.docIds = [];
  linkPicker.search = '';
  linkPicker.mode = 'cash';
  linkPicker.includeWalletFloat = true;
  linkPicker.txnId = null;
  const searchEl = document.getElementById('fn-fdoc-link-search');
  if (searchEl) searchEl.value = '';
  syncDepositWalletToggle();
};

const openLinkModal = (docIds, { walletDeposit = false } = {}) => {
  ensureLinkModalWired();
  linkPicker.docIds = Array.isArray(docIds) ? docIds : [];
  const modal = document.getElementById('fn-fdoc-link-modal');
  const hint = document.getElementById('fn-fdoc-link-hint');
  const searchWrap = document.getElementById('fn-fdoc-link-search-wrap');
  const searchEl = document.getElementById('fn-fdoc-link-search');
  if (!modal) return;

  const docs = linkPicker.docIds
    .map((id) => (fnFinances().financeDocuments || []).find((d) => d.id === id))
    .filter(Boolean);

  let mode = walletDeposit ? 'cash-deposit' : docsLinkMode(docs);
  if (mode === 'mixed-cash') {
    alert('Select only cash expenses (to fill buckets) or only cash receipts (to match a bank deposit) — not both.');
    return;
  }
  if (!docs.length && !walletDeposit) {
    alert('Select bills or receipts to link, or use Deposit wallet to bank.');
    return;
  }
  linkPicker.mode = mode;
  linkPicker.includeWalletFloat = true;

  const chequePrefill = docs.length === 1 && paymentInfo(docs[0]).mode === 'cheque'
    ? paymentInfo(docs[0]).short
    : '';
  const unpaidPrefill = !chequePrefill && docs.length === 1
    ? String(docs[0].vendor_name || docs[0].amount || '').trim()
    : '';
  linkPicker.search = chequePrefill || unpaidPrefill || '';

  const selectedTotal = round2(docs.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
  const left = walletLeftAvailable();

  const titleEl = document.getElementById('fn-fdoc-link-title');
  if (titleEl) {
    if (mode === 'cash-deposit') {
      titleEl.textContent = docs.length
        ? `Deposit ${docs.length} cash receipt(s) to bank`
        : 'Deposit wallet cash to bank';
    } else if (mode === 'cash') {
      titleEl.textContent = 'Link cash bills to Petty Cash bucket';
    } else {
      titleEl.textContent = 'Link to ledger row';
    }
  }

  if (hint) {
    if (mode === 'cash') {
      hint.textContent = docs.length > 1
        ? `Allocate ${docs.length} cash bills (${formatMoney(selectedTotal)}) into buckets oldest → newest. Overflow can go to the next month’s bucket.`
        : `Allocate this cash bill (${formatMoney(selectedTotal)}) — pick a bucket with room (oldest first; next month is fine if earlier ones are full).`;
    } else if (mode === 'cash-deposit') {
      if (docs.length) {
        hint.textContent = `Bank deposit need not match exactly. ${docs.length} receipt(s) ${formatMoney(selectedTotal)}; wallet on hand ${formatMoney(left)} can cover any shortfall.`;
      } else {
        hint.textContent = `Deposit wallet cash to bank (on hand ${formatMoney(left)}). Pick the bank credit — use all or part of the wallet balance.`;
      }
    } else {
      hint.textContent = docs.length > 1
        ? `Search the ledger payment (bank, cheque, or petty cash) for ${docs.length} bills. Mode and paid status update from that row — attach the payment file on the bill after.`
        : 'Search by vendor, amount, cheque #, or narration. Linking marks the bill paid and copies cheque/cash/online from the ledger row. Then attach the payment proof on the bill.';
    }
  }

  if (searchWrap) searchWrap.hidden = mode !== 'cheque' && mode !== 'cash-deposit';
  if (searchEl) {
    searchEl.value = linkPicker.search;
    searchEl.placeholder = mode === 'cash-deposit'
      ? 'Search bank deposit — amount, narration, ref…'
      : 'Search cheque #, vendor, narration, amount…';
  }

  syncDepositWalletToggle();
  refreshLinkModalList();
  modal.hidden = false;
  if (mode === 'cheque' || mode === 'cash-deposit') setTimeout(() => searchEl?.focus(), 40);
  if (mode === 'cash') {
    void ensureFinanceDocumentsAggregates()
      .then(() => refreshLinkModalList())
      .catch((err) => console.warn('[fdoc] link modal aggregates:', err?.message || err));
  }
};

const linkSelectedDocsToTxn = async (txnId) => {
  const docs = linkPicker.docIds
    .map((id) => (fnFinances().financeDocuments || []).find((d) => d.id === id))
    .filter(Boolean);
  if (!docs.length) return;

  if (linkPicker.mode === 'cash') {
    const bucket = fundingBucketOf(txnId);
    if (!bucket) return alert('Funding bucket not found.');
    if (bucket.full) {
      return alert(`This funding bucket is already full (${formatMoney(bucket.amt)} used). Pick another bucket.`);
    }

    const selectedTotal = round2(docs.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
    const { fit, overflow, used, room } = fitCashDocsToBucket(docs, bucket.remaining);

    if (!fit.length) {
      return alert(
        `Nothing fits in this bucket.\n`
        + `Remaining: ${formatMoney(room)}\n`
        + `Selected: ${formatMoney(selectedTotal)}\n`
        + `Pick a bucket with more remaining, or link smaller bills first.`,
      );
    }

    if (overflow.length) {
      const ok = confirm(
        `This bucket only has ${formatMoney(room)} left.\n\n`
        + `Will link ${fit.length} bill(s) (${formatMoney(used)}) into this bucket.\n`
        + `${overflow.length} bill(s) (${formatMoney(selectedTotal - used)}) stay open — link them to another bucket next.\n\n`
        + `Continue?`,
      );
      if (!ok) return;
    }

    const result = await postFnMutation('linkFinanceDocuments', {
      transaction_id: txnId,
      document_ids: fit.map((d) => d.id),
    });
    (result.documents || []).forEach(applyDocLocally);
    closeLinkModal();
    renderFinanceDocumentsPage();
    window.renderCashLedger?.();
    window.refreshLedgerLinkedDocsPanel?.();
    if (overflow.length) {
      alert(
        `Linked ${fit.length} bill(s) to this bucket.\n`
        + `${overflow.length} bill(s) remain open — select them and choose the next funding bucket.`,
      );
    }
    return;
  }

  // Cheque payments + cash receipts / wallet deposited to bank
  const txn = (fnFinances().txns || []).find((t) => t.id === txnId);
  if (linkPicker.mode === 'cash-deposit') {
    if (!txn || txn.type !== 'IN' || (txn.wallet || 'CASH') !== 'BANK') {
      return alert('Pick a bank credit (deposit) to take this cash off the desk.');
    }
    const split = depositAllocation(txn, docs, {
      includeWalletFloat: linkPicker.includeWalletFloat,
      walletLeft: walletLeftAvailable(),
    });
    if (!docs.length && split.fromWallet <= 0.009) {
      return alert('Turn on “Use wallet float for shortfall”, or select cash receipt(s) to deposit.');
    }
    if (split.uncovered > 0.009) {
      const ok = confirm(
        `Bank deposit ${formatMoney(split.depositAmt)}\n`
        + `Receipts ${formatMoney(split.receiptsAmt)} + wallet ${formatMoney(split.fromWallet)}\n`
        + `Still short ${formatMoney(split.uncovered)} (not enough wallet on hand).\n\n`
        + `Link what we can anyway?`,
      );
      if (!ok) return;
    } else if (split.receiptsAmt > split.depositAmt + 0.009) {
      const ok = confirm(
        `Selected receipts (${formatMoney(split.receiptsAmt)}) exceed this deposit (${formatMoney(split.depositAmt)}).\n`
        + `That’s OK if several receipts were banked together under a smaller/larger credit, or split across deposits.\n\nContinue?`,
      );
      if (!ok) return;
    }

    const existingDeposit = round2(parseFloat(txn.cash_desk_deposit) || 0);
    const cashDeskDeposit = round2(existingDeposit + split.fromWallet);

    const result = await postFnMutation('linkFinanceDocuments', {
      transaction_id: txnId,
      document_ids: docs.map((d) => d.id),
      cash_desk_deposit: cashDeskDeposit,
    });
    (result.documents || []).forEach(applyDocLocally);
    if (result.transaction) applySavedTransactionLocally(result.transaction);
    else if (cashDeskDeposit > 0) {
      applySavedTransactionLocally({ ...txn, cash_desk_deposit: cashDeskDeposit });
    }
    // Depositing cash to the bank shrinks the kitty by the credit row itself —
    // flag it as cash float so the symmetric pool math picks it up. The category
    // is left untouched (the is_cash_float mark alone qualifies the row); the
    // desk-deposit guard in the pool math prevents double-counting. Applied last —
    // it is the newest server state for this row.
    try {
      const flagRes = await postFnMutation('setCashFloatFlag', {
        transaction_id: txnId,
        is_cash_float: true,
        set_petty_cash_cat: false,
      });
      if (flagRes.transaction) applySavedTransactionLocally(flagRes.transaction);
    } catch { /* link already succeeded — flag can be set manually from the ledger row */ }
    closeLinkModal();
    renderFinanceDocumentsPage();
    window.renderCashLedger?.();
    window.refreshLedgerLinkedDocsPanel?.();
    window.refreshExpensePlanDetail?.();
    return;
  }

  // Cheque → bank: sync categories (bank wins if set; else bill → bank). No sync for cash.
  const result = await postFnMutation('linkFinanceDocuments', {
    transaction_id: txnId,
    document_ids: linkPicker.docIds,
    sync_categories: true,
  });
  (result.documents || []).forEach(applyDocLocally);
  if (result.transaction) applySavedTransactionLocally(result.transaction);
  closeLinkModal();
  renderFinanceDocumentsPage();
  window.renderCashLedger?.();
  window.refreshLedgerLinkedDocsPanel?.();
  window.refreshExpensePlanDetail?.();
};

const isBlankExcelCell = (val) => {
  const v = unwrapExcelValue(val);
  if (v == null || v === '') return true;
  const s = String(v).trim();
  return !s || s === '-' || s === '–' || s === '—' || s.toLowerCase() === 'n/a';
};

const chequeRefFromCell = (val) => {
  const v = unwrapExcelValue(val);
  if (isBlankExcelCell(v)) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(Math.trunc(v));
  const s = String(v).trim();
  return s.replace(/\.0+$/, '') || null;
};

/** Prefer specific header tokens; avoid short needles like "rs" matching "particulars". */
const findHeaderCol = (headers, candidates) => {
  let best = null;
  for (let i = 0; i < headers.length; i += 1) {
    const h = headers[i];
    if (!h) continue;
    for (const { keys, score } of candidates) {
      const hit = keys.some((k) => {
        if (k.length <= 2) return h === k || new RegExp(`(?:^|\\b)${k}(?:\\b|$)`, 'i').test(h);
        return h === k || h.includes(k);
      });
      if (!hit) continue;
      if (!best || score > best.score) best = { idx: i, score };
    }
  }
  return best?.idx ?? null;
};

const findHeaderRow = (ws) => {
  const maxScan = Math.min(ws.rowCount || 10, 10);
  for (let r = 1; r <= maxScan; r += 1) {
    const headers = [];
    ws.getRow(r).eachCell({ includeEmpty: true }, (cell, col) => {
      headers[col] = cellStr(cell).toLowerCase();
    });
    const amountCol = findHeaderCol(headers, [
      { keys: ['amount', 'debit', 'credit'], score: 10 },
      { keys: ['₹'], score: 4 },
    ]);
    const descCol = findHeaderCol(headers, [
      { keys: ['description', 'particular', 'narration', 'remark'], score: 8 },
    ]);
    const dateCol = findHeaderCol(headers, [{ keys: ['date'], score: 8 }]);
    if (amountCol && (descCol || dateCol)) return { headerRow: r, headers };
  }
  return null;
};

const parseSheetDocuments = (ws, defaultKind) => {
  if (!ws) return { rows: [], undated: 0 };
  const name = String(ws.name || '').toLowerCase();
  if (/read\s*me|instruction|note|help/.test(name)) return { rows: [], undated: 0 };

  const found = findHeaderRow(ws);
  if (!found) return { rows: [], undated: 0 };
  const { headerRow, headers } = found;

  const dateCol = findHeaderCol(headers, [{ keys: ['date'], score: 10 }]);
  const amountCol = findHeaderCol(headers, [
    { keys: ['amount'], score: 12 },
    { keys: ['debit', 'credit'], score: 10 },
    { keys: ['₹'], score: 3 },
  ]);
  const catCol = findHeaderCol(headers, [
    { keys: ['category', 'head'], score: 10 },
    { keys: ['cat'], score: 4 },
  ]);
  const vendorCol = findHeaderCol(headers, [
    { keys: ['vendor', 'payee', 'supplier'], score: 10 },
  ]);
  const descCol = findHeaderCol(headers, [
    { keys: ['description', 'particular', 'narration', 'remark'], score: 10 },
  ]);
  const subCol = findHeaderCol(headers, [
    { keys: ['sub-category', 'subcategory', 'sub category'], score: 10 },
  ]);
  const kindCol = findHeaderCol(headers, [
    { keys: ['kind', 'in/out'], score: 10 },
    { keys: ['type'], score: 4 },
  ]);
  const chequeCol = findHeaderCol(headers, [
    { keys: ['cheque', 'check', 'chq'], score: 12 },
    { keys: ['utr', 'neft', 'reference'], score: 6 },
  ]);

  if (!amountCol) return { rows: [], undated: 0 };

  const rows = [];
  let undated = 0;
  const fallbackDate = todayISO();

  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber <= headerRow) return;
    const amount = parseAmount(cellRaw(row, amountCol));
    if (amount <= 0.001) return;

    const parsedDate = dateCol
      ? parseDateDetailed(cellRaw(row, dateCol))
      : { iso: null, rawText: '', parseType: 'missing', ambiguous: false, order: null };
    let doc_date = parsedDate.iso;
    if (!doc_date) {
      doc_date = fallbackDate;
      undated += 1;
    }

    let kind = defaultKind;
    if (kindCol) {
      const k = cellStr(cellRaw(row, kindCol)).toUpperCase();
      if (k.startsWith('IN') || k === 'CREDIT' || k === 'INCOME' || k === 'RECEIPT') kind = 'IN';
      else if (k.startsWith('OUT') || k === 'DEBIT' || k === 'EXPENSE' || k === 'BILL') kind = 'OUT';
    }

    const particulars = descCol ? cellStr(cellRaw(row, descCol)) : '';
    const vendorExplicit = vendorCol ? cellStr(cellRaw(row, vendorCol)) : '';
    const cheque = chequeCol ? chequeRefFromCell(cellRaw(row, chequeCol)) : null;
    const paymentNote = cheque ? `Cheque: ${cheque}` : 'Payment: Cash';
    // Vendor is optional — never copy Description into vendor_name.
    const vendor_name = vendorExplicit || null;

    rows.push({
      kind,
      doc_date,
      amount: round2(amount),
      cat: resolveCat(catCol ? cellStr(cellRaw(row, catCol)) : '', kind),
      vendor_name,
      description: particulars || null,
      sub_category: subCol ? cellStr(cellRaw(row, subCol)) || null : null,
      notes: paymentNote,
      cheque_no: cheque,
      payment_mode: cheque ? 'BANK' : 'CASH',
      include: true,
      sheet_name: ws.name,
      sheet_row: rowNumber,
      date_raw: parsedDate.rawText || '',
      date_parse_type: parsedDate.parseType,
      date_ambiguous: parsedDate.ambiguous,
      date_order: parsedDate.order,
      date_missing: !parsedDate.iso,
      date_edited: false,
      review_payment_mode: cheque ? 'cheque' : 'cash',
      review_payment_ref: cheque || '',
    });
  });

  return { rows, undated };
};

const sheetDefaultKind = (ws, fallback = 'OUT') => {
  const name = String(ws?.name || '').toLowerCase();
  if (/income|receipt|credit/.test(name)) return 'IN';
  if (/expense|bill|debit/.test(name)) return 'OUT';
  return fallback;
};

export async function parseFinanceDocumentsExcel(file) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  if (!wb.worksheets?.length) throw new Error('No worksheet found.');

  const allRows = [];
  let undated = 0;
  const sheetStats = [];

  // Parse every sheet that looks like a data table (not only Expenses/Income names).
  for (const ws of wb.worksheets) {
    const kind = sheetDefaultKind(ws, 'OUT');
    const parsed = parseSheetDocuments(ws, kind);
    if (parsed.rows.length) {
      sheetStats.push(`${ws.name}: ${parsed.rows.length}`);
      allRows.push(...parsed.rows);
      undated += parsed.undated;
    }
  }

  if (!allRows.length) {
    throw new Error('No document rows found. Need columns: Date, Amount, and Description / Particulars (Vendor optional).');
  }
  return { rows: allRows, undated, sheetStats };
}

export async function downloadFinanceDocumentsTemplate() {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();

  const styleHeader = (ws) => {
    const row = ws.getRow(1);
    row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    row.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1E3A5F' },
    };
    row.alignment = { vertical: 'middle', horizontal: 'center' };
    ws.columns = [
      { width: 12 },
      { width: 14 },
      { width: 22 },
      { width: 42 },
      { width: 20 },
      { width: 14 },
    ];
  };

  const expenses = wb.addWorksheet('Expenses');
  expenses.addRow(['Date', 'Cheque No.', 'Vendor', 'Description / Particulars', 'Category', 'Amount']);
  expenses.addRow(['', '', 'Airtel', 'Wifi bill - Mar', 'Airtel', 356]);
  expenses.addRow(['', '', '', 'Staff - Tea / Coffee / Biscuits', 'Staff Expenses', 3080]);
  expenses.addRow([todayISO(), '27091', 'Tria Solution LLP', 'Lift AMC invoice', 'Lift Repair', 12150.82]);
  expenses.addRow([todayISO(), '27101', 'B. Munikrishna', 'Petty cash reimbursement', 'Petty Cash', 10000]);
  styleHeader(expenses);
  expenses.getColumn(5).width = 20;

  const income = wb.addWorksheet('Income');
  income.addRow(['Date', 'Cheque No.', 'Vendor', 'Description / Particulars', 'Category', 'Amount']);
  income.addRow([todayISO(), '', '', 'Cash collection - Flat A101', 'Maintenance', 5000]);
  income.addRow([todayISO(), '45210', '', 'Maintenance - Flat B204', 'Maintenance', 8500]);
  styleHeader(income);
  income.getColumn(5).width = 20;

  // Master category reference — copy exact names into the Category column.
  const cats = wb.addWorksheet('Categories');
  cats.addRow(['Expense categories', 'Income categories']);
  const outCats = buildCategoryOptions(false);
  const inCats = buildCategoryOptions(true);
  for (let i = 0; i < Math.max(outCats.length, inCats.length); i += 1) {
    cats.addRow([outCats[i] || '', inCats[i] || '']);
  }
  cats.getRow(1).font = { bold: true };
  cats.getColumn(1).width = 28;
  cats.getColumn(2).width = 28;

  // Tip sheet
  const notes = wb.addWorksheet('Read me');
  notes.addRow(['Bills & receipts import']);
  notes.addRow([]);
  notes.addRow(['• Sheet "Expenses" → expense bills (OUT)']);
  notes.addRow(['• Sheet "Income" → income receipts (IN)']);
  notes.addRow(['• Leave Cheque No. blank (or "-") for cash']);
  notes.addRow(['• Date: use DD/MM/YY or DD/MM/YYYY (e.g. 25/07/26). Blank → today\'s date']);
  notes.addRow(['• Vendor is optional — leave blank to fill later in the app']);
  notes.addRow(['• Do not put item / purpose text in Vendor (use Description / Particulars)']);
  notes.addRow(['• Description / Particulars is never copied into Vendor']);
  notes.addRow(['• Category is optional — matched to master categories (case-insensitive). See the Categories sheet for valid names; unmatched text is kept as a custom category']);
  notes.getColumn(1).width = 78;

  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'Bills_receipts_template.xlsx';
  a.click();
  URL.revokeObjectURL(url);
}

let importReview = null;

const isValidISODate = (value) => {
  const s = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map((x) => parseInt(x, 10));
  return calendarDateISO(y, m, d) === s;
};

const swapISODayMonth = (value) => {
  if (!isValidISODate(value)) return null;
  const [y, m, d] = String(value).split('-').map((x) => parseInt(x, 10));
  if (d < 1 || d > 12) return null;
  return calendarDateISO(y, d, m);
};

const IMPORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** User-facing import date format: unambiguous dd-mmm-yy (05-Nov-26). */
const importDisplayDate = (value) => {
  if (!isValidISODate(value)) return '';
  const [y, m, d] = String(value).split('-').map((x) => parseInt(x, 10));
  return `${String(d).padStart(2, '0')}-${IMPORT_MONTHS[m - 1]}-${String(y).slice(-2)}`;
};

/** Parse the editable date text. Prefer explicit month names; numeric dates use the active slash-date order. */
const parseImportDateInput = (value, preferredOrder = 'ddmm') => {
  const s = String(value || '').trim();
  if (!s) return null;
  const monthMatch = s.match(/^(\d{1,2})\s*[-/\s]\s*([A-Za-z]{3,9})\s*[-/\s]?\s*(\d{2,4})$/);
  if (monthMatch) {
    const day = parseInt(monthMatch[1], 10);
    const monthKey = monthMatch[2].slice(0, 3).toLowerCase();
    const month = IMPORT_MONTHS.findIndex((name) => name.toLowerCase() === monthKey) + 1;
    const yearPart = parseInt(monthMatch[3], 10);
    const year = yearPart < 100 ? expandYear(yearPart) : yearPart;
    if (month) return calendarDateISO(year, month, day);
  }
  return parseDateDetailed(s, preferredOrder).iso;
};

const importPaymentNotes = (mode, ref) => {
  const cleanRef = String(ref || '').trim();
  if (mode === 'unpaid') return 'Payment: Unpaid';
  if (mode === 'cheque') return `Cheque: ${cleanRef}`;
  if (mode === 'online') return cleanRef ? `Online: ${cleanRef}` : 'Payment: Online';
  return 'Payment: Cash';
};

const importRowErrors = (row) => {
  if (!row?.include) return [];
  const errors = [];
  if (!isValidISODate(row.doc_date)) errors.push({ field: 'doc_date', label: 'date' });
  const amount = typeof row.amount === 'number' ? row.amount : parseAmount(row.amount);
  if (!(amount > 0)) errors.push({ field: 'amount', label: 'amount' });
  const mode = row.review_payment_mode || 'cash';
  if ((mode === 'cheque' || mode === 'online') && !String(row.review_payment_ref || '').trim()) {
    errors.push({ field: 'review_payment_ref', label: 'payment reference' });
  }
  return errors;
};

const importReviewValidation = () => {
  const rows = importReview?.rows || [];
  return rows
    .map((row, idx) => ({ row, idx, errors: importRowErrors(row) }))
    .filter((x) => x.errors.length);
};

const mergeImportOptions = (base, extra) => {
  const out = [...base];
  const seen = new Set(base.map((x) => String(x).trim().toLowerCase()));
  (extra || []).forEach((value) => {
    const clean = String(value || '').trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  });
  return out.sort((a, b) => a.localeCompare(b));
};

const importCategoryOptions = (row) => {
  const isIncome = row?.kind === 'IN';
  const custom = importReview?.customCategories?.[isIncome ? 'IN' : 'OUT'] || [];
  return mergeImportOptions(buildCategoryOptions(isIncome), custom);
};

const importSubCategoryKey = (cat) => String(normalizeCategoryKey(cat) || cat || '').trim().toLowerCase();

/** Resolve typed category text exactly like the ledger/bills row editors. */
const resolvedImportCategory = (row) => {
  const raw = String(row?.cat || '').trim();
  if (!raw) return '';
  const matched = isExactListMatch(raw, importCategoryOptions(row));
  return normalizeCategoryKey(matched || raw) || matched || raw;
};

const importSubCategoryOptions = (row) => {
  const cat = resolvedImportCategory(row);
  const custom = importReview?.customSubcategories?.[importSubCategoryKey(cat)] || [];
  return mergeImportOptions(buildSubCategoryOptions(cat), custom);
};

const addImportCustomOption = (list, value) => {
  const clean = String(value || '').trim();
  if (!clean) return;
  if (!list.some((x) => String(x).trim().toLowerCase() === clean.toLowerCase())) list.push(clean);
};

const rememberImportCustomCategory = (row, value) => {
  if (!importReview || !row) return;
  const key = row.kind === 'IN' ? 'IN' : 'OUT';
  addImportCustomOption(importReview.customCategories[key], value);
};

const rememberImportCustomSubcategory = (row, value) => {
  if (!importReview || !row?.cat) return;
  const key = importSubCategoryKey(resolvedImportCategory(row));
  if (!key) return;
  if (!importReview.customSubcategories[key]) importReview.customSubcategories[key] = [];
  addImportCustomOption(importReview.customSubcategories[key], value);
};

/** Persist custom classifications only after the staged rows have imported successfully. */
const registerImportReviewCustomizations = () => {
  (importReview?.rows || []).filter((row) => row.include).forEach((row) => {
    const isIncome = row.kind === 'IN';
    const cat = String(row.cat || '').trim();
    const sub = String(row.sub_category || '').trim();
    if (cat && !isExactListMatch(cat, buildCategoryOptions(isIncome))) {
      registerCustomCategory(cat, isIncome);
    }
    if (!isIncome && cat && sub && !isExactListMatch(sub, buildSubCategoryOptions(cat))) {
      registerCustomSubCategory(cat, sub);
    }
  });
};

const setImportClassifyState = (input, value, options) => {
  const clean = String(value || '').trim();
  if (!clean) setClassifyInputState(input, '');
  else setClassifyInputState(input, isExactListMatch(clean, options) ? 'known' : 'custom');
};

const syncImportSubcatAvailability = (tr, row) => {
  const subInput = tr?.querySelector('[data-import-field="sub_category"]');
  if (!subInput) return;
  const isIncome = row?.kind === 'IN';
  const hasCategory = !!String(row?.cat || '').trim();
  subInput.disabled = isIncome || !hasCategory;
  subInput.placeholder = isIncome ? 'Not used for income' : (hasCategory ? 'Sub-category' : 'Select category first');
};

const importCategoryCompareKey = (value) => String(normalizeCategoryKey(value) || value || '').trim().toLowerCase();

const wireImportClassifyComboboxes = () => {
  const body = document.getElementById('fn-fdoc-import-body');
  if (!body || !importReview) return;
  body.querySelectorAll('tr[data-import-row]').forEach((tr) => {
    const idx = parseInt(tr.dataset.importRow || '-1', 10);
    const row = importReview.rows[idx];
    if (!row) return;

    const catWrap = tr.querySelector('.fdoc-import-classify--cat');
    const catInput = catWrap?.querySelector('input');
    const subWrap = tr.querySelector('.fdoc-import-classify--sub');
    const subInput = subWrap?.querySelector('input');
    if (!catWrap || !catInput || !subWrap || !subInput) return;

    const refreshRowState = () => {
      syncImportSubcatAvailability(tr, row);
      syncImportRowValidity(tr, row);
      updateImportReviewMeta();
    };
    const clearSubCategory = () => {
      row.sub_category = '';
      subInput.value = '';
      setClassifyInputState(subInput, '');
    };
    const syncCatFromInput = () => {
      row.cat = catInput.value;
      if (!String(row.cat || '').trim()) clearSubCategory();
      importReview.notice = '';
      refreshRowState();
    };
    const syncSubFromInput = () => {
      row.sub_category = subInput.value;
      importReview.notice = '';
      refreshRowState();
    };

    wireClassifyCombobox(catWrap, {
      getOptions: () => importCategoryOptions(row),
      onCustomSelect: (value) => {
        rememberImportCustomCategory(row, value);
        registerCustomCategory(value, row.kind === 'IN');
      },
      onKnownSelect: (value) => {
        const changed = importCategoryCompareKey(row.cat) !== importCategoryCompareKey(value);
        row.cat = value;
        if (changed) clearSubCategory();
        importReview.notice = '';
        refreshRowState();
      },
      onStateChange: syncCatFromInput,
    });
    wireClassifyCombobox(subWrap, {
      getOptions: () => importSubCategoryOptions(row),
      onCustomSelect: (value) => {
        const cat = resolvedImportCategory(row);
        rememberImportCustomSubcategory(row, value);
        if (cat) registerCustomSubCategory(cat, value);
      },
      onKnownSelect: (value) => {
        row.sub_category = value;
        importReview.notice = '';
        refreshRowState();
      },
      onStateChange: syncSubFromInput,
    });

    setImportClassifyState(catInput, row.cat, importCategoryOptions(row));
    setImportClassifyState(subInput, row.sub_category, importSubCategoryOptions(row));
    syncImportSubcatAvailability(tr, row);
  });
};

const importDateFlag = (row) => {
  if (row.date_edited) return '';
  if (row.date_parse_type === 'invalid') return '<span class="fdoc-import-flag">date not read — set to today</span>';
  if (row.date_missing) return '<span class="fdoc-import-flag">blank — set to today</span>';
  if (row.date_ambiguous) {
    const orderLabel = row.date_order === 'mmdd' ? 'MM/DD' : 'DD/MM';
    return `<span class="fdoc-import-flag">day/month ambiguous — using ${orderLabel}</span>`;
  }
  return '';
};

const renderImportReviewRows = () => {
  const body = document.getElementById('fn-fdoc-import-body');
  if (!body || !importReview) return;
  body.innerHTML = importReview.rows.map((row, idx) => {
    const rowNo = idx + 1;
    const amount = row.amount == null ? '' : String(row.amount);
    const mode = row.review_payment_mode || 'cash';
    const refDisabled = mode === 'cash' || mode === 'unpaid';
    const warn = !row.date_edited && (row.date_missing || row.date_ambiguous || row.date_parse_type === 'invalid');
    const invalid = importRowErrors(row).length > 0;
    const canSwap = !!swapISODayMonth(row.doc_date);
    const rawDate = row.date_raw ? row.date_raw : 'blank';
    const source = row.sheet_name ? `${row.sheet_name} · row ${row.sheet_row || '—'}` : `row ${row.sheet_row || rowNo}`;
    const dateText = isValidISODate(row.doc_date) ? importDisplayDate(row.doc_date) : (row.date_input || '');
    const swapTitle = canSwap ? 'Swap day and month' : 'Cannot swap: day is above 12';
    return `<tr data-import-row="${idx}" class="${row.include ? '' : 'fdoc-import-row--excluded'}${warn ? ' fdoc-import-row--warn' : ''}${invalid ? ' fdoc-import-row--invalid' : ''}">
      <td class="fdoc-import-check" title="${esc(source)}"><input type="checkbox" data-import-field="include" ${row.include ? 'checked' : ''} aria-label="Import row ${rowNo}" /><span class="fdoc-import-row-no">${rowNo}</span></td>
      <td class="fdoc-import-date">
        <div class="fdoc-import-date-edit">
          <input type="text" class="expense-combobox fdoc-import-date-input" data-import-field="doc_date" value="${esc(dateText)}" placeholder="dd-mmm-yy" autocomplete="off" spellcheck="false" title="Original Excel date: ${esc(rawDate)}" aria-label="Date row ${rowNo}" />
          <button type="button" class="btn btn-outline btn--small btn--icon fdoc-import-swap" data-import-swap="${idx}" ${canSwap ? '' : 'disabled'} title="${swapTitle}" aria-label="Swap day and month on row ${rowNo}"><i class="fa-solid fa-arrow-right-arrow-left" aria-hidden="true"></i></button>
        </div>
        ${importDateFlag(row)}
      </td>
      <td>
        <select class="expense-combobox" data-import-field="kind" aria-label="Type row ${rowNo}">
          <option value="OUT" ${row.kind === 'OUT' ? 'selected' : ''}>Expense</option>
          <option value="IN" ${row.kind === 'IN' ? 'selected' : ''}>Income</option>
        </select>
      </td>
      <td><input type="text" class="expense-combobox" data-import-field="vendor_name" value="${esc(row.vendor_name || '')}" aria-label="Vendor row ${rowNo}" /></td>
      <td><input type="text" class="expense-combobox fdoc-import-desc" data-import-field="description" value="${esc(row.description || '')}" aria-label="Description row ${rowNo}" /></td>
      <td class="fdoc-import-cat-cell">
        <div class="bank-recon-classify-combobox fdoc-import-classify fdoc-import-classify--cat">
          <input type="text" class="bank-recon-cell-input" data-import-field="cat" value="${esc(row.cat || '')}" placeholder="Category…" autocomplete="off" aria-label="Category row ${rowNo}" />
          <ul class="bank-recon-classify-combobox__menu" role="listbox" hidden></ul>
        </div>
      </td>
      <td class="fdoc-import-subcat-cell">
        <div class="bank-recon-classify-combobox fdoc-import-classify fdoc-import-classify--sub">
          <input type="text" class="bank-recon-cell-input" data-import-field="sub_category" value="${esc(row.sub_category || '')}" placeholder="Sub-category" autocomplete="off" aria-label="Sub-category row ${rowNo}" />
          <ul class="bank-recon-classify-combobox__menu" role="listbox" hidden></ul>
        </div>
      </td>
      <td><input type="number" class="expense-combobox fdoc-import-amount" data-import-field="amount" value="${esc(amount)}" min="0" step="0.01" aria-label="Amount row ${rowNo}" /></td>
      <td>
        <select class="expense-combobox" data-import-field="review_payment_mode" aria-label="Payment row ${rowNo}">
          <option value="cash" ${mode === 'cash' ? 'selected' : ''}>Cash</option>
          <option value="cheque" ${mode === 'cheque' ? 'selected' : ''}>Cheque</option>
          <option value="online" ${mode === 'online' ? 'selected' : ''}>Online / UPI</option>
          <option value="unpaid" ${mode === 'unpaid' ? 'selected' : ''}>Unpaid</option>
        </select>
      </td>
      <td><input type="text" class="expense-combobox" data-import-field="review_payment_ref" value="${esc(row.review_payment_ref || '')}" ${refDisabled ? 'disabled' : ''} aria-label="Cheque or UTR row ${rowNo}" /></td>
    </tr>`;
  }).join('');
  wireImportClassifyComboboxes();
};

const syncImportRowValidity = (tr, row) => {
  if (!tr || !row) return;
  const errors = importRowErrors(row);
  const fields = new Set(errors.map((x) => x.field));
  tr.classList.toggle('fdoc-import-row--excluded', !row.include);
  tr.classList.toggle('fdoc-import-row--invalid', errors.length > 0);
  tr.classList.toggle('fdoc-import-row--warn', !row.date_edited && (row.date_missing || row.date_ambiguous || row.date_parse_type === 'invalid'));
  if (row.date_edited) tr.querySelector('.fdoc-import-flag')?.remove();
  const swapBtn = tr.querySelector('[data-import-swap]');
  if (swapBtn) {
    const canSwap = !!swapISODayMonth(row.doc_date);
    swapBtn.disabled = !canSwap;
    swapBtn.title = canSwap ? 'Swap day and month' : 'Cannot swap: day is above 12';
  }
  tr.querySelectorAll('[data-import-field]').forEach((input) => {
    input.classList.toggle('fdoc-import-input--invalid', fields.has(input.dataset.importField));
  });
};

const updateImportReviewMeta = () => {
  if (!importReview) return;
  const rows = importReview.rows || [];
  const included = rows.filter((row) => row.include).length;
  const ambiguous = rows.filter((row) => row.include && !row.date_edited && row.date_ambiguous).length;
  const missing = rows.filter((row) => row.include && !row.date_edited && row.date_missing).length;
  const invalidRows = importReviewValidation();
  const selectAll = document.getElementById('fn-fdoc-import-select-all');
  if (selectAll) {
    selectAll.checked = rows.length > 0 && included === rows.length;
    selectAll.indeterminate = included > 0 && included < rows.length;
  }
  const meta = document.getElementById('fn-fdoc-import-meta');
  if (meta) {
    const sheets = importReview.sheetStats?.length ? ` · ${importReview.sheetStats.join(', ')}` : '';
    meta.textContent = `${rows.length} row(s) from ${importReview.fileName || 'Excel'}${sheets}`;
  }
  const validation = document.getElementById('fn-fdoc-import-validation');
  if (validation) {
    if (invalidRows.length) {
      const preview = invalidRows.slice(0, 4).map((x) => `#${x.idx + 1} ${x.errors.map((err) => err.label).join(', ')}`).join(' · ');
      validation.textContent = `Fix ${invalidRows.length} row(s): ${preview}${invalidRows.length > 4 ? '…' : ''}`;
      validation.classList.add('fdoc-import-validation--error');
    } else if (!included) {
      validation.textContent = 'Select at least one row to import.';
      validation.classList.add('fdoc-import-validation--error');
    } else {
      const warnings = [
        ambiguous ? `${ambiguous} ambiguous date${ambiguous === 1 ? '' : 's'}` : '',
        missing ? `${missing} missing/unread date${missing === 1 ? '' : 's'}` : '',
      ].filter(Boolean).join(' · ');
      const base = importReview.notice || `${included} row(s) ready to import.`;
      validation.textContent = `${base}${warnings ? ` Review: ${warnings}.` : ''}`;
      validation.classList.remove('fdoc-import-validation--error');
    }
  }
  const submit = document.getElementById('fn-fdoc-import-submit');
  if (submit && !importReview.importing) submit.disabled = !included || invalidRows.length > 0;
};

const renderImportReviewModal = () => {
  renderImportReviewRows();
  updateImportReviewMeta();
};

const openImportReviewModal = ({ rows, fileName, sheetStats = [], undated = 0 }) => {
  const modal = document.getElementById('fn-fdoc-import-modal');
  if (!modal) return false;
  importReview = {
    rows: rows.map((row) => ({ ...row })),
    fileName,
    sheetStats,
    undated,
    importing: false,
    notice: '',
    dateOrder: 'ddmm',
    customCategories: { IN: [], OUT: [] },
    customSubcategories: {},
  };
  const orderEl = document.getElementById('fn-fdoc-import-date-order');
  if (orderEl) orderEl.value = 'ddmm';
  renderImportReviewModal();
  modal.hidden = false;
  modal.querySelector('.fdoc-import-table-wrap')?.focus();
  return true;
};

const closeImportReviewModal = ({ force = false } = {}) => {
  if (importReview?.importing && !force) return;
  const modal = document.getElementById('fn-fdoc-import-modal');
  if (modal) modal.hidden = true;
  importReview = null;
};

const updateImportRowFromInput = (input) => {
  const field = input?.dataset?.importField;
  const tr = input?.closest?.('tr[data-import-row]');
  if (!field || !tr || !importReview) return;
  const idx = parseInt(tr.dataset.importRow || '-1', 10);
  const row = importReview.rows[idx];
  if (!row) return;
  if (field === 'include') row.include = !!input.checked;
  else if (field === 'doc_date') {
    row.date_input = input.value;
    row.doc_date = parseImportDateInput(input.value, importReview.dateOrder || row.date_order || 'ddmm') || '';
    row.date_edited = true;
    row.date_ambiguous = false;
  } else row[field] = input.value;
  if (field === 'review_payment_mode') {
    const refInput = tr.querySelector('[data-import-field="review_payment_ref"]');
    if (refInput) refInput.disabled = input.value === 'cash' || input.value === 'unpaid';
  }
  if (field === 'cat') {
    if (!String(input.value || '').trim()) {
      row.sub_category = '';
      const subInput = tr.querySelector('[data-import-field="sub_category"]');
      if (subInput) {
        subInput.value = '';
        setClassifyInputState(subInput, '');
      }
    }
    syncImportSubcatAvailability(tr, row);
  }
  if (field === 'kind') {
    const catInput = tr.querySelector('[data-import-field="cat"]');
    setImportClassifyState(catInput, row.cat, importCategoryOptions(row));
    if (row.kind === 'IN') {
      row.sub_category = '';
      const subInput = tr.querySelector('[data-import-field="sub_category"]');
      if (subInput) {
        subInput.value = '';
        setClassifyInputState(subInput, '');
      }
    }
    syncImportSubcatAvailability(tr, row);
  }
  importReview.notice = '';
  syncImportRowValidity(tr, row);
  updateImportReviewMeta();
};

const swapImportRowDate = (idx) => {
  const row = importReview?.rows?.[idx];
  if (!row) return;
  const swapped = swapISODayMonth(row.doc_date);
  if (!swapped) return;
  row.doc_date = swapped;
  row.date_input = '';
  row.date_edited = true;
  row.date_ambiguous = false;
  importReview.notice = `Row ${idx + 1}: date changed to ${importDisplayDate(swapped)}.`;
  renderImportReviewModal();
};

const applyImportDateOrder = (order) => {
  if (!importReview) return;
  importReview.dateOrder = order === 'mmdd' ? 'mmdd' : 'ddmm';
  let changed = 0;
  let skipped = 0;
  importReview.rows.forEach((row) => {
    if (row.date_parse_type !== 'numeric-text' || !row.date_raw) return;
    if (row.date_edited) {
      skipped += 1;
      return;
    }
    const parsed = parseDateDetailed(row.date_raw, order);
    if (!parsed.iso) return;
    if (parsed.iso !== row.doc_date) changed += 1;
    row.doc_date = parsed.iso;
    row.date_input = '';
    row.date_ambiguous = parsed.ambiguous;
    row.date_order = parsed.order;
  });
  const label = order === 'mmdd' ? 'MM/DD' : 'DD/MM';
  importReview.notice = `Applied ${label} to text dates${changed ? ` (${changed} changed)` : ''}${skipped ? `; ${skipped} manually edited date(s) left unchanged` : ''}.`;
  renderImportReviewModal();
};

const swapAllImportDates = () => {
  if (!importReview) return;
  let changed = 0;
  importReview.rows.forEach((row) => {
    const swapped = swapISODayMonth(row.doc_date);
    if (!swapped) return;
    row.doc_date = swapped;
    row.date_input = '';
    row.date_edited = true;
    row.date_ambiguous = false;
    changed += 1;
  });
  importReview.notice = changed
    ? `Swapped day/month on ${changed} row(s). Review the dates before importing.`
    : 'No dates can be swapped (day must be 12 or lower).';
  renderImportReviewModal();
};

const payloadRowsForImport = () => (importReview?.rows || [])
  .filter((row) => row.include)
  .map((row) => {
    const kind = row.kind === 'IN' ? 'IN' : 'OUT';
    const mode = row.review_payment_mode || 'cash';
    const ref = String(row.review_payment_ref || '').trim();
    const amount = round2(typeof row.amount === 'number' ? row.amount : parseAmount(row.amount));
    return {
      kind,
      doc_date: row.doc_date,
      amount,
      cat: resolveCat(row.cat, kind),
      vendor_name: String(row.vendor_name || '').trim() || null,
      description: String(row.description || '').trim() || null,
      sub_category: kind === 'IN' ? null : (String(row.sub_category || '').trim() || null),
      notes: importPaymentNotes(mode, ref),
      cheque_no: mode === 'cheque' ? ref : null,
      payment_mode: mode === 'cash' ? 'CASH' : (mode === 'unpaid' ? 'UNPAID' : 'BANK'),
      status: mode === 'unpaid' ? 'unpaid' : 'paid',
    };
  });

const submitImportReview = async () => {
  if (!importReview || importReview.importing) return;
  if (importReviewValidation().length) {
    updateImportReviewMeta();
    return;
  }
  const rows = payloadRowsForImport();
  if (!rows.length) {
    updateImportReviewMeta();
    return;
  }
  const submit = document.getElementById('fn-fdoc-import-submit');
  importReview.importing = true;
  try {
    await withButtonBusy(submit, 'Importing…', async () => {
      const result = await postFnMutation('importFinanceDocuments', {
        rows,
        source_file: importReview?.fileName || null,
      });
      registerImportReviewCustomizations();
      (result.documents || []).forEach(applyDocLocally);
      closeImportReviewModal({ force: true });
      renderFinanceDocumentsPage();
      alert(`Imported ${result.count || rows.length} bill(s)/receipt(s).`);
    });
  } catch (err) {
    alert(err?.message || 'Import failed.');
  } finally {
    if (importReview) importReview.importing = false;
    updateImportReviewMeta();
  }
};

const wireImportReviewModal = () => {
  const modal = document.getElementById('fn-fdoc-import-modal');
  if (!modal || modal.dataset.importWired === '1') return;
  modal.dataset.importWired = '1';
  modal.addEventListener('click', (e) => {
    if (e.target.closest('[data-fdoc-import-close]')) {
      closeImportReviewModal();
      return;
    }
    const swapBtn = e.target.closest('[data-import-swap]');
    if (swapBtn) swapImportRowDate(parseInt(swapBtn.dataset.importSwap || '-1', 10));
  });
  modal.addEventListener('input', (e) => {
    if (e.target?.dataset?.importField) updateImportRowFromInput(e.target);
  });
  modal.addEventListener('change', (e) => {
    if (e.target?.dataset?.importField) updateImportRowFromInput(e.target);
  });
  modal.addEventListener('focusout', (e) => {
    if (e.target?.dataset?.importField !== 'doc_date' || !importReview) return;
    const tr = e.target.closest('tr[data-import-row]');
    const row = importReview.rows[parseInt(tr?.dataset.importRow || '-1', 10)];
    if (row && isValidISODate(row.doc_date)) e.target.value = importDisplayDate(row.doc_date);
  });
  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeImportReviewModal();
  });
  document.getElementById('fn-fdoc-import-date-order')?.addEventListener('change', (e) => {
    applyImportDateOrder(e.target.value === 'mmdd' ? 'mmdd' : 'ddmm');
  });
  document.getElementById('fn-fdoc-import-select-all')?.addEventListener('change', (e) => {
    if (!importReview) return;
    importReview.rows.forEach((row) => { row.include = !!e.target.checked; });
    importReview.notice = '';
    renderImportReviewModal();
  });
  document.getElementById('fn-fdoc-import-swap-all')?.addEventListener('click', swapAllImportDates);
  document.getElementById('fn-fdoc-import-submit')?.addEventListener('click', () => {
    void submitImportReview();
  });
};

export const paymentInfo = (doc) => {
  const notes = String(doc?.notes || '').trim();
  const paidOnMatch = notes.match(/Paid on:\s*(\d{4}-\d{2}-\d{2})/i);
  const paidOn = paidOnMatch ? paidOnMatch[1] : '';
  const withDate = (label) => (paidOn ? `${label} · ${paidOn}` : label);
  const chequeMatch = notes.match(/^Cheque:\s*(.+)$/im);
  if (chequeMatch) {
    const no = chequeMatch[1].trim().split('\n')[0].trim();
    return { mode: 'cheque', label: withDate(`Cheque ${no}`), short: no, paidOn };
  }
  const onlineMatch = notes.match(/^Online:\s*(.+)$/im);
  if (onlineMatch) {
    const ref = onlineMatch[1].trim().split('\n')[0].trim();
    return { mode: 'online', label: withDate(`Online ${ref}`), short: ref, paidOn };
  }
  if (/Payment:\s*Online/i.test(notes)) {
    return { mode: 'online', label: withDate('Online'), short: 'Online', paidOn };
  }
  // Match finances.js parseBillPaymentFromNotes — allow Paid on / extra lines after Cash.
  if (/Payment:\s*Cash/i.test(notes) || notes.toLowerCase() === 'cash') {
    return { mode: 'cash', label: withDate('Cash'), short: 'Cash', paidOn };
  }
  if (/Payment:\s*Unpaid/i.test(notes) || !notes) {
    return { mode: 'unpaid', label: 'Unpaid', short: 'Unpaid', paidOn: '' };
  }
  return { mode: 'unknown', label: '—', short: '—', paidOn: '' };
};

/**
 * Cash expense bills as pseudo-ledger rows for Financial Reports (cash_detail mode).
 * Category / subcategory on the bill drive the expense pivot.
 */
export const cashBillsAsReportExpenses = () =>
  getFinanceDocuments()
    .filter((d) => d.kind === 'OUT' && paymentInfo(d).mode === 'cash')
    .map((d) => ({
      id: `fdoc:${d.id}`,
      type: 'OUT',
      date: String(d.doc_date || '').slice(0, 10),
      amount: parseFloat(d.amount) || 0,
      cat: d.cat || 'Other',
      sub_category: d.sub_category || null,
      vendor_name: d.vendor_name || null,
      description: d.description || null,
      wallet: 'CASH',
      _fromFinanceDocument: true,
      finance_document_id: d.id,
    }));

const filteredDocs = () => {
  // List rows come from paginated fetches (already filtered server-side for kind/status/pay/q).
  // Report drill-down is applied client-side on the loaded pages.
  return (listState.items.length ? listState.items : getFinanceDocuments()).filter((d) => {
    if (d.status === 'void') return false;
    if (docsReportFilter && !docMatchesReportFilter(d, docsReportFilter)) return false;
    return true;
  });
};

/** Cash-float snapshot: bank buckets + cash receipts − expenses − deposits. */
const getCashFloatOpeningConfig = () => {
  const bank = fnFinances().bankAccount
    || getFinanceNew()?.config?.bankAccount
    || portalState.admin?.bankAccount;
  const raw = bank?.cash_float_opening_balance;
  const amount = raw == null || raw === '' ? null : Number(raw);
  return {
    amount: amount != null && Number.isFinite(amount) ? amount : null,
    date: bank?.cash_float_opening_date ? String(bank.cash_float_opening_date).slice(0, 10) : null,
  };
};

const computeBillsCashFloatSummary = () => {
  const store = computeCashFloatStore();
  const funding = [...store.funding];
  const txns = fnFinances().txns || [];
  // Explicitly float-marked rows supplement the cat-based funding buckets.
  // Direction matters: IN rows marked as float are deposits back to bank and
  // reduce the pool (handled via store.deposits) — they must never add to funding.
  const marked = txns.filter((t) =>
    t.is_cash_float
    && t.type !== 'IN'
    && !t.exclude_from_cash_float
    && !funding.some((f) => f.id === t.id),
  );
  // Oldest → newest so month-on-month allocation reads top to bottom.
  const allFunding = [...funding, ...marked].sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || '')),
  );

  const bankFunded = round2(allFunding.reduce((s, t) => s + Math.abs(parseFloat(t.amount) || 0), 0));
  const bankUnused = round2(allFunding.reduce((s, t) => {
    const amt = Math.abs(parseFloat(t.amount) || 0);
    const linked = linkedCashTotalForTxn(t.id);
    return s + Math.max(0, round2(amt - linked));
  }, 0));

  const cashOut = getFinanceDocuments().filter((d) => d.kind === 'OUT' && paymentInfo(d).mode === 'cash');
  const cashIn = getFinanceDocuments().filter((d) => d.kind === 'IN' && paymentInfo(d).mode === 'cash');

  const linkedCash = cashOut.filter((d) => bookStatus(d) === 'linked' && d.transaction_id);
  const openCash = cashOut.filter((d) => bookStatus(d) === 'paid');
  // Prefer server aggregates — client store may only hold a page of bills after lazy-load.
  const aggLinkedAmt = aggregatesCache?.summary?.linkedCashAmt;
  const aggOpenAmt = aggregatesCache?.summary?.openCashAmt;
  const linkedAmt = aggLinkedAmt != null && Number.isFinite(Number(aggLinkedAmt))
    ? round2(Number(aggLinkedAmt))
    : round2(linkedCash.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
  const openAmt = aggOpenAmt != null && Number.isFinite(Number(aggOpenAmt))
    ? round2(Number(aggOpenAmt))
    : round2(openCash.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
  const linkedCount = aggregatesCache?.summary?.linkedCashCount ?? linkedCash.length;
  const openCount = aggregatesCache?.summary?.openCashCount ?? openCash.length;

  const receiptsAmt = round2(cashIn.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
  const deposited = cashIn.filter((d) => bookStatus(d) === 'linked' && d.transaction_id);
  const depositedAmt = round2(deposited.reduce((s, d) => s + (parseFloat(d.amount) || 0), 0));
  // Receipts count into the pool gross from the moment they are entered — cash is
  // fungible. Linking a receipt to a bank deposit is provenance-only; the pool
  // shrinks when the deposit credit row itself is petty-flagged (see depositsTotal),
  // so subtracting linked receipts here would double-count the outflow.
  const receiptsOnHand = receiptsAmt;

  const depositsTotal = round2((store.depositsTotal != null ? store.depositsTotal : (store.deposits || []).reduce((s, t) => s + Math.abs(parseFloat(t.amount) || 0), 0)));
  const depositIds = new Set((store.deposits || []).map((t) => String(t.id || '')));
  // Legacy modal-based desk deposits still count — except rows that are themselves
  // petty deposits, where the full amount already subtracts (no double-count).
  const deskDeposits = round2(
    txns
      .filter((t) => t.type === 'IN' && (t.wallet || 'CASH') === 'BANK' && !depositIds.has(String(t.id)))
      .reduce((s, t) => s + Math.max(0, parseFloat(t.cash_desk_deposit) || 0), 0),
  );

  const opening = getCashFloatOpeningConfig();
  const openingAmt = opening.amount != null ? round2(opening.amount) : 0;
  // Raw per-bucket leftover (ignores opening carry) — kept for reference only.
  const bookUnused = round2(bankUnused + receiptsOnHand - deskDeposits);

  const bucketPlan = planCashFloatBucketAllocation(allFunding, opening.amount);
  // Last bucket Left (opening + cheques − linked bills). Receipts on hand are not mixed in —
  // they are undeposited cash income, not leftover petty-cash float.
  const bucketLeft = allFunding.length
    ? round2(bucketPlan.finalCarry ?? 0)
    : round2((opening.amount != null ? openingAmt : 0) + bankUnused);
  const unused = bucketLeft;
  const funded = round2(bankFunded + receiptsAmt);
  const remaining = round2(bucketLeft + receiptsOnHand - deskDeposits - depositsTotal);

  return {
    funding: allFunding,
    funded,
    bankFunded,
    fundingCount: allFunding.length,
    linkedAmt,
    linkedCount,
    openAmt,
    openCount,
    receiptsAmt,
    receiptsCount: cashIn.length,
    depositedAmt,
    depositedCount: deposited.length,
    receiptsOnHand,
    depositsTotal,
    depositsList: store.deposits || [],
    deskDeposits,
    bankUnused,
    bookUnused,
    bucketPlan,
    bucketLeft,
    effectiveUnused: bucketPlan.effectiveUnused,
    effectiveUsedTotal: bucketPlan.effectiveUsedTotal,
    openingAbsorbed: bucketPlan.openingAbsorbed,
    openingAmt: opening.amount != null ? openingAmt : null,
    openingDate: opening.date,
    unused,
    remaining,
    walletCash: store.walletCash,
    variance: round2(remaining - store.walletCash),
  };
};

/** Petty-cash Left = last bucket carry (not undeposited receipts). */
export const getCashWalletLeft = () => computeBillsCashFloatSummary().unused;

const moneyClass = (n) => {
  const v = round2(n);
  if (v < -0.009) return 'fdoc-amt--neg';
  if (v > 0.009) return 'fdoc-amt--pos';
  return '';
};

const renderFundingTableHtml = (funding, summary = {}) => {
  if (!funding.length) {
    return '<p class="fa-panel__hint">No bank Petty Cash funding yet. Classify withdrawals as Petty Cash on the Ledger, or mark a line with the wallet icon.</p>';
  }

  const openAmt = summary.openAmt ?? 0;
  const plan = summary.bucketPlan || planCashFloatBucketAllocation(funding, summary.openingAmt);
  const unusedTotal = plan.effectiveUnused ?? summary.bankUnused ?? 0;
  const billsTotal = round2(plan.rows.reduce((s, r) => s + r.linkedBills, 0));
  const chequeTotal = round2(plan.rows.reduce((s, r) => s + r.amt, 0));
  const openingStart = plan.rows[0]?.carryIn ?? (summary.openingAmt != null ? round2(summary.openingAmt) : 0);

  const rows = plan.rows.map((row, idx) => {
    const t = row.t;
    const d = t.date
      ? new Date(t.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
      : '—';
    const prevLabel = idx === 0 && summary.openingAmt != null
      ? 'Opening'
      : 'Prev';

    const rowClass = [
      'fdoc-funding-row',
      'fdoc-funding-row--clickable',
      row.overdrawn ? 'fdoc-funding-row--over' : '',
      row.remaining > 0.009 && row.linkedBills <= 0.009 ? 'fdoc-funding-row--unused' : '',
    ].filter(Boolean).join(' ');

    return `<tr class="${rowClass}" data-funding-txn="${esc(t.id)}" title="Open ledger entry">
      <td class="fdoc-funding-col-date">${esc(d)}</td>
      <td class="fdoc-funding-col-note">${esc(t.vendor_name || t.description || '—')}</td>
      <td class="cash-float-amt fdoc-funding-col-num ${moneyClass(row.carryIn)}" title="${prevLabel} balance brought forward">
        <span class="fdoc-funding-col-caption">${prevLabel}</span>
        ${formatMoney(row.carryIn)}
      </td>
      <td class="cash-float-amt fdoc-funding-col-num">
        <button type="button" class="fdoc-funding-drill fdoc-amt--pos" data-funding-cheque="${esc(t.id)}" title="Open Petty Cash ledger / cheque entry">
          <span class="fdoc-funding-col-caption">+ Cheque</span>
          ${formatMoney(row.amt)}
        </button>
      </td>
      <td class="cash-float-amt fdoc-funding-col-num">
        <button type="button" class="fdoc-funding-drill fdoc-amt--neg" data-funding-bills="${esc(t.id)}" title="Show cash bills linked to this bucket" ${row.linkedBills <= 0.009 ? 'disabled' : ''}>
          <span class="fdoc-funding-col-caption">− Bills</span>
          ${formatMoney(row.linkedBills)}
        </button>
      </td>
      <td class="cash-float-amt fdoc-funding-col-num ${moneyClass(row.remaining)}" title="Prev + cheque − bills (carries to next month)">
        <span class="fdoc-funding-col-caption">= Left</span>
        <strong>${formatMoney(row.remaining)}</strong>
      </td>
      <td class="fdoc-funding-col-actions">
        <button type="button" class="btn btn-outline btn--small fdoc-funding-exclude" data-funding-exclude="${esc(t.id)}" title="Remove from Petty Cash buckets (keeps the ledger line)">
          Exclude
        </button>
      </td>
    </tr>`;
  }).join('');

  const finalLeft = plan.finalCarry ?? unusedTotal;

  return `<table class="fa-pivot-table cash-float-table fdoc-funding-table fdoc-funding-table--ledger">
    <thead>
      <tr>
        <th class="fdoc-funding-col-date">Date</th>
        <th class="fdoc-funding-col-note">Vendor / note</th>
        <th class="cash-float-amt fdoc-funding-col-num" title="Balance brought into this month (opening or previous left)">Prev</th>
        <th class="cash-float-amt fdoc-funding-col-num" title="Bank Petty Cash cheque — click to open on Ledger">+ Cheque</th>
        <th class="cash-float-amt fdoc-funding-col-num" title="Cash bills linked to this bucket — click to filter">− Bills</th>
        <th class="cash-float-amt fdoc-funding-col-num" title="Prev + cheque − bills (carries to next month)">= Left</th>
        <th class="fdoc-funding-col-actions"></th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
    <tfoot>
      <tr class="fdoc-funding-totals">
        <td colspan="2">Total</td>
        <td class="cash-float-amt fdoc-funding-col-num ${moneyClass(openingStart)}">${formatMoney(openingStart)}</td>
        <td class="cash-float-amt fdoc-funding-col-num">${formatMoney(chequeTotal)}</td>
        <td class="cash-float-amt fdoc-funding-col-num">${formatMoney(billsTotal)}</td>
        <td class="cash-float-amt fdoc-funding-col-num ${moneyClass(finalLeft)}"><strong>${formatMoney(finalLeft)}</strong></td>
        <td class="fdoc-funding-col-actions">
          ${openAmt > 0.009 ? `<span class="fdoc-funding-pending-agg">Pending ${formatMoney(openAmt)}</span>` : ''}
        </td>
      </tr>
    </tfoot>
  </table>`;
};

/** Bank credits that took cash off the desk (linked receipts and/or wallet float). */
const listCashToBankDeposits = () => {
  const cashInLinked = getFinanceDocuments().filter(
    (d) => d.kind === 'IN' && paymentInfo(d).mode === 'cash' && bookStatus(d) === 'linked' && d.transaction_id,
  );
  const byTxn = new Map();
  cashInLinked.forEach((d) => {
    const cur = byTxn.get(d.transaction_id) || { receipts: [], receiptsAmt: 0 };
    cur.receipts.push(d);
    cur.receiptsAmt = round2(cur.receiptsAmt + (parseFloat(d.amount) || 0));
    byTxn.set(d.transaction_id, cur);
  });

  const txns = fnFinances().txns || [];
  const rows = [];
  const seen = new Set();

  byTxn.forEach((info, txnId) => {
    const t = txns.find((x) => x.id === txnId);
    if (!t) return;
    seen.add(txnId);
    const fromWallet = round2(Math.max(0, parseFloat(t.cash_desk_deposit) || 0));
    rows.push({
      t,
      receiptsAmt: info.receiptsAmt,
      receiptCount: info.receipts.length,
      fromWallet,
      offDesk: round2(info.receiptsAmt + fromWallet),
    });
  });

  txns.forEach((t) => {
    if (seen.has(t.id)) return;
    if (t.type !== 'IN' || (t.wallet || 'CASH') !== 'BANK') return;
    const fromWallet = round2(Math.max(0, parseFloat(t.cash_desk_deposit) || 0));
    const pettyDeposit = isBankPettyDeposit(t) || (t.is_cash_float && !t.exclude_from_cash_float);
    if (!pettyDeposit && fromWallet <= 0.009) return;
    rows.push({
      t,
      receiptsAmt: 0,
      receiptCount: 0,
      fromWallet: pettyDeposit ? round2(Math.abs(parseFloat(t.amount) || 0)) : fromWallet,
      offDesk: pettyDeposit ? round2(Math.abs(parseFloat(t.amount) || 0)) : fromWallet,
    });
  });

  return rows.sort((a, b) => String(b.t.date || '').localeCompare(String(a.t.date || '')));
};

const renderCashToBankTableHtml = (summary = {}) => {
  const rows = listCashToBankDeposits();
  if (!rows.length) {
    return `<p class="fdoc-funding-empty">None yet. Mark a bank credit as cash float (wallet icon on the ledger row) when you deposit petty cash.</p>`;
  }

  const body = rows.map(({ t, receiptsAmt, receiptCount, fromWallet, offDesk }) => {
    const d = t.date
      ? new Date(t.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
      : '—';
    const bankAmt = Math.abs(parseFloat(t.amount) || 0);
    const note = t.description || t.vendor_name || t.bank_reference || '—';
    return `<tr>
      <td class="fdoc-funding-col-date">${esc(d)}</td>
      <td class="fdoc-funding-col-note" title="${esc(note)}">${esc(note)}</td>
      <td class="cash-float-amt fdoc-funding-col-num">${formatMoney(bankAmt)}</td>
      <td class="cash-float-amt fdoc-funding-col-num">${formatMoney(receiptsAmt)}${receiptCount ? `<div class="fdoc-subcat">${receiptCount} receipt(s)</div>` : ''}</td>
      <td class="cash-float-amt fdoc-funding-col-num">${formatMoney(fromWallet)}</td>
      <td class="cash-float-amt fdoc-funding-col-num fdoc-funding-offdesk">${formatMoney(offDesk)}</td>
    </tr>`;
  }).join('');

  const totalOff = round2(rows.reduce((s, r) => s + r.offDesk, 0));
  const totalReceipts = round2(rows.reduce((s, r) => s + r.receiptsAmt, 0));
  const totalWallet = round2(rows.reduce((s, r) => s + r.fromWallet, 0));

  return `<table class="fa-pivot-table cash-float-table fdoc-funding-table fdoc-cash-to-bank-table">
    <thead>
      <tr>
        <th class="fdoc-funding-col-date">Date</th>
        <th class="fdoc-funding-col-note">Bank credit</th>
        <th class="cash-float-amt fdoc-funding-col-num">Deposit</th>
        <th class="cash-float-amt fdoc-funding-col-num">Receipts</th>
        <th class="cash-float-amt fdoc-funding-col-num">Wallet</th>
        <th class="cash-float-amt fdoc-funding-col-num">Off desk</th>
      </tr>
    </thead>
    <tbody>${body}</tbody>
    <tfoot>
      <tr class="fdoc-funding-totals">
        <td colspan="3">Total</td>
        <td class="cash-float-amt fdoc-funding-col-num">${formatMoney(totalReceipts)}</td>
        <td class="cash-float-amt fdoc-funding-col-num">${formatMoney(totalWallet)}</td>
        <td class="cash-float-amt fdoc-funding-col-num fdoc-funding-offdesk">${formatMoney(totalOff)}</td>
      </tr>
    </tfoot>
  </table>`;
};

const renderFloatKpis = (f) => {
  const kpiEl = document.getElementById('fn-fdoc-float-kpis');
  const fundingMeta = document.getElementById('fn-fdoc-funding-summary-meta');
  const cashToBankMeta = document.getElementById('fn-fdoc-cash-to-bank-meta');
  const fundingTable = document.getElementById('fn-fdoc-funding-table');
  const cashToBankTable = document.getElementById('fn-fdoc-cash-to-bank-table');
  if (!kpiEl) return;

  kpiEl.innerHTML = `
    <div class="ledger-kpi">
      <i class="fa-solid fa-building-columns" aria-hidden="true"></i>
      <div class="ledger-kpi__body">
        <span class="ledger-kpi__label">Bank buckets</span>
        <span class="ledger-kpi__value">${formatMoney(f.bankFunded)}</span>
        <span class="ledger-kpi__hint">${f.fundingCount} month(s) · used ${formatMoney(f.linkedAmt)}</span>
      </div>
    </div>
    <div class="ledger-kpi">
      <i class="fa-solid fa-vault" aria-hidden="true"></i>
      <div class="ledger-kpi__body">
        <span class="ledger-kpi__label">Left (on hand)</span>
        <span class="ledger-kpi__value">${formatMoney(f.unused)}</span>
        <span class="ledger-kpi__hint">${
          (f.receiptsOnHand || 0) > 0.009
            ? `Final bucket Left · + ${formatMoney(f.receiptsOnHand)} undeposited receipts`
            : 'Final bucket Left'
        }</span>
      </div>
    </div>
    <div class="ledger-kpi">
      <i class="fa-solid fa-hourglass-half" aria-hidden="true"></i>
      <div class="ledger-kpi__body">
        <span class="ledger-kpi__label">Pending expense bills</span>
        <span class="ledger-kpi__value">${formatMoney(f.openAmt)}</span>
        <span class="ledger-kpi__hint">${f.openCount} open cash</span>
      </div>
    </div>
  `;

  if (fundingMeta) {
    fundingMeta.textContent = `Left ${formatMoney(f.unused)} · ${f.fundingCount} bucket${f.fundingCount === 1 ? '' : 's'}`;
  }
  if (cashToBankMeta) {
    const banked = round2((f.depositedAmt || 0) + (f.deskDeposits || 0));
    cashToBankMeta.textContent = banked > 0.009 ? formatMoney(banked) : 'None';
  }
  if (fundingTable) {
    fundingTable.innerHTML = renderFundingTableHtml(f.funding, f);
  }
  if (cashToBankTable) {
    cashToBankTable.innerHTML = renderCashToBankTableHtml(f);
  }
  renderCashOpeningControls(f);
};

const suggestedOpeningForTarget = (f, targetLeft) => {
  // finalLeft = opening + cheques − bills + receipts − deskDeposits
  const runExOpening = round2(
    (f.bankFunded || 0) - (f.linkedAmt || 0) + (f.receiptsOnHand || 0) - (f.deskDeposits || 0),
  );
  return round2((Number(targetLeft) || 0) - runExOpening);
};

const renderCashOpeningControls = (f) => {
  const dateEl = document.getElementById('fn-fdoc-cash-opening-date');
  const amtEl = document.getElementById('fn-fdoc-cash-opening-amount');
  const hintEl = document.getElementById('fn-fdoc-cash-opening-hint');
  if (!dateEl || !amtEl) return;

  const opening = getCashFloatOpeningConfig();
  if (!dateEl.dataset.touched) {
    dateEl.value = opening.date || '2026-04-01';
  }
  if (!amtEl.dataset.touched) {
    amtEl.value = opening.amount != null ? String(opening.amount) : '';
  }

  if (hintEl) {
    if (opening.amount == null) {
      const suggest360 = suggestedOpeningForTarget(f, 360);
      hintEl.hidden = false;
      hintEl.textContent = `Suggested for ₹360 on hand: ${formatMoney(suggest360)}`;
    } else {
      hintEl.hidden = true;
      hintEl.textContent = '';
    }
  }
};

export async function saveCashFloatOpening(date, amount) {
  const apt = portalState.access?.activeApartmentId;
  if (!apt) throw new Error('Select an apartment first.');
  const bank = portalState.admin?.bankAccount || {};
  const result = await postFnMutation('saveCashFloatOpening', {
    apartment_id: apt,
    date,
    amount,
    bank,
  });
  if (result.bankAccount) {
    portalState.admin = portalState.admin || {};
    fnFinances().bankAccount = {
      ...(fnFinances().bankAccount || {}),
      ...result.bankAccount,
    };
  } else if (portalState.admin?.bankAccount) {
    fnFinances().bankAccount.cash_float_opening_balance = amount;
    fnFinances().bankAccount.cash_float_opening_date = amount == null ? null : date;
  }
  return result;
}

const syncBulkActionButtons = () => {
  const checked = [...document.querySelectorAll('#fn-fdoc-table-body .fdoc-row-check:checked')];
  const selectedIds = checked.map((el) => el.value).filter(Boolean);
  const openIds = selectedIds.filter((id) => {
    const doc = (fnFinances().financeDocuments || []).find((d) => d.id === id);
    return doc && bookStatus(doc) !== 'linked' && !doc.transaction_id;
  });
  const openDocs = openIds
    .map((id) => (fnFinances().financeDocuments || []).find((d) => d.id === id))
    .filter(Boolean);
  const openReceiptIds = openDocs
    .filter((d) => d.kind === 'IN' && paymentInfo(d).mode === 'cash')
    .map((d) => d.id);

  const selected = selectedIds.length;
  const cluster = document.getElementById('fn-fdoc-bulk-cluster');
  if (cluster) cluster.hidden = selected === 0;
  const countEl = document.getElementById('fn-fdoc-bulk-count');
  if (countEl) countEl.textContent = `${selected} selected`;

  // Link is contextual like Deposit: visible only when ticked rows include
  // unlinked paid bills/receipts. Ticking several and linking in one shot is how
  // multiple bills attach to a single shared bank payment — the many-to-one path.
  const linkBtn = document.getElementById('fn-fdoc-bulk-link');
  if (linkBtn) {
    linkBtn.hidden = openIds.length === 0;
    linkBtn.disabled = openIds.length === 0;
    linkBtn.title = openIds.length > 1
      ? `Link ${openIds.length} bills/receipts to one bank payment or petty-cash bucket — many bills can share one ledger row`
      : 'Link this bill/receipt to a bank payment or petty-cash bucket';
  }

  const mergeBtn = document.getElementById('fn-fdoc-bulk-merge');
  if (mergeBtn) {
    mergeBtn.disabled = selected < 2;
    mergeBtn.title = selected < 2
      ? 'Tick two or more rows to merge them into one record'
      : `Merge ${selected} rows into one record — files combine, details editable`;
  }

  // Deposit is contextual: only meaningful — therefore only visible — when the
  // selection contains open cash receipts.
  const depositBtn = document.getElementById('fn-fdoc-deposit-wallet');
  if (depositBtn) {
    depositBtn.hidden = openReceiptIds.length === 0;
    depositBtn.title = `Deposit ${openReceiptIds.length} cash receipt${openReceiptIds.length === 1 ? '' : 's'} into the bank — moves money out of the wallet float`;
  }

  const delBtn = document.getElementById('fn-fdoc-bulk-delete');
  if (delBtn) {
    delBtn.disabled = !canDeleteFinanceDocs() || selected === 0;
    delBtn.title = selected
      ? `Permanently delete ${selected} bill(s)/receipt(s) — cannot be undone`
      : 'Tick rows to delete them';
  }
  refreshCapabilityGates(document.getElementById('fn-subview-finance-docs') || document);
};

const selectedDocIds = () =>
  [...document.querySelectorAll('#fn-fdoc-table-body .fdoc-row-check:checked')]
    .map((el) => el.value)
    .filter(Boolean);

const selectedUnlinkedDocIds = () =>
  selectedDocIds().filter((id) => {
    const doc = (fnFinances().financeDocuments || []).find((d) => d.id === id);
    return doc && bookStatus(doc) !== 'linked' && !doc.transaction_id;
  });

const selectedOpenCashReceiptIds = () =>
  selectedUnlinkedDocIds().filter((id) => {
    const doc = (fnFinances().financeDocuments || []).find((d) => d.id === id);
    return doc && doc.kind === 'IN' && paymentInfo(doc).mode === 'cash';
  });

/** Rows currently selected in the table, as documents. */
const selectedDocs = () =>
  selectedDocIds()
    .map((id) => (fnFinances().financeDocuments || []).find((d) => String(d.id) === String(id)))
    .filter(Boolean);

const mergeFieldValues = (doc) => ({
  doc_date: String(doc.doc_date || '').slice(0, 10),
  amount: doc.amount,
  vendor_name: doc.vendor_name || '',
  cat: doc.cat || '',
  description: doc.description || '',
});

const fillMergeFields = (doc) => {
  const v = mergeFieldValues(doc);
  document.getElementById('fn-fdoc-merge-date').value = v.doc_date;
  document.getElementById('fn-fdoc-merge-amount').value = v.amount ?? '';
  document.getElementById('fn-fdoc-merge-vendor').value = v.vendor_name;
  document.getElementById('fn-fdoc-merge-description').value = v.description;
  const catSel = document.getElementById('fn-fdoc-merge-category');
  if (catSel) {
    const isIncome = doc.kind === 'IN';
    const opts = buildCategoryOptions(isIncome);
    catSel.innerHTML = opts.map((c) => {
      const val = typeof c === 'object' ? (c.value || c.name || c) : c;
      const label = typeof c === 'object' ? (c.label || c.name || c) : categoryDisplayLabel(c);
      return `<option value="${String(val).replace(/"/g, '&quot;')}">${label}</option>`;
    }).join('');
    if (v.cat && ![...catSel.options].some((o) => o.value === v.cat)) {
      const opt = document.createElement('option');
      opt.value = v.cat;
      opt.textContent = categoryDisplayLabel(v.cat);
      catSel.appendChild(opt);
    }
    catSel.value = v.cat || catSel.options[0]?.value || '';
  }
};

const closeMergeModal = () => {
  const modal = document.getElementById('fn-fdoc-merge-modal');
  if (modal) modal.hidden = true;
};

const openMergeModal = () => {
  const docs = selectedDocs();
  if (docs.length < 2) {
    alert('Tick two or more rows to merge.');
    return;
  }
  const kinds = new Set(docs.map((d) => (d.kind === 'IN' ? 'IN' : 'OUT')));
  if (kinds.size > 1) {
    alert('Bills and receipts cannot be merged together — tick rows of one type.');
    return;
  }
  const links = new Set(docs.map((d) => d.transaction_id || d.ledgerEntryId).filter(Boolean).map(String));
  if (links.size > 1) {
    alert('These rows are linked to different ledger entries — unlink them first, then merge.');
    return;
  }

  const modal = document.getElementById('fn-fdoc-merge-modal');
  const rowsEl = document.getElementById('fn-fdoc-merge-rows');
  if (!modal || !rowsEl) return;

  rowsEl.innerHTML = docs.map((d, i) => {
    const files = (d.attachment_urls || []).length;
    const date = d.doc_date
      ? new Date(d.doc_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
      : '—';
    const main = [d.vendor_name, d.description].filter(Boolean).join(' — ') || '(no details)';
    const linked = (d.transaction_id || d.ledgerEntryId) ? ' · linked' : '';
    return `<label class="fdoc-merge-row">
      <input type="radio" name="fn-fdoc-merge-primary" value="${d.id}"${i === 0 ? ' checked' : ''} />
      <span class="fdoc-merge-row__main">${main.replace(/</g, '&lt;')}</span>
      <span class="fdoc-merge-row__meta">${date} · ${formatMoney(d.amount)} · ${files} file${files === 1 ? '' : 's'}${linked}</span>
    </label>`;
  }).join('');

  const totalFiles = docs.reduce((n, d) => n + (d.attachment_urls || []).length, 0);
  const filesEl = document.getElementById('fn-fdoc-merge-files');
  if (filesEl) {
    filesEl.textContent = totalFiles
      ? `${totalFiles} file${totalFiles === 1 ? '' : 's'} across all rows will be attached to the merged record — nothing is lost.`
      : 'No files on any of the selected rows.';
  }

  fillMergeFields(docs[0]);
  rowsEl.onchange = (e) => {
    const radio = e.target.closest('input[name="fn-fdoc-merge-primary"]');
    if (!radio) return;
    const doc = docs.find((d) => String(d.id) === String(radio.value));
    if (doc) fillMergeFields(doc);
  };

  modal.hidden = false;
};

const confirmMergeDocs = async () => {
  const survivorId = document.querySelector('input[name="fn-fdoc-merge-primary"]:checked')?.value;
  const docs = selectedDocs();
  const survivor = docs.find((d) => String(d.id) === String(survivorId));
  if (!survivor) return;
  const mergeIds = docs.map((d) => String(d.id)).filter((id) => id !== String(survivorId));

  const amount = parseFloat(document.getElementById('fn-fdoc-merge-amount').value);
  if (!(amount > 0)) {
    alert('Enter a valid amount.');
    return;
  }
  const docDate = document.getElementById('fn-fdoc-merge-date').value;
  if (!docDate) {
    alert('Date is required.');
    return;
  }
  const overrides = {
    doc_date: docDate,
    amount,
    vendor_name: document.getElementById('fn-fdoc-merge-vendor').value.trim() || null,
    cat: document.getElementById('fn-fdoc-merge-category').value || null,
    description: document.getElementById('fn-fdoc-merge-description').value.trim() || null,
  };

  const result = await postFnMutation('mergeFinanceDocuments', {
    survivor_id: survivorId,
    merge_ids: mergeIds,
    overrides,
  });

  for (const id of mergeIds) removeDocLocally(id);
  if (result?.document) applyDocLocally(result.document);
  closeMergeModal();
  renderFinanceDocumentsPage();
  window.renderCashLedger?.();
};

const bulkDeleteSelectedDocs = async () => {
  if (!canDeleteFinanceDocs()) {
    alert('You do not have permission to delete bills or receipts.');
    return;
  }
  const ids = selectedDocIds();
  if (!ids.length) return;
  if (!confirm(`Delete ${ids.length} bill(s)/receipt(s)? This cannot be undone.`)) return;

  for (const document_id of ids) {
    await postFnMutation('deleteFinanceDocument', { document_id });
    removeDocLocally(document_id);
  }
  renderFinanceDocumentsPage();
  window.renderCashLedger?.();
};

const txnLabel = (txnId) => {
  if (!txnId) return '';
  const t = (fnFinances().txns || []).find((x) => x.id === txnId);
  if (!t) return 'Ledger linked';
  const d = t.date
    ? new Date(t.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
    : '';
  return `${d} · ${formatMoney(t.amount)} · ${categoryDisplayLabel(t.cat)}`;
};

/** Linked txn ids already requested from the server (avoid re-fetch loops). */
const linkedTxnRequested = new Set();

/** Batch-load linked txns not on the current ledger page, then re-paint the table. */
const fetchMissingLinkedTxns = async (docs) => {
  const have = new Set((fnFinances().txns || []).map((t) => String(t.id)));
  const missing = [...new Set(
    docs
      .filter((d) => d?.transaction_id && bookStatus(d) === 'linked')
      .map((d) => String(d.transaction_id))
      .filter((id) => !have.has(id) && !linkedTxnRequested.has(id)),
  )];
  if (!missing.length) return;
  missing.forEach((id) => linkedTxnRequested.add(id));
  try {
    const res = await financeNewFetch('/api/finance/ledger', {
      query: { transaction_ids: missing.join(','), limit: missing.length },
      timeout: 15000,
    });
    const rows = res?.rows || res?.entries || [];
    const existing = fnFinances().txns || [];
    const existingIds = new Set(existing.map((t) => String(t.id)));
    const fresh = rows.filter((t) => {
      if (!t.id && t._id) t.id = String(t._id);
      return t.id && !existingIds.has(String(t.id));
    });
    if (fresh.length) {
      fnFinances().txns = [...existing, ...fresh];
      paintFinanceDocumentsTable();
    }
  } catch { /* chip falls back to "Ledger entry" label */ }
};

/** Resolve the linked ledger txn (cache first, then server) and open its modal. */
const openLinkedLedgerTxn = async (txnId) => {
  if (!txnId) return;
  const key = String(txnId);
  let txn = (fnFinances().txns || []).find((t) => t.id === key);
  if (!txn) {
    try {
      const res = await financeNewFetch('/api/finance/ledger', {
        query: { transaction_id: key, limit: 1 },
        timeout: 15000,
      });
      const rows = res?.rows || res?.entries || [];
      txn = rows.find((t) => String(t.id) === key) || rows[0] || null;
      if (txn) {
        if (!txn.id && txn._id) txn.id = String(txn._id);
        if (!(fnFinances().txns || []).find((t) => String(t.id) === String(txn.id))) {
          (fnFinances().txns = fnFinances().txns || []).push(txn);
        }
      }
    } catch { /* fall through to alert */ }
  }
  if (!txn?.id) {
    alert('Linked ledger entry not found.');
    return;
  }
  const { ensureFinanceModals } = await import('./accountsChrome.js');
  await ensureFinanceModals();
  if (typeof window.viewLedgerTxn === 'function') window.viewLedgerTxn(txn);
};

/** Excel-style sortable/filterable header cells (per-column menus). */
const renderFdocTableHead = () => {
  const cells = {
    date: renderFdocColHeader('Date', { filterKey: 'date' }),
    kind: renderFdocColHeader('Kind', { filterKey: 'kind' }),
    cat: renderFdocColHeader('Category / sub', { filterKey: 'cat' }),
    particulars: renderFdocColHeader('Particulars', { filterKey: 'particulars' }),
    wallet: renderFdocColHeader('Wallet', { filterKey: 'wallet' }),
    amount: renderFdocColHeader('Amount', { filterKey: 'amount', align: 'right' }),
    status: renderFdocColHeader('Status', { filterKey: 'status' }),
  };
  for (const [key, html] of Object.entries(cells)) {
    const th = document.querySelector(`#fn-subview-finance-docs th[data-fdoc-th="${key}"]`);
    if (th) th.innerHTML = html;
  }
  wireFdocExcelColFilters(document.getElementById('fn-subview-finance-docs'));
};

const paintFinanceDocumentsTable = () => {
  const body = document.getElementById('fn-fdoc-table-body');
  if (!body) return;

  applyFinanceDocsStaffMode();
  renderFdocTableHead();
  const staffOnly = isStaffBillsOnly();
  const manage = canManageFinanceDocs();

  const docs = filteredDocs();
  const selectAll = document.getElementById('fn-fdoc-select-all');
  if (selectAll) {
    selectAll.checked = false;
    selectAll.hidden = staffOnly;
  }

  if (!docs.length) {
    body.innerHTML = listState.loading
      ? `<tr><td colspan="11" class="fa-panel__hint">Loading bills &amp; receipts…</td></tr>`
      : `<tr><td colspan="11" class="fa-panel__hint">No bills or receipts yet. Use Add bill / Add receipt, or Import Excel (Expenses + Income sheets). Attachments go to private Cloudflare R2.</td></tr>`;
    syncBulkActionButtons();
    return;
  }

  body.innerHTML = docs.map((d) => {
    const date = d.doc_date
      ? new Date(`${String(d.doc_date).slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', {
        day: '2-digit', month: 'short', year: '2-digit',
      })
      : '—';
    const status = bookStatus(d);
    const statusText = bookStatusLabel(d);
    const statusClass = status === 'linked'
      ? 'fdoc-status--linked'
      : status === 'paid'
        ? (isChequeFinanceDocument(d) ? 'fdoc-status--cheque-ready' : 'fdoc-status--paid')
        : 'fdoc-status--unpaid';
    const linkLabel = status === 'linked'
      ? `<span class="fdoc-status ${statusClass}" title="${esc(txnLabel(d.transaction_id))}">${esc(statusText)}</span>`
      : `<span class="fdoc-status ${statusClass}">${esc(statusText)}</span>`;
    const linkBtn = manage
      ? (status === 'linked'
        ? `<button type="button" class="btn btn-outline btn--small btn--icon fdoc-link-btn--linked" data-cap="accounts.docs_manage" data-fdoc-unlink="${esc(d.id)}" title="Linked to a ledger payment — click to unlink" aria-label="Linked — unlink"><i class="fa-solid fa-link-slash" aria-hidden="true"></i></button>`
        : `<button type="button" class="btn btn-outline btn--small btn--icon" data-cap="accounts.docs_manage" data-fdoc-link="${esc(d.id)}" title="Link to ledger" aria-label="Link"><i class="fa-solid fa-link" aria-hidden="true"></i></button>`)
      : '';
    const linkedTxn = status === 'linked' && d.transaction_id
      ? (fnFinances().txns || []).find((t) => t.id === d.transaction_id)
      : null;
    let linkedTxnChip = '';
    if (status === 'linked' && d.transaction_id) {
      const chipLabel = linkedTxn
        ? `${linkedTxn.date ? new Date(linkedTxn.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : ''} · ₹${Math.abs(parseFloat(linkedTxn.amount || 0)).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
        : 'Ledger entry';
      linkedTxnChip = `<button type="button" class="fdoc-linked-chip" data-fdoc-open-txn="${esc(d.transaction_id)}" title="${esc(txnLabel(d.transaction_id))} — open ledger entry" aria-label="Open linked ledger entry">
        <i class="fa-solid fa-link" aria-hidden="true"></i> ${esc(chipLabel)}
      </button>`;
    }
    const attachCount = Array.isArray(d.attachment_urls) ? d.attachment_urls.length : 0;
    const attachCell = attachCount
      ? `<button type="button" class="fdoc-att-count" data-fdoc-preview="${esc(d.id)}" data-preview-idx="0" title="${attachCount} file${attachCount === 1 ? '' : 's'} — click to preview" aria-label="Preview ${attachCount} attached file${attachCount === 1 ? '' : 's'}"><i class="fa-solid fa-paperclip" aria-hidden="true"></i> ${attachCount}</button>`
      : '';
    let cashFloatBtn = '';
    if (linkedTxn && canMarkLinkedTxnAsCashFloat(linkedTxn)) {
      const floatActive = isLinkedTxnCashFloatActive(linkedTxn);
      const floatTitle = floatActive
        ? 'Remove from Petty Cash float buckets'
        : (linkedTxn.exclude_from_cash_float
          ? 'Add back to Petty Cash float buckets'
          : 'Mark linked ledger as cash float (Petty Cash funding)');
      const floatIcon = floatActive
        ? '<i class="fa-solid fa-wallet" aria-hidden="true"></i>'
        : '<i class="fa-regular fa-wallet" aria-hidden="true"></i>';
      cashFloatBtn = `<button type="button" class="btn btn-outline btn--small btn--icon" data-cap="accounts.edit" data-fdoc-cash-float="${esc(d.id)}" data-txn="${esc(linkedTxn.id)}" title="${floatTitle}" aria-label="Cash float">${floatIcon}</button>`;
    }
    const pay = paymentInfo(d);
    const payClass = pay.mode === 'cash'
      ? 'fdoc-pay fdoc-pay--cash'
      : pay.mode === 'cheque'
        ? 'fdoc-pay fdoc-pay--cheque'
        : pay.mode === 'online'
          ? 'fdoc-pay fdoc-pay--online'
          : (pay.mode === 'unpaid' ? 'fdoc-pay fdoc-pay--unpaid' : 'fdoc-pay');
    const isIncome = d.kind === 'IN';
    const walletRaw = String(d.payment_mode || '').toUpperCase();
    // Linked docs carry no payment note — the wallet evidence lives on the
    // ledger entry, so resolve it from the loaded txns when possible.
    const linkedWallet = d.transaction_id
      ? String((fnFinances().txns || []).find((t) => String(t.id) === String(d.transaction_id))?.wallet || '').toUpperCase()
      : '';
    // payment_mode is only stamped on Excel imports — fall back to the notes-derived mode.
    const walletLabel = walletRaw === 'BANK' ? 'Bank'
      : walletRaw === 'CASH' ? 'Cash'
        : pay.mode === 'cash' ? 'Cash'
          : (pay.mode === 'cheque' || pay.mode === 'online') ? 'Bank'
            : linkedWallet === 'BANK' ? 'Bank'
              : linkedWallet === 'CASH' ? 'Cash'
                : '—';
    const staffCanTouch = staffOnly && status !== 'linked';
    const canAttachRow = manage || staffCanTouch;
    const menuItems = [];
    if (canAttachRow) {
      menuItems.push(`<button type="button" class="fdoc-attach-menu__item" data-fdoc-attach="${esc(d.id)}" role="menuitem"><i class="fa-solid fa-paperclip" aria-hidden="true"></i> Attach file or photo</button>`);
    }
    if (cashFloatBtn) {
      menuItems.push(cashFloatBtn
        .replace('class="btn btn-outline btn--small btn--icon"', 'class="fdoc-attach-menu__item"')
        .replace(/(<i class="fa-(?:regular|solid) fa-wallet" aria-hidden="true"><\/i>)/, '$1 Cash float'));
    }
    if (manage || staffCanTouch) {
      menuItems.push(`<button type="button" class="fdoc-attach-menu__item" data-fdoc-edit="${esc(d.id)}" role="menuitem"><i class="fa-solid fa-pen" aria-hidden="true"></i> Edit${staffOnly && !manage ? ' (unlinked)' : ''}</button>`);
    }
    if (manage && canDeleteFinanceDocs()) {
      menuItems.push(`<button type="button" class="fdoc-attach-menu__item fdoc-attach-menu__item--danger" data-cap="accounts.delete" data-fdoc-del="${esc(d.id)}" role="menuitem"><i class="fa-solid fa-trash-can" aria-hidden="true"></i> Delete</button>`);
    }
    return `<tr class="fdoc-row fdoc-row--clickable" data-doc-id="${esc(d.id)}" data-doc-kind="${isIncome ? 'IN' : 'OUT'}" title="Click row to view details">
      <td class="fdoc-check-col"${staffOnly ? ' hidden' : ''} data-cap="accounts.docs_manage">
        <input type="checkbox" class="fdoc-row-check" value="${esc(d.id)}" aria-label="Select bill" ${staffOnly ? 'disabled' : ''} />
      </td>
      <td class="fdoc-cell-open">${esc(date)}</td>
      <td class="fdoc-cell-open">${isIncome ? 'Income' : 'Expense'}</td>
      <td class="fdoc-cat-col">${renderFdocClassifyCell(d, isIncome)}</td>
      <td class="fdoc-cell-open fdoc-cell--particulars">${esc(formatVendorParticulars(d.vendor_name, d.description))}</td>
      <td class="fdoc-cell-open fdoc-cell--payment"><span class="${payClass}">${esc(pay.label)}</span></td>
      <td class="fdoc-cell-open fdoc-cell--wallet"><span class="fdoc-pay">${esc(walletLabel)}</span></td>
      <td class="cash-float-amt fdoc-cell-open">${formatMoney(d.amount)}</td>
      <td class="fdoc-status-cell">
        ${linkLabel}
        <span class="fdoc-status-cell__meta">${linkedTxnChip}</span>
      </td>
      <td class="fdoc-attach-col">${attachCell}</td>
      <td class="fdoc-actions">
        ${linkBtn}
        <button type="button" class="btn btn-outline btn--small btn--icon" data-fdoc-view="${esc(d.id)}" title="View details" aria-label="View details"><i class="fa-solid fa-eye" aria-hidden="true"></i></button>
        ${menuItems.length ? `<button type="button" class="btn btn-outline btn--small btn--icon" data-fdoc-menu-toggle="${esc(d.id)}" title="More actions" aria-label="More actions" aria-haspopup="menu"><i class="fa-solid fa-ellipsis-vertical" aria-hidden="true"></i></button>
        <div class="fdoc-attach-menu fdoc-row-menu" hidden role="menu">${menuItems.join('')}</div>` : ''}
      </td>
    </tr>`;
  }).join('');
  syncBulkActionButtons();
  refreshCapabilityGates(document.getElementById('fn-subview-finance-docs') || body);
  void fetchMissingLinkedTxns(docs);
};

export function renderFinanceDocumentsPage() {
  const body = document.getElementById('fn-fdoc-table-body');
  if (!body) return;

  applyFinanceDocsStaffMode();
  renderFdocReportBanner();
  wireFdocInfiniteScroll();

  const staffOnly = isStaffBillsOnly();
  if (!staffOnly) {
    // KPIs use aggregate working set (cash + open) merged into store
    renderFloatKpis(computeBillsCashFloatSummary());
  }

  paintFinanceDocumentsTable();
  renderFdocListChrome();

  void (async () => {
    try {
      await ensureFinanceDocumentsAggregates({
        force: aggregatesCache?.floatVersion !== FLOAT_TOTALS_VERSION,
      });
      if (!staffOnly) renderFloatKpis(computeBillsCashFloatSummary());
      await ensureFinanceDocumentsListPage();
      if (!staffOnly) renderFloatKpis(computeBillsCashFloatSummary());
      paintFinanceDocumentsTable();
      renderFdocListChrome();
    } catch (err) {
      console.warn('[fdoc] page load failed:', err?.message || err);
      if (body && !listState.items.length) {
        body.innerHTML = `<tr><td colspan="11" class="fa-panel__hint">Could not load bills: ${esc(err?.message || 'error')}</td></tr>`;
      }
    }
  })();
}

const fdocCatOptions = (isIncome) => buildCategoryOptions(isIncome);

const fdocSubOptions = (catKey) => buildSubCategoryOptions(catKey);

const renderFdocClassifyDisplay = (d, isIncome) => {
  const catKey = d.cat ? (normalizeCategoryKey(d.cat) || d.cat) : '';
  const catLabel = catKey ? categoryDisplayLabel(catKey) : '';
  const sub = String(d.sub_category || '').trim();
  let main = catLabel || 'Set category…';
  if (!isIncome && sub && sub.toLowerCase() !== catLabel.toLowerCase()) {
    main = `${catLabel} · ${sub}`;
  }
  return `<button type="button" class="fdoc-cat-display${catLabel ? '' : ' fdoc-cat-display--empty'}" data-fdoc-cat-edit="${esc(d.id)}" title="Edit category">
    <span class="fdoc-cat-display__main">${esc(main)}</span>
    <i class="fa-solid fa-pen fdoc-cat-display__pen" aria-hidden="true"></i>
  </button>`;
};

const renderFdocClassifyCell = (d, isIncome) => `
  <div class="fdoc-classify-cell">
    ${renderFdocClassifyDisplay(d, isIncome)}
    <div class="fdoc-cat-editor" hidden>
      <div class="bank-recon-classify-combobox bank-recon-classify-combobox--cat">
        <input type="text" class="bank-recon-cell-input fdoc-cat-input" placeholder="Category…" autocomplete="off" aria-label="Category" />
        <ul class="bank-recon-classify-combobox__menu" role="listbox" hidden></ul>
      </div>
      ${isIncome ? '' : `
        <div class="bank-recon-classify-combobox bank-recon-classify-combobox--sub">
          <input type="text" class="bank-recon-cell-input fdoc-sub-input" placeholder="Sub-category" autocomplete="off" aria-label="Sub-category" />
          <ul class="bank-recon-classify-combobox__menu" role="listbox" hidden></ul>
        </div>
      `}
      <div class="fdoc-cat-editor__actions">
        <button type="button" class="btn btn-primary btn--small btn--icon" data-fdoc-cat-save="${esc(d.id)}" title="Save" aria-label="Save category"><i class="fa-solid fa-check" aria-hidden="true"></i></button>
        <button type="button" class="btn btn-outline btn--small btn--icon" data-fdoc-cat-cancel="${esc(d.id)}" title="Cancel" aria-label="Cancel"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
      </div>
    </div>
  </div>`;

const openFdocCatEditor = (docId) => {
  const row = document.querySelector(`#fn-fdoc-table-body tr.fdoc-row[data-doc-id="${docId}"]`);
  if (!row) return;
  closeAllFdocCatEditors(docId);
  row.classList.add('fdoc-row--classify-open');
  const editor = row.querySelector('.fdoc-cat-editor');
  if (editor) editor.hidden = false;

  const doc = (fnFinances().financeDocuments || []).find((d) => d.id === docId);
  if (!doc) return;
  const isIncome = doc.kind === 'IN';
  const catKey = doc.cat ? (normalizeCategoryKey(doc.cat) || doc.cat) : '';

  const catInput = row.querySelector('.fdoc-cat-input');
  if (catInput) {
    catInput.value = catKey;
    setClassifyInputState(catInput, catKey && isExactListMatch(catKey, fdocCatOptions(isIncome)) ? 'known' : (catKey ? 'custom' : ''));
  }
  const subInput = row.querySelector('.fdoc-sub-input');
  if (subInput) {
    subInput.value = doc.sub_category || '';
    setClassifyInputState(
      subInput,
      doc.sub_category && isExactListMatch(doc.sub_category, fdocSubOptions(catKey)) ? 'known' : (doc.sub_category ? 'custom' : ''),
    );
  }

  if (!row.dataset.classifyWired) {
    row.dataset.classifyWired = '1';
    const catWrap = row.querySelector('.bank-recon-classify-combobox--cat');
    if (catWrap) {
      wireClassifyCombobox(catWrap, {
        getOptions: () => fdocCatOptions(isIncome),
        onCustomSelect: (value) => {
          registerCustomCategory(value, isIncome);
        },
        onKnownSelect: () => {
          if (subInput) {
            subInput.value = '';
            setClassifyInputState(subInput, '');
          }
        },
      });
    }
    const subWrap = row.querySelector('.bank-recon-classify-combobox--sub');
    if (subWrap) {
      wireClassifyCombobox(subWrap, {
        getOptions: () => {
          const raw = row.querySelector('.fdoc-cat-input')?.value?.trim() || '';
          const key = normalizeCategoryKey(isExactListMatch(raw, fdocCatOptions(isIncome)) || raw) || raw;
          return fdocSubOptions(key);
        },
        onCustomSelect: (value) => {
          const raw = row.querySelector('.fdoc-cat-input')?.value?.trim() || '';
          const key = normalizeCategoryKey(isExactListMatch(raw, fdocCatOptions(isIncome)) || raw) || raw;
          registerCustomSubCategory(key, value);
        },
      });
    }
  }

  catInput?.focus();
};

const closeAllFdocCatEditors = (exceptId = null) => {
  document.querySelectorAll('#fn-fdoc-table-body tr.fdoc-row').forEach((row) => {
    if (exceptId && row.dataset.docId === exceptId) return;
    row.classList.remove('fdoc-row--classify-open');
    const editor = row.querySelector('.fdoc-cat-editor');
    if (editor) editor.hidden = true;
  });
};

const saveFdocClassifyRow = async (row) => {
  const docId = row?.dataset?.docId;
  const existing = (fnFinances().financeDocuments || []).find((d) => d.id === docId);
  if (!existing) return;
  const apartment_id = portalState.access?.activeApartmentId;
  if (!apartment_id) return;

  const isIncome = existing.kind === 'IN';
  const rawCat = row.querySelector('.fdoc-cat-input')?.value?.trim() || '';
  const options = fdocCatOptions(isIncome);
  const matched = isExactListMatch(rawCat, options);
  const cat = rawCat
    ? (normalizeCategoryKey(matched || rawCat) || matched || rawCat)
    : (existing.cat || (isIncome ? 'Other Income' : 'Other'));
  const sub_category = isIncome
    ? null
    : (row.querySelector('.fdoc-sub-input')?.value?.trim() || null);

  if (cat === existing.cat && (sub_category || null) === (existing.sub_category || null)) {
    closeAllFdocCatEditors();
    return;
  }

  row.classList.add('fdoc-row--saving');
  try {
    const result = await postFnMutation('saveFinanceDocument', {
      apartment_id,
      document: { ...existing, cat, sub_category },
      keepAttachments: Array.isArray(existing.attachment_urls) ? existing.attachment_urls : [],
      removeAttachments: [],
      newAttachmentFiles: [],
    });
    if (result.document) applyDocLocally(result.document);
    if (sub_category && cat && !isIncome) {
      if (!fnFinances().subCategories) fnFinances().subCategories = [];
      const exists = fnFinances().subCategories.some(
        (r) => r.category === cat && r.name === sub_category,
      );
      if (!exists) {
        fnFinances().subCategories.push({ category: cat, name: sub_category });
      }
    }
    const cell = row.querySelector('.fdoc-cat-col');
    if (cell) {
      cell.innerHTML = renderFdocClassifyCell(result.document || { ...existing, cat, sub_category }, isIncome);
    }
    row.classList.remove('fdoc-row--classify-open');
    delete row.dataset.classifyWired;
  } catch (err) {
    alert(err?.message || 'Could not save category.');
  } finally {
    row.classList.remove('fdoc-row--saving');
  }
};

/** Linked cheque bills to sync — selected rows, else currently filtered linked cheques. */
const docsForCategorySync = () => {
  const selected = selectedDocIds();
  const pool = (selected.length
    ? selected.map((id) => (fnFinances().financeDocuments || []).find((d) => d.id === id)).filter(Boolean)
    : filteredDocs()
  );
  return pool.filter((d) => d.transaction_id && bookStatus(d) === 'linked' && paymentInfo(d).mode === 'cheque');
};

const syncSelectedCategories = async () => {
  const docs = docsForCategorySync();
  if (!docs.length) {
    alert('Select linked cheque bill(s), or filter to linked cheques. Cash links are not synced (1 ledger → many bills).');
    return;
  }
  const result = await postFnMutation('syncFinanceDocumentCategories', {
    document_ids: docs.map((d) => d.id),
  });
  (result.documents || []).forEach(applyDocLocally);
  (result.transactions || []).forEach((t) => applySavedTransactionLocally(t));
  renderFinanceDocumentsPage();
  window.renderCashLedger?.();
  alert(
    `Synced ${result.count || docs.length} cheque bill(s)`
    + (result.ledger_updated ? ` · updated ${result.ledger_updated} ledger row(s)` : '')
    + '.\nBank category wins when set; otherwise bill → bank.',
  );
};

/** Wire link-modal controls once so ledger edit can open them without visiting Bills first. */

/**
 * The link modal is a self-contained tool used from BOTH the docs page and the
 * ledger page — it must not depend on the docs fragment having rendered. Inject
 * into body on first use. (Was previously nested in docs.html, which broke the
 * ledger-row attach flow with "Open Bills & receipts once…".)
 */
const LINK_MODAL_HTML = `<div id="fn-fdoc-link-modal" class="fdoc-link-modal" hidden>
            <div class="fdoc-link-modal__backdrop" id="fn-fdoc-link-backdrop"></div>
            <div class="fdoc-link-modal__panel" role="dialog" aria-labelledby="fdoc-link-title">
              <div class="fdoc-link-modal__head">
                <h3 id="fn-fdoc-link-title" class="fa-panel__title" style="margin:0;">Link to ledger row</h3>
                <button type="button" class="btn btn-outline btn--small" id="fn-fdoc-link-close">Close</button>
              </div>
              <p id="fn-fdoc-link-hint" class="fa-panel__hint"></p>
              <div id="fn-fdoc-link-search-wrap" class="fdoc-link-search-wrap" hidden>
                <input type="search" id="fn-fdoc-link-search" class="expense-combobox" placeholder="Search cheque #, vendor, narration, amount…" autocomplete="off" />
                <span class="fa-info-anchor">
                  <button type="button" class="fa-info-btn" data-fa-info aria-expanded="false" aria-controls="fn-fdoc-link-search-tip" title="Search syntax help">
                    <i class="fa-solid fa-circle-info" aria-hidden="true"></i>
                    <span class="sr-only">Search syntax help</span>
                  </button>
                  <span class="fa-info-tip fa-info-tip--wide fa-info-tip--right" id="fn-fdoc-link-search-tip" hidden role="tooltip"><strong>Search syntax</strong> — same as the ledger search<br />
                    • <strong>Plain text</strong> — cheque #, vendor, narration, amount: <code>bescom</code><br />
                    • <strong>Wildcards</strong> — <code>bes*com</code>, <code>ch?que</code><br />
                    • <strong>Month</strong> — <code>nov</code>, <code>nov 2026</code><br />
                    • <strong>Exact day</strong> — <code>13-11-2026</code><br />
                    • <strong>Range</strong> — <code>01-11-2026 to 30-11-2026</code></span>
                </span>
              </div>
              <label id="fn-fdoc-link-wallet-wrap" class="fdoc-link-wallet-wrap" hidden>
                <input type="checkbox" id="fn-fdoc-link-wallet-float" checked />
                <span>Use wallet float when bank deposit ≠ selected receipts</span>
              </label>
              <div id="fn-fdoc-link-list" class="fdoc-link-list"></div>
              <div id="fn-fdoc-link-attachbar" class="fdoc-link-attachbar" hidden>
                <span id="fn-fdoc-link-attachbar-summary" class="fdoc-link-attachbar__summary"></span>
                <button type="button" class="fdoc-bulk-btn fdoc-bulk-btn--primary" id="fn-fdoc-link-attachbar-go" disabled>Link</button>
              </div>
            </div>
          </div>`;

const ensureLinkModalDom = () => {
  if (!document.getElementById('fn-fdoc-link-modal')) {
    document.body.insertAdjacentHTML('beforeend', LINK_MODAL_HTML);
  }
};

const ensureLinkModalWired = () => {
  ensureLinkModalDom();
  const modal = document.getElementById('fn-fdoc-link-modal');
  if (!modal || modal.dataset.linkWired === '1') return;
  modal.dataset.linkWired = '1';

  document.getElementById('fn-fdoc-link-close')?.addEventListener('click', closeLinkModal);
  document.getElementById('fn-fdoc-link-backdrop')?.addEventListener('click', closeLinkModal);
  document.getElementById('fn-fdoc-link-search')?.addEventListener('input', (e) => {
    linkPicker.search = e.target.value || '';
    if (linkSearchTimer) clearTimeout(linkSearchTimer);
    const hasQuery = Boolean(String(linkPicker.search).trim());
    // cash mode has no search box and stays client-side; cleared queries
    // refresh instantly; all other modes are API-backed and debounced.
    if (!hasQuery || linkPicker.mode === 'cash') {
      refreshLinkModalList();
      return;
    }
    const list = document.getElementById('fn-fdoc-link-list');
    if (list) list.innerHTML = '<p class="fa-panel__hint" style="margin:0.5rem 0;">Searching…</p>';
    linkSearchTimer = setTimeout(() => {
      linkSearchTimer = null;
      refreshLinkModalList();
    }, LINK_SEARCH_DEBOUNCE_MS);
  });
  document.getElementById('fn-fdoc-link-wallet-float')?.addEventListener('change', (e) => {
    linkPicker.includeWalletFloat = !!e.target.checked;
    refreshLinkModalList();
  });
  document.getElementById('fn-fdoc-link-attachbar-go')?.addEventListener('click', () => {
    const ids = [...(linkPicker.attachSelection || [])];
    if (!ids.length || !linkPicker.txnId) return;
    void linkDocsToKnownTxn(ids).catch((err) => alert(err?.message || 'Link failed.'));
  });
  document.getElementById('fn-fdoc-link-list')?.addEventListener('click', (e) => {
    const docBtn = e.target.closest('[data-link-doc]');
    if (docBtn && linkPicker.mode === 'attach-to-txn') {
      const docId = docBtn.dataset?.linkDoc;
      if (!docId) return;
      const sel = linkPicker.attachSelection || (linkPicker.attachSelection = new Set());
      if (sel.has(docId)) sel.delete(docId); else sel.add(docId);
      const on = sel.has(docId);
      docBtn.classList.toggle('fdoc-link-row--selected', on);
      docBtn.setAttribute('aria-pressed', String(on));
      const check = docBtn.querySelector('.fdoc-link-row__check');
      if (check) check.innerHTML = on ? '<i class="fa-solid fa-square-check"></i>' : '<i class="fa-regular fa-square"></i>';
      syncAttachBar();
      return;
    }
    const btn = e.target.closest('[data-link-txn]');
    if (!btn || btn.disabled || btn.classList.contains('fdoc-link-row--disabled')) return;
    const txnId = btn.dataset?.linkTxn;
    if (!txnId) return;
    if (!linkPicker.docIds.length && linkPicker.mode !== 'cash-deposit') return;
    void linkSelectedDocsToTxn(txnId).catch((err) => alert(err?.message || 'Link failed.'));
  });
};

export function initFinanceDocumentsPage() {
  const root = document.getElementById('fn-subview-finance-docs');
  if (!root) return;
  ensureLinkModalWired();
  wireImportReviewModal();
  if (root.dataset.wired) {
    renderFinanceDocumentsPage();
    return;
  }
  root.dataset.wired = '1';

  const onFilterChange = () => {
    invalidateFinanceDocsListCache();
    renderFinanceDocumentsPage();
  };

  document.getElementById('fn-fdoc-filter-kind')?.addEventListener('change', (e) => {
    filterState.kind = e.target.value;
    onFilterChange();
  });
  document.getElementById('fn-fdoc-filter-status')?.addEventListener('change', (e) => {
    filterState.status = e.target.value;
    onFilterChange();
  });
  document.getElementById('fn-fdoc-filter-pay')?.addEventListener('change', (e) => {
    filterState.pay = e.target.value || 'all';
    onFilterChange();
  });
  document.getElementById('fn-fdoc-search')?.addEventListener('input', (e) => {
    filterState.q = e.target.value || '';
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(onFilterChange, 280);
  });

  const moreBtn = document.getElementById('fn-fdoc-more-btn');
  const moreMenu = document.getElementById('fn-fdoc-more-menu');
  const closeMoreMenu = () => {
    if (moreMenu) moreMenu.hidden = true;
    document.removeEventListener('click', closeMoreMenu, true);
    document.removeEventListener('keydown', onMoreMenuKey);
  };
  const onMoreMenuKey = (e) => {
    if (e.key === 'Escape') closeMoreMenu();
  };
  moreBtn?.addEventListener('click', () => {
    if (!moreMenu) return;
    if (!moreMenu.hidden) {
      closeMoreMenu();
      return;
    }
    moreMenu.hidden = false;
    const r = moreBtn.getBoundingClientRect();
    const menuW = moreMenu.offsetWidth || 160;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - menuW - 8));
    moreMenu.style.left = `${left}px`;
    moreMenu.style.top = `${r.bottom + 4}px`;
    setTimeout(() => {
      document.addEventListener('click', closeMoreMenu, true);
      document.addEventListener('keydown', onMoreMenuKey);
    }, 0);
  });

  document.getElementById('fn-fdoc-select-all')?.addEventListener('change', (e) => {
    const on = !!e.target.checked;
    document.querySelectorAll('#fn-fdoc-table-body .fdoc-row-check').forEach((cb) => {
      cb.checked = on;
    });
    syncBulkActionButtons();
  });
  document.getElementById('fn-fdoc-table-body')?.addEventListener('change', (e) => {
    if (e.target.closest('.fdoc-row-check')) syncBulkActionButtons();
  });
  document.getElementById('fn-fdoc-deposit-wallet')?.addEventListener('click', () => {
    const receiptIds = selectedOpenCashReceiptIds();
    if (receiptIds.length) openLinkModal(receiptIds);
  });
  document.getElementById('fn-fdoc-bulk-link')?.addEventListener('click', () => {
    const ids = selectedUnlinkedDocIds();
    if (!ids.length) {
      alert('Tick at least one paid (unlinked) bill or receipt to link.');
      return;
    }
    openLinkModal(ids);
  });
  document.getElementById('fn-fdoc-bulk-merge')?.addEventListener('click', openMergeModal);
  document.getElementById('fn-fdoc-merge-close')?.addEventListener('click', closeMergeModal);
  document.getElementById('fn-fdoc-merge-cancel')?.addEventListener('click', closeMergeModal);
  document.getElementById('fn-fdoc-merge-backdrop')?.addEventListener('click', closeMergeModal);
  document.getElementById('fn-fdoc-merge-confirm')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-fdoc-merge-confirm');
    void withButtonBusy(btn, 'Merging…', confirmMergeDocs);
  });
  document.getElementById('fn-fdoc-bulk-delete')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-fdoc-bulk-delete');
    void withButtonBusy(btn, 'Deleting…', bulkDeleteSelectedDocs);
  });
  document.getElementById('fn-fdoc-sync-cats')?.addEventListener('click', () => {
    closeMoreMenu();
    const btn = document.getElementById('fn-fdoc-sync-cats');
    void withButtonBusy(btn, 'Syncing…', syncSelectedCategories);
  });

  document.getElementById('fn-fdoc-template-btn')?.addEventListener('click', () => {
    void downloadFinanceDocumentsTemplate();
  });

  const attachInput = document.getElementById('fn-fdoc-attach-input');
  const attachCamera = document.getElementById('fn-fdoc-attach-camera');
  const uploadDocFiles = async (docId, files) => {
    if (!files.length || !docId) return;
    const doc = (fnFinances().financeDocuments || []).find((d) => d.id === docId);
    if (!doc) return;
    try {
      const result = await postFnMutation('saveFinanceDocument', {
        document: {
          id: doc.id,
          kind: doc.kind === 'IN' ? 'IN' : 'OUT',
          doc_date: String(doc.doc_date || '').slice(0, 10),
          amount: round2(Number(doc.amount) || 0),
          cat: doc.cat,
          vendor_name: doc.vendor_name,
          description: doc.description,
          sub_category: doc.sub_category,
          transaction_id: doc.transaction_id || null,
          source: doc.source || 'manual',
        },
        keepAttachments: Array.isArray(doc.attachment_urls) ? doc.attachment_urls : [],
        removeAttachments: [],
        newAttachmentFiles: await filesToBase64Payload(files),
      });
      applyDocLocally(result.document);
      renderFinanceDocumentsPage();
    } catch (err) {
      alert(err?.message || 'Attach failed.');
    }
  };
  const onAttachFiles = (input) => {
    const files = [...(input.files || [])];
    const docId = input.dataset.docId;
    input.value = '';
    delete input.dataset.docId;
    void uploadDocFiles(docId, files);
  };
  attachInput?.addEventListener('change', () => onAttachFiles(attachInput));
  attachCamera?.addEventListener('change', () => onAttachFiles(attachCamera));

  // In-browser camera capture (desktops); mobile uses the native capture input.
  const cameraModal = document.getElementById('fn-fdoc-camera-modal');
  const cameraVideo = document.getElementById('fn-fdoc-camera-video');
  let cameraStream = null;
  const stopCamera = () => {
    cameraStream?.getTracks().forEach((t) => t.stop());
    cameraStream = null;
    if (cameraModal) cameraModal.hidden = true;
  };
  const openCameraCapture = async (docId) => {
    if (!cameraModal || !cameraVideo || !navigator.mediaDevices?.getUserMedia) {
      // No webcam API (old browser or non-HTTPS origin) — say why, then
      // fall back to the file input so the user isn't stuck.
      if (window.isSecureContext === false) {
        alert('In-browser camera needs HTTPS (or localhost). Opening the file picker instead.');
      }
      if (attachCamera) {
        attachCamera.dataset.docId = docId;
        attachCamera.click();
      }
      return;
    }
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
    } catch {
      try {
        cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      } catch (err) {
        alert(err?.message || 'Camera unavailable — use Choose files instead.');
        return;
      }
    }
    cameraModal.dataset.docId = docId;
    cameraVideo.srcObject = cameraStream;
    cameraModal.hidden = false;
  };
  cameraModal?.addEventListener('click', (e) => {
    if (e.target.closest('[data-camera-close]')) stopCamera();
  });
  document.getElementById('fn-fdoc-camera-shoot')?.addEventListener('click', () => {
    if (!cameraStream || !cameraVideo?.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = cameraVideo.videoWidth;
    canvas.height = cameraVideo.videoHeight;
    canvas.getContext('2d').drawImage(cameraVideo, 0, 0);
    const docId = cameraModal.dataset.docId;
    canvas.toBlob((blob) => {
      stopCamera();
      if (!blob) return;
      const file = new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' });
      void uploadDocFiles(docId, [file]);
    }, 'image/jpeg', 0.9);
  });

  // Attach source menu — one button per bill opens "Take photo" / "Choose files".
  const attachMenu = document.getElementById('fn-fdoc-attach-menu');
  const closeAttachMenu = () => {
    if (attachMenu) attachMenu.hidden = true;
    document.removeEventListener('click', closeAttachMenu, true);
    document.removeEventListener('keydown', onAttachMenuKey);
  };
  const onAttachMenuKey = (e) => {
    if (e.key === 'Escape') closeAttachMenu();
  };
  const openAttachMenu = (docId, anchorEl) => {
    if (!attachMenu || !anchorEl) return;
    attachMenu.dataset.docId = docId;
    attachMenu.hidden = false;
    const r = anchorEl.getBoundingClientRect();
    const menuW = attachMenu.offsetWidth || 160;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - menuW - 8));
    attachMenu.style.left = `${left}px`;
    attachMenu.style.top = `${r.bottom + 4}px`;
    setTimeout(() => {
      document.addEventListener('click', closeAttachMenu, true);
      document.addEventListener('keydown', onAttachMenuKey);
    }, 0);
  };
  attachMenu?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-attach-mode]');
    if (!item) return;
    e.stopPropagation();
    const docId = attachMenu.dataset.docId;
    if (item.dataset.attachMode === 'camera') {
      // Touch devices get the native camera via the capture input;
      // desktops get the in-browser getUserMedia modal.
      const isTouch = window.matchMedia?.('(pointer: coarse)').matches
        || 'ontouchstart' in window;
      if (isTouch && attachCamera) {
        attachCamera.dataset.docId = docId;
        attachCamera.click();
      } else {
        void openCameraCapture(docId);
      }
    } else if (attachInput) {
      attachInput.dataset.docId = docId;
      attachInput.click();
    }
    closeAttachMenu();
  });

  const uploadBtn = document.getElementById('fn-fdoc-upload-btn');
  const fileInput = document.getElementById('fn-fdoc-file');
  uploadBtn?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    void withButtonBusy(uploadBtn, 'Reading…', async () => {
      try {
        const { rows, undated, sheetStats } = await parseFinanceDocumentsExcel(file);
        const opened = openImportReviewModal({
          rows,
          undated,
          sheetStats,
          fileName: file.name,
        });
        if (!opened) throw new Error('Import review dialog is unavailable on this page.');
      } catch (err) {
        alert(err?.message || 'Import failed.');
      }
    });
  });

  const closeRowMenus = (except = null) => {
    document.querySelectorAll('#fn-fdoc-table-body .fdoc-row-menu:not([hidden])').forEach((menu) => {
      if (menu !== except) menu.hidden = true;
    });
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.fdoc-row-menu') && !e.target.closest('[data-fdoc-menu-toggle]')) closeRowMenus();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeRowMenus();
  });

  document.getElementById('fn-fdoc-table-body')?.addEventListener('click', (e) => {
    const menuToggle = e.target.closest('[data-fdoc-menu-toggle]');
    if (menuToggle) {
      e.stopPropagation();
      const cell = menuToggle.closest('td');
      const menu = cell?.querySelector('.fdoc-row-menu');
      if (!menu) return;
      if (!menu.hidden) {
        menu.hidden = true;
        return;
      }
      closeRowMenus();
      menu.hidden = false;
      const r = menuToggle.getBoundingClientRect();
      const menuW = menu.offsetWidth || 200;
      const menuH = menu.offsetHeight || 160;
      const left = Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8));
      const top = (r.bottom + menuH + 8 > window.innerHeight && r.top - menuH - 4 > 8)
        ? r.top - menuH - 4
        : r.bottom + 4;
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
      return;
    }
    if (e.target.closest('.fdoc-row-menu [data-fdoc-view], .fdoc-row-menu [data-fdoc-edit], .fdoc-row-menu [data-fdoc-del], .fdoc-row-menu [data-fdoc-attach]')) {
      closeRowMenus();
    }
    const attachBtn = e.target.closest('[data-fdoc-attach]');
    if (attachBtn) {
      openAttachMenu(attachBtn.dataset.fdocAttach, attachBtn);
      return;
    }
    const catEditId = e.target.closest('[data-fdoc-cat-edit]')?.dataset?.fdocCatEdit;
    if (catEditId) {
      openFdocCatEditor(catEditId);
      return;
    }
    const catSaveId = e.target.closest('[data-fdoc-cat-save]')?.dataset?.fdocCatSave;
    if (catSaveId) {
      const row = document.querySelector(`#fn-fdoc-table-body tr.fdoc-row[data-doc-id="${catSaveId}"]`);
      void saveFdocClassifyRow(row);
      return;
    }
    const catCancelId = e.target.closest('[data-fdoc-cat-cancel]')?.dataset?.fdocCatCancel;
    if (catCancelId) {
      closeAllFdocCatEditors();
      return;
    }

    const linkId = e.target.closest('[data-fdoc-link]')?.dataset?.fdocLink;
    if (linkId) {
      openLinkModal([linkId]);
      return;
    }
    const unlinkId = e.target.closest('[data-fdoc-unlink]')?.dataset?.fdocUnlink;
    if (unlinkId) {
      void postFnMutation('unlinkFinanceDocuments', { document_ids: [unlinkId] })
        .then((result) => {
          (result.documents || []).forEach(applyDocLocally);
          renderFinanceDocumentsPage();
          window.renderCashLedger?.();
          window.refreshLedgerLinkedDocsPanel?.();
          window.refreshExpensePlanDetail?.();
        })
        .catch((err) => alert(err?.message || 'Unlink failed.'));
      return;
    }

    const cashFloatBtn = e.target.closest('[data-fdoc-cash-float]');
    if (cashFloatBtn && cashFloatBtn.dataset.busy !== '1') {
      e.preventDefault();
      e.stopPropagation();
      const txnId = cashFloatBtn.dataset.txn;
      if (!txnId) return;
      const raw = (fnFinances().txns || []).find((txn) => txn.id === txnId);
      if (!raw || !canMarkLinkedTxnAsCashFloat(raw)) return;
      const isActive = isLinkedTxnCashFloatActive(raw);
      void withButtonBusy(cashFloatBtn, '…', async () => {
        await markLedgerAsCashFloat(txnId, !isActive);
        renderFinanceDocumentsPage();
        window.renderCashLedger?.();
      }).catch((err) => alert(err?.message || 'Could not update cash float mark.'));
      return;
    }

    const openTxnBtn = e.target.closest('[data-fdoc-open-txn]');
    if (openTxnBtn) {
      e.preventDefault();
      e.stopPropagation();
      void openLinkedLedgerTxn(openTxnBtn.dataset.fdocOpenTxn);
      return;
    }

    const previewBtn = e.target.closest('[data-fdoc-preview]');
    if (previewBtn) {
      e.preventDefault();
      e.stopPropagation();
      const docId = previewBtn.dataset.fdocPreview;
      const startIdx = parseInt(previewBtn.dataset.previewIdx || '0', 10) || 0;
      const doc = (fnFinances().financeDocuments || []).find((d) => d.id === docId);
      const atts = Array.isArray(doc?.attachment_urls) ? doc.attachment_urls : [];
      if (!atts.length) return;
      void (async () => {
        const { ensureFinanceModals } = await import('./accountsChrome.js');
        await ensureFinanceModals();
        await window.viewAttachmentGallery?.(atts, startIdx);
      })();
      return;
    }

    const viewId = e.target.closest('[data-fdoc-view]')?.dataset?.fdocView;
    if (viewId) {
      const doc = (fnFinances().financeDocuments || []).find((d) => d.id === viewId);
      if (doc) {
        void import('./accountsChrome.js').then(({ openFinanceDocumentModal }) => (
          openFinanceDocumentModal(doc, { readOnly: true })
        ));
      }
      return;
    }
    const editId = e.target.closest('[data-fdoc-edit]')?.dataset?.fdocEdit;
    if (editId) {
      const doc = (fnFinances().financeDocuments || []).find((d) => d.id === editId);
      if (doc) {
        void import('./accountsChrome.js').then(({ openFinanceDocumentModal }) => (
          openFinanceDocumentModal(doc)
        ));
      }
      return;
    }
    const delId = e.target.closest('[data-fdoc-del]')?.dataset?.fdocDel;
    if (delId) {
      if (!canDeleteFinanceDocs()) {
        alert('You do not have permission to delete bills or receipts.');
        return;
      }
      if (!confirm('Delete this bill / receipt?')) return;
      void postFnMutation('deleteFinanceDocument', { document_id: delId })
        .then(() => {
          removeDocLocally(delId);
          renderFinanceDocumentsPage();
        })
        .catch((err) => alert(err?.message || 'Delete failed.'));
      return;
    }

    // Click empty row area → open full detail (read-only).
    const row = e.target.closest('tr.fdoc-row[data-doc-id]');
    if (row && e.target.closest('.fdoc-cell-open, .fdoc-status-cell')) {
      if (e.target.closest('[data-fdoc-preview], .fdoc-attach-icons')) return;
      const doc = (fnFinances().financeDocuments || []).find((d) => d.id === row.dataset.docId);
      if (doc) {
        void import('./accountsChrome.js').then(({ openFinanceDocumentModal }) => (
          openFinanceDocumentModal(doc, { readOnly: true })
        ));
      }
    }
  });

  document.getElementById('fn-fdoc-funding-table')?.addEventListener('click', (e) => {
    const excludeBtn = e.target.closest('[data-funding-exclude]');
    if (excludeBtn) {
      e.preventDefault();
      e.stopPropagation();
      const txnId = excludeBtn.dataset.fundingExclude;
      if (!txnId) return;
      void withButtonBusy(excludeBtn, '…', async () => {
        const updated = await excludeLedgerFromCashFloat(txnId);
        if (updated) {
          renderFinanceDocumentsPage();
          window.renderCashLedger?.();
        }
      }).catch((err) => alert(err?.message || 'Could not exclude from float.'));
      return;
    }

    const chequeBtn = e.target.closest('[data-funding-cheque]');
    if (chequeBtn) {
      e.preventDefault();
      e.stopPropagation();
      const txnId = chequeBtn.dataset.fundingCheque;
      if (!txnId) return;
      const t = (fnFinances().txns || []).find((x) => x.id === txnId);
      const label = t
        ? `${t.date ? new Date(t.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : ''} · ${formatMoney(t.amount)} · Petty Cash cheque`.trim()
        : 'Petty Cash funding cheque';
      void import('./ledgerFilter.js').then(({ navigateToLedgerFromPivot }) => {
        navigateToLedgerFromPivot({
          type: 'OUT',
          transactionId: txnId,
          label,
        });
      });
      return;
    }

    const billsBtn = e.target.closest('[data-funding-bills]');
    if (billsBtn) {
      e.preventDefault();
      e.stopPropagation();
      const txnId = billsBtn.dataset.fundingBills;
      if (!txnId) return;
      const t = (fnFinances().txns || []).find((x) => x.id === txnId);
      const label = t
        ? `bucket ${t.date ? new Date(t.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : ''} · ${formatMoney(t.amount)}`.trim()
        : 'Petty Cash bucket';
      void import('./ledgerFilter.js').then(({ navigateToFinanceDocsFromPivot }) => {
        navigateToFinanceDocsFromPivot({
          type: 'OUT',
          transactionId: txnId,
          label,
        });
        // Ensure bill list is visible under any open funding panel.
        requestAnimationFrame(() => {
          document.getElementById('fn-fdoc-report-banner')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      });
      return;
    }

    const row = e.target.closest('tr.fdoc-funding-row[data-funding-txn]');
    if (!row) return;
    // Ignore clicks on numeric drill targets already handled above.
    if (e.target.closest('.fdoc-funding-drill, .fdoc-funding-col-actions')) return;
    const txnId = row.dataset.fundingTxn;
    if (!txnId) return;
    window.editTxn?.(txnId);
  });

  const openingDateEl = document.getElementById('fn-fdoc-cash-opening-date');
  const openingAmtEl = document.getElementById('fn-fdoc-cash-opening-amount');
  openingDateEl?.addEventListener('input', () => { openingDateEl.dataset.touched = '1'; });
  openingAmtEl?.addEventListener('input', () => { openingAmtEl.dataset.touched = '1'; });

  document.getElementById('fn-fdoc-cash-opening-save')?.addEventListener('click', () => {
    const btn = document.getElementById('fn-fdoc-cash-opening-save');
    const date = openingDateEl?.value || '';
    const raw = openingAmtEl?.value?.trim();
    const amount = raw === '' || raw == null ? null : parseFloat(raw);
    void withButtonBusy(btn, 'Saving…', async () => {
      await saveCashFloatOpening(date || '2026-04-01', amount);
      if (openingDateEl) delete openingDateEl.dataset.touched;
      if (openingAmtEl) delete openingAmtEl.dataset.touched;
      renderFinanceDocumentsPage();
    }).catch((err) => alert(err?.message || 'Could not save opening cash.'));
  });

  document.getElementById('fn-fdoc-cash-opening-match')?.addEventListener('click', () => {
    const f = computeBillsCashFloatSummary();
    const runExOpening = round2(
      (f.bankFunded || 0) - (f.linkedAmt || 0) + (f.receiptsOnHand || 0) - (f.deskDeposits || 0),
    );
    const raw = prompt(
      `Physical cash on hand now (₹)?\n\n`
      + `Without opening, the bucket run ends at ${formatMoney(runExOpening)} `
      + `(cheques ${formatMoney(f.bankFunded)} − bills ${formatMoney(f.linkedAmt)}`
      + `${(f.receiptsOnHand > 0.009 || f.deskDeposits > 0.009)
        ? ` + receipts ${formatMoney(f.receiptsOnHand)} − banked ${formatMoney(f.deskDeposits)}`
        : ''}).\n`
      + `Opening will be: physical − that run.`,
      '360',
    );
    if (raw == null) return;
    const target = parseFloat(String(raw).replace(/[,₹]/g, ''));
    if (!Number.isFinite(target)) {
      alert('Enter a valid amount.');
      return;
    }
    const opening = suggestedOpeningForTarget(f, target);
    const date = openingDateEl?.value || '2026-04-01';
    if (openingAmtEl) {
      openingAmtEl.value = String(opening);
      openingAmtEl.dataset.touched = '1';
    }
    if (openingDateEl && !openingDateEl.value) {
      openingDateEl.value = date;
      openingDateEl.dataset.touched = '1';
    }
    const ok = confirm(
      `Set opening cash to ${formatMoney(opening)} as of ${date}?\n\n`
      + `Then Left (on hand) = ${formatMoney(opening)} + ${formatMoney(runExOpening)} = ${formatMoney(target)}.\n\n`
      + `Negative monthly Left carries into the next Prev until the final Left matches ${formatMoney(target)}.`,
    );
    if (!ok) return;
    const btn = document.getElementById('fn-fdoc-cash-opening-match');
    void withButtonBusy(btn, 'Saving…', async () => {
      await saveCashFloatOpening(date, opening);
      if (openingDateEl) delete openingDateEl.dataset.touched;
      if (openingAmtEl) delete openingAmtEl.dataset.touched;
      renderFinanceDocumentsPage();
    }).catch((err) => alert(err?.message || 'Could not save opening cash.'));
  });

  renderFinanceDocumentsPage();
}

/** Mark a ledger row as cash-float funding (Petty Cash) — used from ledger actions. */
export async function markLedgerAsCashFloat(txnId, isCashFloat = true) {
  const result = await postFnMutation('setCashFloatFlag', {
    transaction_id: txnId,
    is_cash_float: isCashFloat,
    set_petty_cash_cat: true,
    // Clearing the wallet mark also opts the line out of auto Petty Cash buckets.
    exclude_from_cash_float: !isCashFloat,
  });
  if (result.transaction) applySavedTransactionLocally(result.transaction);
  return result.transaction;
}

/** Remove a funding line from Petty Cash buckets without deleting the ledger entry. */
export async function excludeLedgerFromCashFloat(txnId) {
  const linked = linkedCashTotalForTxn(txnId);
  if (linked > 0.009) {
    const ok = confirm(
      `This bucket still has ${formatMoney(linked)} in linked cash bills.\n\n`
      + 'Exclude it from Petty Cash buckets anyway?\n'
      + '(Bills stay linked on the ledger; the bucket just leaves the float list.)',
    );
    if (!ok) return null;
  } else {
    const ok = confirm(
      'Exclude this line from Petty Cash buckets?\n\n'
      + 'The ledger entry stays; it will no longer count toward float / Wallet Left.\n'
      + 'You can put it back later with the wallet icon on the Ledger.',
    );
    if (!ok) return null;
  }
  return markLedgerAsCashFloat(txnId, false);
}

const paymentNotesFromTxn = (txn) => {
  const wallet = String(txn?.wallet || '').toUpperCase();
  const type = txn?.type;
  const cat = String(txn?.cat || '');
  const ref = String(txn?.bank_reference || txn?.cheque_no || '').trim();
  const date = String(txn?.date || '').slice(0, 10);
  const paidOn = date ? `\nPaid on: ${date}` : '';
  const hay = `${ref} ${txn?.description || ''}`.toLowerCase();
  if (wallet !== 'BANK' || (cat === 'Petty Cash' && type === 'IN')) return `Payment: Cash${paidOn}`;
  if (/upi|neft|imps|rtgs|online/.test(hay)) {
    return `Online: ${ref || String(txn?.description || 'Bank').slice(0, 48)}${paidOn}`;
  }
  if (ref) return `Cheque: ${ref}${paidOn}`;
  if (wallet === 'BANK') return `Online: ${String(txn?.description || 'Bank').slice(0, 48)}${paidOn}`;
  return `Payment: Cash${paidOn}`;
};

/**
 * Create a linked bill (OUT) or receipt (IN) from a ledger transaction,
 * then open it for editing so attachments can be uploaded.
 */
export async function createFinanceDocumentFromLedgerTxn(txnId, { openEditor = true } = {}) {
  const txn = (fnFinances().txns || []).find((t) => t.id === txnId);
  if (!txn) throw new Error('Ledger entry not found.');

  const amount = Math.abs(parseFloat(txn.amount) || 0);
  if (!(amount > 0)) throw new Error('Ledger entry has no amount.');

  const kind = txn.type === 'IN' ? 'IN' : 'OUT';
  const doc_date = String(txn.date || '').slice(0, 10) || todayISO();
  const result = await postFnMutation('saveFinanceDocument', {
    document: {
      kind,
      doc_date,
      amount,
      cat: txn.cat || (kind === 'IN' ? 'Other Income' : 'Other'),
      sub_category: txn.sub_category || null,
      vendor_name: txn.vendor_name || null,
      description: txn.description || null,
      notes: paymentNotesFromTxn(txn),
      transaction_id: txn.id,
      source: 'manual',
    },
    keepAttachments: [],
    removeAttachments: [],
    newAttachmentFiles: [],
  });

  const doc = result.document;
  if (!doc?.id) throw new Error('Could not create bill/receipt.');
  applyDocLocally(doc);
  window.refreshLedgerLinkedDocsPanel?.();
  window.renderCashLedger?.();

  if (openEditor) {
    // Prefer the shared bill/receipt modal so attachments can be uploaded immediately.
    const { openFinanceDocumentModal } = await import('./accountsChrome.js');
    await openFinanceDocumentModal(doc);
  } else {
    await focusFinanceDocument(doc.id);
  }

  return doc;
}
