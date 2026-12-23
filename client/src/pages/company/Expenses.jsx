import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  ArrowDown,
  ArrowUp,
  Banknote,
  BookOpen,
  CheckCircle2,
  Download,
  MoreHorizontal,
  Pencil,
  Plus,
  Receipt,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';

import api, { apiError } from '@/api/client';
import { PageHeader } from '@/components/ui/page-header';
import { FilterPanel, FILTER_CARD, FILTER_ROW } from '@/components/ui/filter-panel';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { SearchSelect, partyOptions } from '@/components/ui/search-select';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { Pagination } from '@/components/ui/pagination';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { ConfirmDialog, Dialog } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { usePermissions } from '@/hooks/usePermissions';
import { useAuth } from '@/hooks/useAuth';
import { formatDate, formatNumber, titleCase, formatMoney } from '@/utils/format';
import StatCard from '@/components/company/stat-card';
import {
  EXPENSE_CATEGORIES,
  EXPENSE_STATUSES,
  WorkflowDialog,
  categoryLabel,
  expenseActionsFor,
} from '@/components/company/fieldforce-shared';
import { todayInput } from '@/components/company/form-utils';
import { paymentModeLabel, paymentModesFor } from '@/lib/paymentModes';
import { Checkbox } from '@/components/ui/checkbox';
import { ReceiptButton, ReceiptPicker } from '@/components/company/expense-receipt';

const STATUS_OPTIONS = ['', ...EXPENSE_STATUSES];
const CATEGORY_OPTIONS = ['', ...EXPENSE_CATEGORIES];

const PAYMENT_MODES = ['CASH', 'UPI', 'MPESA', 'BANK_TRANSFER', 'CARD', 'CHEQUE', 'OTHER'];

/** Spends that are about getting somewhere: they ask where from and to. */
const TRAVEL_LIKE = ['TRAVEL', 'FUEL'];

const Hint = ({ children }) => <p className="mt-1 text-xs text-muted-foreground">{children}</p>;

