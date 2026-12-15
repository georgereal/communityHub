/**
 * Taxable / tax% / tax₹ / total mini-table used by expense & bill forms.
 * User can fill any consistent pair — the rest auto-computes:
 *   base + pct   → tax = base·pct/100, total = base + tax
 *   total + pct  → base = total/(1+pct/100), tax = total − base
 *   base + tax   → total = base + tax, pct = tax/base·100
 *   total + tax  → base = total − tax, pct derived
 * `total` keeps the legacy element id (e.g. cash-amt) — the value that is saved.
 */
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (el) => {
    const v = parseFloat(el?.value);
    return Number.isFinite(v) ? v : null;
};
const setNum = (el, v) => {
    if (!el) return;
    el.value = v == null || !Number.isFinite(v) ? '' : String(r2(v));
};

// Anchor state keyed by the total element — fill/reset receive fresh object
// literals at call sites, so element identity is the only reliable join.
const stateByTotalEl = new WeakMap();

export function wireTaxAmountTable({ base, pct, tax, total }) {
    const els = { base, pct, tax, total };
    // Anchored recompute — never invent tax, never fight the user:
    //
    //   • Between base and total, whichever the user touched LAST is the anchor;
    //     the other derives. Default anchor is total once it has a value — the
    //     invoice total is what people actually type.
    //   • Between pct and tax₹, whichever was touched last is the tax source;
    //     the other derives. Tax defaults to 0 — it is never auto-created.
    //   • Programmatic writes (setNum) do not fire input events, so there is no
    //     compute cycle; a reentrancy guard is belt-and-braces.
    const state = { amountAnchor: null, taxSource: null, busy: false };
    if (total) stateByTotalEl.set(total, state);

    const syncTaxFields = (b) => {
        // Keep pct and tax₹ consistent with each other given base b.
        const t = num(tax);
        const p = num(pct);
        if (state.taxSource === 'pct') {
            setNum(tax, b != null ? r2(b * (p ?? 0) / 100) : 0);
        } else if (state.taxSource === 'tax') {
            setNum(pct, b ? r2((t ?? 0) / b * 100) : 0);
        } else {
            // Nothing touched: tax 0 by definition.
            setNum(tax, 0);
            if (p == null) setNum(pct, 0);
        }
    };

    const recompute = () => {
        if (state.busy) return;
        state.busy = true;
        try {
            const anchor = state.amountAnchor
                || (num(total) != null ? 'total' : (num(base) != null ? 'base' : 'total'));
            if (anchor === 'total') {
                const tot = num(total);
                if (tot == null) {
                    setNum(base, null);
                    return;
                }
                // Total fixed: base shrinks to make room for the tax.
                const p = num(pct) ?? 0;
                if (state.taxSource === 'pct' || state.taxSource == null) {
                    const nb = r2(tot / (1 + p / 100));
                    setNum(base, nb);
                    setNum(tax, r2(tot - nb));
                } else {
                    const t = num(tax) ?? 0;
                    const nb = r2(tot - t);
                    setNum(base, nb);
                    setNum(pct, nb ? r2(t / nb * 100) : 0);
                }
            } else {
                // Base fixed: tax adds on top, total derives.
                const b = num(base);
                if (b == null) {
                    setNum(total, null);
                    return;
                }
                syncTaxFields(b);
                const t = num(tax) ?? 0;
                setNum(total, r2(b + t));
            }
        } finally {
            state.busy = false;
        }
    };

    base?.addEventListener('input', () => { state.amountAnchor = 'base'; recompute(); });
    total?.addEventListener('input', () => { state.amountAnchor = 'total'; recompute(); });
    pct?.addEventListener('input', () => { state.taxSource = 'pct'; recompute(); });
    tax?.addEventListener('input', () => { state.taxSource = 'tax'; recompute(); });

    return els;
}

/** @returns {{ taxable_amount: number|null, tax_percent: number|null, tax_amount: number|null, amount: number|null }} */
export function readTaxAmountTable({ base, pct, tax, total }) {
    const amount = num(total);
    const tax_percent = num(pct);
    const taxable_amount = num(base);
    const tax_amount = num(tax);
    return {
        taxable_amount: taxable_amount != null ? r2(taxable_amount) : null,
        tax_percent: tax_percent != null ? r2(tax_percent) : null,
        tax_amount: tax_amount != null ? r2(tax_amount) : null,
        amount: amount != null ? r2(amount) : null,
    };
}

/** Restore fields from a saved record; defaults tax% to 0. */
export function fillTaxAmountTable(els, rec = {}) {
    const { base, pct, tax, total } = els;
    setNum(total, rec.amount ?? null);
    const p = rec.tax_percent != null ? Number(rec.tax_percent) : 0;
    setNum(pct, p);
    if (rec.taxable_amount != null) {
        setNum(base, rec.taxable_amount);
        setNum(tax, rec.tax_amount ?? (r2(Number(rec.taxable_amount) * p / 100)));
    } else {
        setNum(base, null);
        setNum(tax, null);
    }
    // Programmatic population re-anchors: the saved total is the truth, and any
    // non-zero tax on the record counts as user-intended.
    const st = stateByTotalEl.get(els.total);
    if (st) {
        st.amountAnchor = num(els.total) != null ? 'total' : null;
        st.taxSource = (num(els.pct) ?? 0) !== 0 || (num(els.tax) ?? 0) !== 0 ? 'pct' : null;
    }
}

/** Clear all cells; tax% back to 0. */
export function resetTaxAmountTable(els) {
    const { base, pct, tax, total } = els;
    [base, tax, total].forEach((el) => { if (el) el.value = ''; });
    if (pct) pct.value = '0';
    const st = stateByTotalEl.get(els.total);
    if (st) {
        st.amountAnchor = null;
        st.taxSource = null;
    }
}
