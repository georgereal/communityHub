import React, { useMemo, useState } from 'react';
import {
    Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
    IconButton, MenuItem, Paper, Table, TableBody, TableCell, TableContainer, TableHead,
    TableRow, TextField, Tooltip, Typography,
} from '@mui/material';
import { Add as AddIcon, Delete as DeleteIcon, DriveFileRenameOutline as RenameIcon, Edit as EditIcon, Refresh as RefreshIcon } from '@mui/icons-material';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../components/PageHeader.jsx';
import SummaryStrip from '../components/SummaryStrip.jsx';
import CapGate from '../../components/CapGate.jsx';
import ExcelColHeader, { sortAndFilterRows } from '../../listUi/ExcelColHeader.jsx';
import { defaultExpenseCategory, deleteSubCategory, expenseCategoryOptions, refreshFinanceCategoryCatalog, renameFinanceCategory, saveSubCategory, subCategories } from '../api.js';

const COLS = [
    { key: 'category', label: 'Category', canSort: true, canFilter: true },
    { key: 'name', label: 'Sub-category', canSort: true, canFilter: true },
    { key: 'use', label: 'Use count', canSort: true, canFilter: false },
];

export default function CategoriesPage() {
    const qc = useQueryClient();
    const [error, setError] = useState('');
    const [form, setForm] = useState(null);
    const [formOriginal, setFormOriginal] = useState(null);
    const [catRename, setCatRename] = useState(null);
    const [notice, setNotice] = useState('');
    const [catFilter, setCatFilter] = useState('');
    const [filter, setFilter] = useState({ category: '', name: '', use: '' });
    const [sort, setSort] = useState({ key: 'category', dir: 'asc' });

    const q = useQuery({
        queryKey: ['admin-subcats'],
        queryFn: async () => { await refreshFinanceCategoryCatalog(); return subCategories(); },
    });
    const catOptions = useMemo(() => {
        const live = expenseCategoryOptions();
        const fromRows = (q.data || []).map((r) => r.category).filter(Boolean);
        return [...new Set([...live, ...fromRows])];
    }, [q.data]);
    const list = (q.data || []).filter((r) => !catFilter || r.category === catFilter);
    const rows = useMemo(() => sortAndFilterRows(list, {
        filters: filter,
        sort,
        getText: (r, key) => (key === 'use' ? String(r.use_count || 0) : (r[key] || '')),
        getSort: (r, key) => (key === 'use' ? Number(r.use_count) || 0 : (r[key] || '')),
    }), [list, filter, sort]);

    const byCat = new Set((q.data || []).map((r) => r.category)).size;
    const cards = [
        { key: 'all', label: 'Sub-categories', value: (q.data || []).length, tone: 'default' },
        { key: 'cats', label: 'Categories in use', value: byCat, tone: 'owner' },
    ];
    const invalidate = () => qc.invalidateQueries({ queryKey: ['admin-subcats'] });

    return (
        <Box className="residents-react-page admin-app-page">
            <PageHeader
                title="Sub-categories"
                subtitle="Finer labels grouped under each expense category."
                actions={(
                    <>
                        <TextField select size="small" value={catFilter} onChange={(e) => setCatFilter(e.target.value)} sx={{ minWidth: 160 }} aria-label="Filter category">
                            <MenuItem value="">All categories</MenuItem>
                            {catOptions.map((c) => <MenuItem key={c} value={c}>{c}</MenuItem>)}
                        </TextField>
                        <Tooltip title="Refresh"><IconButton size="small" onClick={invalidate}>{q.isFetching ? <CircularProgress size={18} /> : <RefreshIcon fontSize="small" />}</IconButton></Tooltip>
                        <CapGate cap="admin.categories.edit">
                            <Tooltip title="Rename a category everywhere — updates existing records">
                                <Button variant="outlined" size="small" startIcon={<RenameIcon />} onClick={() => setCatRename({ category: catFilter || catOptions[0] || '', newCategory: '' })}>Rename category</Button>
                            </Tooltip>
                        </CapGate>
                        <CapGate cap="admin.categories.edit">
                            <Button variant="contained" size="small" startIcon={<AddIcon />} onClick={() => { setForm({ category: catOptions[0] || defaultExpenseCategory(), name: '' }); setFormOriginal(null); }}>Add</Button>
                        </CapGate>
                    </>
                )}
            />
            <SummaryStrip cards={cards} activeKey="all" />
            {error ? <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>{error}</Alert> : null}
            {notice ? <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice('')}>{notice}</Alert> : null}
            {q.isLoading ? <Box sx={{ display: 'grid', placeItems: 'center', py: 8 }}><CircularProgress /></Box> : (
                <TableContainer component={Paper}>
                    <Table size="small">
                        <TableHead>
                            <TableRow>
                                {COLS.map((col) => (
                                    <TableCell key={col.key}>
                                        <ExcelColHeader col={col} sort={sort} filterValue={filter[col.key]} onSort={(key) => setSort((p) => ({ key, dir: p.key === key && p.dir === 'asc' ? 'desc' : 'asc' }))} onFilter={(v) => setFilter((f) => ({ ...f, [col.key]: v }))} onClear={() => setFilter((f) => ({ ...f, [col.key]: '' }))} />
                                    </TableCell>
                                ))}
                                <TableCell align="right" />
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {rows.length ? rows.map((r) => (
                                <TableRow key={r.id} hover>
                                    <TableCell>{r.category}</TableCell>
                                    <TableCell><Typography fontWeight={600}>{r.name}</Typography></TableCell>
                                    <TableCell>{r.use_count || 0}</TableCell>
                                    <TableCell align="right">
                                        <CapGate cap="admin.categories.edit">
                                            <IconButton size="small" onClick={() => { setForm({ ...r }); setFormOriginal({ category: r.category, name: r.name }); }}><EditIcon fontSize="small" /></IconButton>
                                        </CapGate>
                                        <CapGate cap="admin.categories.edit">
                                            <IconButton size="small" color="error" onClick={async () => {
                                                if (!window.confirm('Delete this sub-category?')) return;
                                                try { await deleteSubCategory(r.id); invalidate(); } catch (err) { setError(err.message); }
                                            }}><DeleteIcon fontSize="small" /></IconButton>
                                        </CapGate>
                                    </TableCell>
                                </TableRow>
                            )) : <TableRow><TableCell colSpan={4}><Typography color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>No sub-categories yet.</Typography></TableCell></TableRow>}
                        </TableBody>
                    </Table>
                </TableContainer>
            )}
            <Dialog open={Boolean(form)} onClose={() => setForm(null)} fullWidth maxWidth="sm">
                <DialogTitle>{form?.id ? 'Edit sub-category' : 'Add sub-category'}</DialogTitle>
                {form?.id ? (
                    <Typography variant="caption" color="text.secondary" sx={{ px: 3, pt: 1 }}>
                        Changing the name or category renames it on all existing bills, ledger rows, rules and plans.
                    </Typography>
                ) : null}
                <DialogContent>
                    <CapGate cap="admin.categories.edit" mode="disable">
                        <Box sx={{ display: 'grid', gap: 2, mt: 1 }}>
                            <TextField select label="Category" size="small" value={form?.category || ''} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                                {[...new Set([...catOptions, form?.category].filter(Boolean))].map((c) => <MenuItem key={c} value={c}>{c}</MenuItem>)}
                            </TextField>
                            <TextField label="Name" size="small" value={form?.name || ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                        </Box>
                    </CapGate>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setForm(null)}>Cancel</Button>
                    <CapGate cap="admin.categories.edit">
                        <Button variant="contained" onClick={async () => {
                            try {
                                const renamed = formOriginal
                                    && (formOriginal.category !== form.category || formOriginal.name !== form.name?.trim());
                                if (renamed) {
                                    const res = await renameFinanceCategory({
                                        kind: 'subcategory',
                                        category: formOriginal.category,
                                        name: formOriginal.name,
                                        newCategory: form.category,
                                        newName: form.name?.trim(),
                                    });
                                    const c = res?.counts || {};
                                    setNotice(`Renamed everywhere — vouchers: ${c.vouchers || 0}, ledger rows: ${c.ledger_entries || 0}, rules: ${c.classificationRules || 0}, plans: ${c.expensePlans || 0}.`);
                                } else {
                                    await saveSubCategory(form);
                                }
                                setForm(null);
                                invalidate();
                            } catch (err) { setError(err.message); }
                        }}>Save</Button>
                    </CapGate>
                </DialogActions>
            </Dialog>
            <Dialog open={Boolean(catRename)} onClose={() => setCatRename(null)} fullWidth maxWidth="sm">
                <DialogTitle>Rename category</DialogTitle>
                <DialogContent>
                    <Typography variant="caption" color="text.secondary">
                        Renames the category string on every sub-category, bill, ledger row, classification rule and expense plan that uses it.
                    </Typography>
                    <Box sx={{ display: 'grid', gap: 2, mt: 2 }}>
                        <TextField select label="Category" size="small" value={catRename?.category || ''} onChange={(e) => setCatRename({ ...catRename, category: e.target.value })}>
                            {catOptions.map((c) => <MenuItem key={c} value={c}>{c}</MenuItem>)}
                        </TextField>
                        <TextField label="New name" size="small" value={catRename?.newCategory || ''} onChange={(e) => setCatRename({ ...catRename, newCategory: e.target.value })} placeholder="e.g. Staff Welfare" />
                    </Box>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setCatRename(null)}>Cancel</Button>
                    <CapGate cap="admin.categories.edit">
                        <Button variant="contained" onClick={async () => {
                            try {
                                const res = await renameFinanceCategory({
                                    kind: 'category',
                                    category: catRename.category,
                                    newCategory: catRename.newCategory?.trim(),
                                });
                                const c = res?.counts || {};
                                setNotice(`Renamed everywhere — sub-categories: ${c.subCategories || 0}, vouchers: ${c.vouchers || 0}, ledger rows: ${c.ledger_entries || 0}, rules: ${c.classificationRules || 0}, plans: ${c.expensePlans || 0}.`);
                                setCatRename(null);
                                invalidate();
                            } catch (err) { setError(err.message); }
                        }}>Rename everywhere</Button>
                    </CapGate>
                </DialogActions>
            </Dialog>
        </Box>
    );
}