/** Create / edit an expense claim. */
function ExpenseForm({ open, mode, initial, onClose, onSaved }) {
  const queryClient = useQueryClient();
  const { company } = useAuth();

  const [form, setForm] = useState({
    expenseDate: '',
    category: 'TRAVEL',
    amount: '',
    description: '',
    customer: '',
    fromPlace: '',
    toPlace: '',
    receipt: null,
    notes: '',
    paidFromCash: false,
  });

  useEffect(() => {
    if (!open) return;
    const file = initial?.receiptFile;
    setForm({
      expenseDate: initial?.expenseDate ? String(initial.expenseDate).slice(0, 10) : '',
      category: initial?.category || 'TRAVEL',
      amount: initial?.amount ?? '',
      description: initial?.description || '',
      customer: initial?.customer?.id || initial?.customer || '',
      fromPlace: initial?.fromPlace || '',
      toPlace: initial?.toPlace || '',
      receipt: file ? { id: file.id || file, name: initial?.receiptName || 'Bill', mime: initial?.receiptMime || '' } : null,
      notes: initial?.notes || '',
      paidFromCash: false,
    });
  }, [open, initial]);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const { data: options } = useQuery({
    queryKey: ['company', 'expenses', 'form-options'],
    queryFn: async () => {
      const { data: body } = await api.get('/v1/field-force/expenses/form-options');
      return body?.data;
    },
    enabled: open,
    staleTime: 30_000,
  });

  const mutation = useMutation({
    mutationFn: async (payload) => {
      if (mode === 'edit' && initial?.id) {
        const { data } = await api.patch(`/v1/field-force/expenses/${initial.id}`, payload);
        return data;
      }
      const { data } = await api.post('/v1/field-force/expenses', payload);
      return data;
    },
    onSuccess: (payload) => {
      toast.success(payload?.message || (mode === 'edit' ? 'Claim updated' : 'Claim saved as draft'));
      queryClient.invalidateQueries({ queryKey: ['company', 'expenses'] });
      queryClient.invalidateQueries({ queryKey: ['company', 'vans'] });
      queryClient.invalidateQueries({ queryKey: ['company', 'dashboard'] });
      onSaved?.();
      onClose();
    },
    onError: (err) => toast.error(apiError(err).message),
  });

  const money = (v) => formatMoney(v, company?.currency);
  // A van executive on duty can pay this out of today's collection.
  const vanCash = mode !== 'edit' && options?.vanCash && !options.vanCash.closed ? options.vanCash : null;
  const fromCash = Boolean(vanCash && form.paidFromCash);
  const travel = TRAVEL_LIKE.includes(form.category);
  const overCash = fromCash && Number(form.amount || 0) > Number(vanCash.inHand || 0);

  const submit = (alsoSubmit) => {
    if (form.expenseDate && form.expenseDate > todayInput()) {
      toast.error('Expense date cannot be in the future');
      return;
    }
    const payload = { category: form.category, amount: Number(form.amount) };
    if (form.expenseDate && !fromCash) payload.expenseDate = form.expenseDate;
    if (form.description.trim()) payload.description = form.description.trim();
    if (form.customer) payload.customer = form.customer;
    if (travel && form.fromPlace.trim()) payload.fromPlace = form.fromPlace.trim();
    if (travel && form.toPlace.trim()) payload.toPlace = form.toPlace.trim();
    if (form.receipt?.id) payload.receiptFile = form.receipt.id;
    else if (mode === 'edit' && initial?.receiptFile) payload.receiptFile = '';
    if (form.notes.trim()) payload.notes = form.notes.trim();
    if (fromCash) payload.paidFromCash = true;
    if ((alsoSubmit || fromCash) && mode !== 'edit') payload.submit = true;
    mutation.mutate(payload);
  };

  const canSubmit = Boolean(form.amount) && Number(form.amount) > 0 && !overCash;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={mode === 'edit' ? 'Edit claim' : 'New expense claim'}
      description={
        fromCash
          ? 'Paid from today’s collection: it goes for approval now and is settled in today’s day cashout.'
          : 'Log a field spend. Save as a draft, or submit it for approval straight away.'
      }
      size="md"
      dismissible={!mutation.isPending}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>
            Cancel
          </Button>
          {fromCash ? (
            <Button onClick={() => submit(true)} disabled={!canSubmit} loading={mutation.isPending}>
              <Send className="h-4 w-4" />
              Submit for approval
            </Button>
          ) : (
            <>
              {mode !== 'edit' && (
                <Button variant="secondary" onClick={() => submit(true)} disabled={!canSubmit} loading={mutation.isPending}>
                  <Send className="h-4 w-4" />
                  Save & submit
                </Button>
              )}
              <Button onClick={() => submit(false)} disabled={!canSubmit} loading={mutation.isPending}>
                {mode === 'edit' ? 'Save changes' : 'Save draft'}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {vanCash && (
          <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 sm:col-span-2">
            <Checkbox
              checked={form.paidFromCash}
              onChange={(e) => set('paidFromCash', e.target.checked)}
              label={`Paid from today's collection (${vanCash.van.code})`}
              description={
                vanCash.inHand > 0
                  ? `Cash in hand ${money(vanCash.inHand)} (collected ${money(vanCash.collected)}${vanCash.spent ? `, ${money(vanCash.spent)} already spent` : ''}). It is taken out of today's day cashout - you hand over the rest.`
                  : 'No cash collected today yet - collect first, or claim it normally.'
              }
              disabled={!(vanCash.inHand > 0)}
            />
            {overCash && <p className="mt-2 text-xs text-destructive">More than the cash in hand ({money(vanCash.inHand)}).</p>}
          </div>
        )}

        <div>
          <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-date">
            Date
          </label>
          <Input
            id="exp-date"
            type="date"
            value={fromCash ? todayInput() : form.expenseDate}
            max={todayInput()}
            disabled={fromCash}
            onChange={(e) => set('expenseDate', e.target.value)}
          />
          <Hint>{fromCash ? 'Today - paid from today’s cash.' : 'The day you spent the money. Blank = today.'}</Hint>
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-category">
            Category <span className="text-destructive">*</span>
          </label>
          <Select id="exp-category" value={form.category} onChange={(e) => set('category', e.target.value)}>
            {EXPENSE_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {categoryLabel(c)}
              </option>
            ))}
          </Select>
          <Hint>Fuel / travel ask where you went; food, stay, phone do not.</Hint>
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-amount">
            Amount <span className="text-destructive">*</span>
          </label>
          <Input
            id="exp-amount"
            type="number"
            min="0"
            step="0.01"
            value={form.amount}
            onChange={(e) => set('amount', e.target.value)}
            placeholder="0"
          />
          <Hint>The total on the bill.</Hint>
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-customer">
            Customer (optional)
          </label>
          <SearchSelect
            id="exp-customer"
            value={form.customer}
            onChange={(id) => set('customer', id)}
            options={[{ value: '', label: 'No customer' }, ...partyOptions(options?.customers || [])]}
            placeholder="No customer"
            aria-label="Customer"
          />
          <Hint>Only if you spent it for one shop.</Hint>
        </div>

        <div className="sm:col-span-2">
          <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-desc">
            What was it for?
          </label>
          <Input
            id="exp-desc"
            value={form.description}
            onChange={(e) => set('description', e.target.value)}
            placeholder={travel ? 'e.g. Diesel for the Hadapsar beat' : 'e.g. Lunch on the Kothrud route'}
          />
        </div>

        {travel && (
          <>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-from">
                From
              </label>
              <Input id="exp-from" value={form.fromPlace} onChange={(e) => set('fromPlace', e.target.value)} placeholder="e.g. Office / Main warehouse" />
              <Hint>Where you started.</Hint>
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-to">
                To
              </label>
              <Input id="exp-to" value={form.toPlace} onChange={(e) => set('toPlace', e.target.value)} placeholder="e.g. Hadapsar market" />
              <Hint>Where you went.</Hint>
            </div>
          </>
        )}

        <div className="sm:col-span-2">
          <span className="mb-1.5 block text-sm font-medium">Bill</span>
          <ReceiptPicker value={form.receipt} onChange={(r) => set('receipt', r)} />
          <Hint>Photo of the bill or a PDF. The approver opens it from the claim.</Hint>
        </div>

        <div className="sm:col-span-2">
          <label className="mb-1.5 block text-sm font-medium" htmlFor="exp-notes">
            Notes
          </label>
          <Input
            id="exp-notes"
            value={form.notes}
            onChange={(e) => set('notes', e.target.value)}
            placeholder="Anything the approver should know"
          />
        </div>
      </div>
    </Dialog>
  );
}

export default function Expenses() {
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { can } = usePermissions();
  const { company, user } = useAuth();
  const navigate = useNavigate();

  const searchParam = params.get('search') || '';
  const status = params.get('status') || '';
  const category = params.get('category') || '';
  const claimant = params.get('claimant') || '';
  const dateFrom = params.get('dateFrom') || '';
  const dateTo = params.get('dateTo') || '';
  const page = Number(params.get('page') || 1);
  const limit = Number(params.get('limit') || 20);
  const sort = params.get('sort') || '';
  const order = params.get('order') === 'asc' ? 'asc' : 'desc';

  const [searchDraft, setSearchDraft] = useState(searchParam);
  const [form, setForm] = useState(null); // { mode, initial }
  const [action, setAction] = useState(null); // { kind, expense }
  const [deleteTarget, setDeleteTarget] = useState(null);

  useEffect(() => {
    setSearchDraft(searchParam);
  }, [searchParam]);

  const setParam = useCallback(
    (patch) => {
      const next = new URLSearchParams(params);
      Object.entries(patch).forEach(([k, v]) => {
        if (v === undefined || v === null || v === '' || v === 'ALL') next.delete(k);
        else next.set(k, String(v));
      });
      setParams(next, { replace: true });
    },
    [params, setParams]
  );

  useEffect(() => {
    if (searchDraft === searchParam) return undefined;
    const t = setTimeout(() => {
      setParam({ search: searchDraft.trim(), page: 1 });
    }, 400);
    return () => clearTimeout(t);
  }, [searchDraft, searchParam, setParam]);

  const queryParams = useMemo(() => {
    const out = { page, limit };
    if (searchParam) out.search = searchParam;
    if (status) out.status = status;
    if (category) out.category = category;
    if (claimant) out.claimant = claimant;
    if (dateFrom) out.dateFrom = dateFrom;
    if (dateTo) out.dateTo = dateTo;
    if (sort) {
      out.sort = sort;
      out.order = order;
    }
    return out;
  }, [page, limit, searchParam, status, category, claimant, dateFrom, dateTo, sort, order]);

  const { data, isLoading, isError, error, isFetching } = useQuery({
    queryKey: ['company', 'expenses', queryParams],
    queryFn: async () => {
      const { data: body } = await api.get('/v1/field-force/expenses', { params: queryParams });
      return body;
    },
    keepPreviousData: true,
  });

  const { data: stats, isLoading: statsLoading, isError: statsFailed } = useQuery({
    queryKey: ['company', 'expenses', 'stats'],
    queryFn: async () => {
      const { data: body } = await api.get('/v1/field-force/expenses/stats');
      return body?.data;
    },
  });

  const { data: options } = useQuery({
    queryKey: ['company', 'expenses', 'form-options'],
    queryFn: async () => {
      const { data: body } = await api.get('/v1/field-force/expenses/form-options');
      return body?.data;
    },
    staleTime: 60_000,
  });

  const rows = data?.data || [];
  const meta = data?.meta || {};

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['company', 'expenses'] });
    queryClient.invalidateQueries({ queryKey: ['company', 'dashboard'] });
  };

  const deleteMutation = useMutation({
    mutationFn: (row) => api.delete(`/v1/field-force/expenses/${row.id}`),
    onSuccess: () => {
      toast.success('Draft claim deleted');
      setDeleteTarget(null);
      invalidate();
    },
    onError: (err) => toast.error(apiError(err).message),
  });

  const hasActiveFilters = Boolean(
    searchParam || status || category || claimant || dateFrom || dateTo || sort
  );

  const resetAll = () => {
    const next = new URLSearchParams();
    if (limit !== 20) next.set('limit', String(limit));
    setParams(next, { replace: true });
    setSearchDraft('');
  };

  const toggleSort = (key) => {
    if (sort === key) setParam({ order: order === 'asc' ? 'desc' : 'asc', page: 1 });
    else setParam({ sort: key, order: 'asc', page: 1 });
  };

  const money = (value) =>
    formatMoney(value, company?.currency, undefined, { decimals: 0 });

  const downloadXlsx = async () => {
    try {
      const { data } = await api.get('/v1/field-force/expenses/export', {
        params: queryParams,
        responseType: 'blob',
      });
      const url = URL.createObjectURL(new Blob([data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = `expenses-${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast.success('Expense register exported');
    } catch (err) {
      toast.error(apiError(err).message);
    }
  };

  const columns = [
    {
      key: 'expenseNo',
      header: 'Claim',
      sortable: 'expenseDate',
      render: (row) => (
        <div className="min-w-0">
          <p className="truncate font-semibold">{row.expenseNo || 'Draft'}</p>
          <p className="truncate text-xs text-muted-foreground">
            {formatDate(row.expenseDate)}
          </p>
        </div>
      ),
    },
    {
      key: 'claimantName',
      header: 'Claimant',
      render: (row) => (
        <div className="min-w-0">
          <p className="truncate font-medium">{row.claimantName || '—'}</p>
          <p className="truncate text-xs text-muted-foreground">{row.claimantRole || ' '}</p>
        </div>
      ),
    },
    {
      key: 'category',
      header: 'Category',
      sortable: 'category',
      render: (row) => <Badge tone="outline">{categoryLabel(row.category)}</Badge>,
    },
    {
      key: 'description',
      header: 'Description',
      render: (row) => (
        <p className="max-w-[16rem] truncate text-sm text-muted-foreground">
          {row.description || '—'}
        </p>
      ),
    },
    {
      key: 'amount',
      header: 'Amount',
      sortable: 'amount',
      className: 'text-right',
      render: (row) => <span className="tabular-nums">{money(row.amount)}</span>,
    },
    {
      key: 'approvedAmount',
      header: 'Approved',
      className: 'text-right',
      render: (row) => (
        <span className="tabular-nums text-muted-foreground">
          {row.approvedAmount != null ? money(row.approvedAmount) : '—'}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      sortable: 'status',
      render: (row) => (
        <div className="flex flex-wrap items-center gap-1">
          <StatusBadge status={row.status} />
          {row.paidFromCash && <Badge tone="info">From van cash</Badge>}
          {row.hasReceipt && <ReceiptButton expense={row} className="h-6 px-2 text-xs" />}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Expense Claims"
        description="Log field spends, approve them and mark reimbursements as paid."
        breadcrumbs={[{ label: 'Workspace', to: '/app' }, { label: 'Expense Claims' }]}
        actions={
          <>
            {user?.id && (
              <Button variant="outline" onClick={() => navigate(`/app/ledger/employee/${user.id}`)}>
                <BookOpen className="h-4 w-4" />
                My ledger
              </Button>
            )}
            {can('fieldforce.expenses.view') && (
              <Button variant="outline" onClick={downloadXlsx}>
                <Download className="h-4 w-4" />
                Export
              </Button>
            )}
            {can('fieldforce.expenses.manage') && (
              <Button onClick={() => setForm({ mode: 'create', initial: null })}>
                <Plus className="h-4 w-4" />
                New claim
              </Button>
            )}
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StatCard
          icon={Receipt}
          label="Total claims"
          value={formatNumber(stats?.total ?? 0)}
          hint={`${formatNumber(stats?.byStatus?.DRAFT ?? 0)} drafts`}
          loading={statsLoading}
          unavailable={statsFailed && !stats}
          tone="brand"
        />
        <StatCard
          icon={Send}
          label="Pending approval"
          value={money(stats?.pendingValue ?? 0)}
          hint={`${formatNumber(stats?.pendingCount ?? 0)} awaiting review`}
          loading={statsLoading}
          unavailable={statsFailed && !stats}
          tone="warning"
        />
        <StatCard
          icon={CheckCircle2}
          label="Approved"
          value={money(stats?.approvedValue ?? 0)}
          hint="Ready to reimburse"
          loading={statsLoading}
          unavailable={statsFailed && !stats}
          tone="info"
        />
        <StatCard
          icon={Banknote}
          label="Paid this month"
          value={money(stats?.month?.value ?? 0)}
          hint={`${formatNumber(stats?.month?.count ?? 0)} claims this month`}
          loading={statsLoading}
          unavailable={statsFailed && !stats}
          tone="success"
        />
      </div>

      <Card className={FILTER_CARD}>
        <CardContent className={FILTER_ROW}>
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder="Search claim no, claimant or description…"
              className="pl-9 pr-9"
              aria-label="Search expense claims"
            />
            {searchDraft && (
              <button
                type="button"
                onClick={() => setSearchDraft('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-accent focus-ring"
                aria-label="Clear search"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <FilterPanel
            active={[status, category, claimant, dateFrom, dateTo].filter(Boolean).length}
            onReset={hasActiveFilters ? resetAll : undefined}
          >
            <Select
              value={status}
              onChange={(e) => setParam({ status: e.target.value, page: 1 })}
              className="w-40"
              aria-label="Filter by status"
            >
              {STATUS_OPTIONS.map((value) => (
                <option key={value || 'all'} value={value}>
                  {value ? titleCase(value) : 'All statuses'}
                </option>
              ))}
            </Select>

            <Select
              value={category}
              onChange={(e) => setParam({ category: e.target.value, page: 1 })}
              className="w-44"
              aria-label="Filter by category"
            >
              {CATEGORY_OPTIONS.map((value) => (
                <option key={value || 'all'} value={value}>
                  {value ? categoryLabel(value) : 'All categories'}
                </option>
              ))}
            </Select>

            <Select
              value={claimant}
              onChange={(e) => setParam({ claimant: e.target.value, page: 1 })}
              className="w-48"
              aria-label="Filter by claimant"
            >
              <option value="">All claimants</option>
              {(options?.users || []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>

            <Input
              type="date"
              value={dateFrom}
              max={dateTo || todayInput()}
              onChange={(e) => setParam({ dateFrom: e.target.value, page: 1 })}
              className="w-40"
              aria-label="From date"
            />
            <Input
              type="date"
              value={dateTo}
              min={dateFrom || undefined}
              max={todayInput()}
              onChange={(e) => setParam({ dateTo: e.target.value, page: 1 })}
              className="w-40"
              aria-label="To date"
            />
          </FilterPanel>
        </CardContent>
      </Card>

      {isLoading ? (
        <Card>
          <CardContent className="space-y-3 py-6">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : isError ? (
        <Card>
          <EmptyState
            icon="error"
            title="Could not load expense claims"
            description={apiError(error).message}
          />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={hasActiveFilters ? 'search' : 'empty'}
            title={hasActiveFilters ? 'No matching claims' : 'No expense claims yet'}
            description={
              hasActiveFilters
                ? 'Try a different status, category, claimant or date range.'
                : 'Log your first field spend to start the reimbursement workflow.'
            }
            action={
              hasActiveFilters ? (
                <Button variant="outline" size="sm" onClick={resetAll}>
                  Clear filters
                </Button>
              ) : can('fieldforce.expenses.manage') ? (
                <Button size="sm" onClick={() => setForm({ mode: 'create', initial: null })}>
                  <Plus className="h-4 w-4" />
                  New claim
                </Button>
              ) : null
            }
          />
        </Card>
      ) : (
        <Card className={isFetching ? 'opacity-80 transition-opacity' : 'transition-opacity'}>
          <Table cards>
            <TableHeader>
              <TableRow>
                {columns.map((col) => (
                  <TableHead
                    key={col.key}
                    className={col.className}
                    sortable={col.sortable}
                    onClick={col.sortable ? () => toggleSort(col.sortable) : undefined}
                  >
                    <span className="inline-flex items-center gap-1">
                      {col.header}
                      {col.sortable && sort === col.sortable && (
                        order === 'asc' ? (
                          <ArrowUp className="h-3 w-3" aria-label="Sorted ascending" />
                        ) : (
                          <ArrowDown className="h-3 w-3" aria-label="Sorted descending" />
                        )
                      )}
                    </span>
                  </TableHead>
                ))}
                <TableHead className="w-12 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const available = expenseActionsFor(row, can);
                const isDraft = row.status === 'DRAFT' || row.status === 'REJECTED';
                return (
                  <TableRow key={row.id}>
                    {columns.map((col) => (
                      <TableCell
                        key={col.key}
                        className={col.className}
                        data-label={typeof col.header === 'string' ? col.header : undefined}
                      >
                        {col.render ? col.render(row) : row[col.key] ?? '—'}
                      </TableCell>
                    ))}
                    <TableCell className="text-right" data-actions>
                      <DropdownMenu
                        align="end"
                        width="w-56"
                        trigger={
                          <span className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-accent">
                            <MoreHorizontal className="h-4 w-4" />
                            <span className="sr-only">Actions for {row.expenseNo || row.id}</span>
                          </span>
                        }
                      >
                        {({ close }) => (
                          <>
                            {isDraft && can('fieldforce.expenses.manage') && (
                              <DropdownMenuItem
                                onClick={() => {
                                  close();
                                  setForm({ mode: 'edit', initial: row });
                                }}
                              >
                                <Pencil className="h-4 w-4" /> Edit claim
                              </DropdownMenuItem>
                            )}
                            {available.includes('submit') && (
                              <DropdownMenuItem
                                onClick={() => {
                                  close();
                                  setAction({ kind: 'submit', expense: row });
                                }}
                              >
                                <Send className="h-4 w-4" /> Submit for approval
                              </DropdownMenuItem>
                            )}
                            {available.includes('approve') && (
                              <DropdownMenuItem
                                onClick={() => {
                                  close();
                                  setAction({ kind: 'approve', expense: row });
                                }}
                              >
                                <CheckCircle2 className="h-4 w-4" /> Approve
                              </DropdownMenuItem>
                            )}
                            {available.includes('reject') && (
                              <DropdownMenuItem
                                className="text-destructive focus:text-destructive"
                                onClick={() => {
                                  close();
                                  setAction({ kind: 'reject', expense: row });
                                }}
                              >
                                <XCircle className="h-4 w-4" /> Reject
                              </DropdownMenuItem>
                            )}
                            {available.includes('pay') && (
                              <DropdownMenuItem
                                onClick={() => {
                                  close();
                                  setAction({ kind: 'pay', expense: row });
                                }}
                              >
                                <Wallet className="h-4 w-4" /> Mark as paid
                              </DropdownMenuItem>
                            )}
                            {available.includes('reopen') && (
                              <DropdownMenuItem
                                onClick={() => {
                                  close();
                                  setAction({ kind: 'reopen', expense: row });
                                }}
                              >
                                <RotateCcw className="h-4 w-4" /> Reopen
                              </DropdownMenuItem>
                            )}
                            {(row.claimant?.id || row.claimant) && (can('fieldforce.expenses.approve') || String(row.claimant?.id || row.claimant) === String(user?.id)) && (
                              <DropdownMenuItem
                                onClick={() => {
                                  close();
                                  navigate(`/app/ledger/employee/${row.claimant?.id || row.claimant}`);
                                }}
                              >
                                <BookOpen className="h-4 w-4" /> {row.claimantName ? `${row.claimantName}'s ledger` : 'Claimant ledger'}
                              </DropdownMenuItem>
                            )}
                            {isDraft && can('fieldforce.expenses.manage') && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  className="text-destructive focus:text-destructive"
                                  onClick={() => {
                                    close();
                                    setDeleteTarget(row);
                                  }}
                                >
                                  <Trash2 className="h-4 w-4" /> Delete
                                </DropdownMenuItem>
                              </>
                            )}
                          </>
                        )}
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          <Pagination
            meta={{ ...meta, page, limit }}
            onPageChange={(p) => setParam({ page: p })}
            onLimitChange={(l) => setParam({ limit: l, page: 1 })}
          />
        </Card>
      )}

      <ExpenseForm
        open={Boolean(form)}
        mode={form?.mode}
        initial={form?.initial}
        onClose={() => setForm(null)}
        onSaved={invalidate}
      />

      {action?.kind === 'submit' && (
        <WorkflowDialog
          open
          onClose={() => setAction(null)}
          onDone={invalidate}
          endpoint={`/v1/field-force/expenses/${action.expense?.id}/submit`}
          title="Submit this claim?"
          description="Once submitted only an approver can move it forward."
          subject={`${action.expense?.expenseNo || 'Draft'} · ${money(action.expense?.amount)}`}
          confirmLabel="Submit claim"
          fields={[{ name: 'note', label: 'Note (optional)', type: 'text' }]}
          errorTitle="Could not submit the claim"
          invalidateKeys={[['company', 'expenses'], ['company', 'dashboard']]}
        />
      )}

      {action?.kind === 'approve' && (
        <WorkflowDialog
          open
          onClose={() => setAction(null)}
          onDone={invalidate}
          endpoint={`/v1/field-force/expenses/${action.expense?.id}/approve`}
          title="Approve this claim?"
          description={`The claimed amount is ${money(action.expense?.amount)}. Approve in full, or enter a lower amount.`}
          subject={`${action.expense?.expenseNo || 'Claim'} · ${action.expense?.claimantName || ''}`}
          confirmLabel="Approve"
          fields={[
            { name: 'approvedAmount', label: 'Approved amount', type: 'number', min: 0 },
            { name: 'note', label: 'Note (optional)', type: 'text' },
          ]}
          errorTitle="Could not approve the claim"
          invalidateKeys={[['company', 'expenses'], ['company', 'dashboard']]}
          prepareBody={(body) => {
            const payload = { ...body };
            if (payload.approvedAmount === undefined) payload.approvedAmount = action.expense?.amount;
            return payload;
          }}
        />
      )}

      {action?.kind === 'reject' && (
        <WorkflowDialog
          open
          onClose={() => setAction(null)}
          onDone={invalidate}
          endpoint={`/v1/field-force/expenses/${action.expense?.id}/reject`}
          title="Reject this claim?"
          description="The claimant will see the reason and can edit and resubmit."
          subject={`${action.expense?.expenseNo || 'Claim'} · ${action.expense?.claimantName || ''}`}
          confirmLabel="Reject claim"
          tone="destructive"
          fields={[
            {
              name: 'reason',
              label: 'Reason for rejecting',
              type: 'text',
              required: true,
              minLength: 3,
              autoFocus: true,
            },
          ]}
          errorTitle="Could not reject the claim"
          invalidateKeys={[['company', 'expenses'], ['company', 'dashboard']]}
        />
      )}

      {action?.kind === 'pay' && (
        <WorkflowDialog
          open
          onClose={() => setAction(null)}
          onDone={invalidate}
          endpoint={`/v1/field-force/expenses/${action.expense?.id}/pay`}
          title="Mark as paid?"
          description="Record how the reimbursement was made so it lands in the pay register."
          subject={`${action.expense?.expenseNo || 'Claim'} · ${money(
            action.expense?.approvedAmount ?? action.expense?.amount
          )}`}
          confirmLabel="Mark as paid"
          fields={[
            {
              name: 'paymentMode',
              label: 'Payment mode',
              type: 'select',
              options: paymentModesFor(PAYMENT_MODES, company?.country, [action.expense?.paymentMode]).map((value) => ({
                value,
                label: paymentModeLabel(value),
              })),
              autoFocus: true,
            },
            {
              name: 'paymentReference',
              type: 'text',
              label: (v) => (v.paymentMode === 'MPESA' ? 'M-Pesa transaction code' : 'Reference (optional)'),
              required: (v) => v.paymentMode === 'MPESA',
            },
            { name: 'note', label: 'Note (optional)', type: 'text' },
          ]}
          errorTitle="Could not mark as paid"
          invalidateKeys={[['company', 'expenses'], ['company', 'dashboard']]}
        />
      )}

      {action?.kind === 'reopen' && (
        <WorkflowDialog
          open
          onClose={() => setAction(null)}
          onDone={invalidate}
          endpoint={`/v1/field-force/expenses/${action.expense?.id}/reopen`}
          title="Reopen this paid claim?"
          description="Reopening moves the claim back to approved so it can be corrected."
          subject={`${action.expense?.expenseNo || 'Claim'} · ${action.expense?.claimantName || ''}`}
          confirmLabel="Reopen claim"
          tone="destructive"
          fields={[{ name: 'note', label: 'Reason (optional)', type: 'text' }]}
          errorTitle="Could not reopen the claim"
          invalidateKeys={[['company', 'expenses'], ['company', 'dashboard']]}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteMutation.mutate(deleteTarget)}
        title="Delete this draft claim?"
        message={
          deleteTarget
            ? `${deleteTarget.expenseNo || 'This draft'} will be permanently removed. Only drafts and rejected claims can be deleted.`
            : ''
        }
        confirmLabel="Delete"
        loading={deleteMutation.isPending}
      />
    </div>
  );
}
