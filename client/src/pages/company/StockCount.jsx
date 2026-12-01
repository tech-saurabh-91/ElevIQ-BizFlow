import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { CheckCircle2, ClipboardCheck, Copy, Search } from 'lucide-react';

import api, { apiError } from '@/api/client';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input, Select, Field } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { ErrorAlert } from '@/components/ui/alert';
import { ConfirmDialog } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useLookups } from '@/hooks/useLookups';
import { todayInput } from '@/components/company/form-utils';
import { formatDate, formatNumber } from '@/utils/format';
import { cn } from '@/utils/cn';

/**
 * Physical stock count, one warehouse (or van) at a time - each godown is
 * counted on its own. Every product is listed with what the books say it
 * held at the end of the count day; type what was counted, the difference
 * shows at once, and posting adjusts only the differences (dated on the
 * count day). For the year-end count, date it on the year's last day.
 */

const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

export default function StockCount() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const { lookups } = useLookups();
  // Godowns and vans first; a damaged-goods warehouse can be counted too (not needed to close the year).
  const warehouses = [...(lookups.warehouses || [])].sort((a, b) => Number(a.type === 'DAMAGED') - Number(b.type === 'DAMAGED'));
  const warehouse = params.get('warehouse') || '';
  const maxDay = todayInput();
  const date = params.get('date') && params.get('date') <= maxDay ? params.get('date') : maxDay;
  const set = (patch) => {
    const next = new URLSearchParams(params);
    Object.entries(patch).forEach(([k, v]) => (v ? next.set(k, v) : next.delete(k)));
    setParams(next, { replace: true });
  };

  const [counts, setCounts] = useState({});
  const [search, setSearch] = useState('');
  const [withStockOnly, setWithStockOnly] = useState(true);
  const [notes, setNotes] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['company', 'inventory', 'stock-count', warehouse, date],
    queryFn: async () => (await api.get('/v1/inventory/stock-count', { params: { warehouse, date } })).data.data,
    enabled: Boolean(warehouse),
  });
  // A new warehouse or day: start a fresh sheet.
  useEffect(() => {
    setCounts({});
    setDone(null);
  }, [warehouse, date]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.rows || []).filter(
      (r) => (!withStockOnly || r.systemQty !== 0 || counts[r.product] !== undefined) && (!q || `${r.name} ${r.sku}`.toLowerCase().includes(q))
    );
  }, [data, search, withStockOnly, counts]);

  const entered = (data?.rows || []).filter((r) => num(counts[r.product]) !== null);
  const differences = entered.filter((r) => num(counts[r.product]) !== r.systemQty);
  const copyBooks = () => setCounts(Object.fromEntries(rows.map((r) => [r.product, String(r.systemQty)])));

  const post = async () => {
    setBusy(true);
    try {
      const res = await api.post('/v1/inventory/stock-count', {
        warehouse,
        countDate: date,
        notes: notes.trim() || undefined,
        counts: entered.map((r) => ({ product: r.product, counted: num(counts[r.product]) })),
      });
      toast.success(res.data.message);
      setDone(res.data.data);
      setConfirm(false);
      queryClient.invalidateQueries({ queryKey: ['company', 'inventory'] });
      queryClient.invalidateQueries({ queryKey: ['financial-years'] });
    } catch (err) {
      toast.error(apiError(err).message);
    } finally {
      setBusy(false);
    }
  };

  const nextWarehouse = warehouses[warehouses.findIndex((w) => w.id === warehouse) + 1];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Stock count"
        description="Count one warehouse or van at a time. Enter what you counted - the difference to the books is adjusted when you post."
        breadcrumbs={[{ label: 'Inventory', to: '/app/inventory' }, { label: 'Adjustments', to: '/app/inventory?tab=adjustments' }, { label: 'Stock count' }]}
      />

      <Card>
        <CardContent className="grid gap-3 py-4 sm:grid-cols-[1fr_12rem]">
          <Field label="Warehouse / van to count" required>
            <Select value={warehouse} onChange={(e) => set({ warehouse: e.target.value })} aria-label="Warehouse to count">
              <option value="">Choose…</option>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                  {w.code ? ` (${w.code})` : ''}
                  {w.type === 'DAMAGED' ? ' - damaged goods, optional' : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Count date" hint="Year-end count: the year's last day.">
            <Input type="date" value={date} max={maxDay} onChange={(e) => set({ date: e.target.value })} aria-label="Count date" />
          </Field>
        </CardContent>
      </Card>

      {done ? (
        <Card className="border-success/40">
          <CardContent className="space-y-3 py-6 text-sm">
            <p className="flex items-center gap-2 text-base font-semibold">
              <CheckCircle2 className="h-5 w-5 text-success" /> {data?.warehouse?.name} counted on {formatDate(date)}
            </p>
            <p className="text-muted-foreground">
              {done.countSheet?.length || 0} product(s) counted ·{' '}
              {done.items?.length ? `${done.items.length} difference(s) adjusted in ${done.adjustmentNo}` : 'everything matched the books'}
            </p>
            <div className="flex flex-wrap gap-2">
              {nextWarehouse && <Button onClick={() => set({ warehouse: nextWarehouse.id })}>Count {nextWarehouse.name} next</Button>}
              <Button variant="outline" onClick={() => navigate('/app/inventory?tab=adjustments')}>
                See adjustments
              </Button>
              <Button variant="outline" onClick={() => navigate('/app/year-closing')}>
                Back to Year Closing
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : !warehouse ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Choose the warehouse or van you are counting. Each one is counted and posted on its own.
          </CardContent>
        </Card>
      ) : isLoading ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : isError ? (
        <ErrorAlert title="Could not load the count sheet" message={apiError(error).message} />
      ) : (
        <Card>
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative min-w-[14rem] flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a product…" className="pl-9" aria-label="Find a product" />
              </div>
              <Checkbox checked={withStockOnly} onChange={(e) => setWithStockOnly(e.target.checked)} label="Only products the books show here" />
              <Button variant="outline" size="sm" onClick={copyBooks} title="Fill every listed product with the book quantity, then change only what differs">
                <Copy className="h-4 w-4" /> Copy book quantities
              </Button>
              {data?.lastCount && (
                <Badge tone="muted">
                  Last counted {formatDate(data.lastCount.date)} ({data.lastCount.no})
                </Badge>
              )}
            </div>

            <div className="overflow-x-auto rounded-lg border">
              <table className="table-cards w-full text-sm sm:min-w-[640px]">
                <thead className="bg-muted text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Product</th>
                    <th className="px-3 py-2 text-right font-medium">In the books</th>
                    <th className="w-36 px-3 py-2 font-medium">Counted</th>
                    <th className="px-3 py-2 text-right font-medium">Difference</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const counted = num(counts[r.product]);
                    const diff = counted === null ? null : Math.round((counted - r.systemQty) * 1000) / 1000;
                    return (
                      <tr key={r.product} className="border-t">
                        <td className="px-3 py-2">
                          <p className="font-medium">{r.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {r.sku} · {r.unit}
                          </p>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums" data-label="In the books">
                          {formatNumber(r.systemQty)}
                        </td>
                        <td className="px-3 py-2" data-label="Counted">
                          <Input
                            inputMode="decimal"
                            value={counts[r.product] ?? ''}
                            onChange={(e) => setCounts((c) => ({ ...c, [r.product]: e.target.value.replace(/[^\d.]/g, '') }))}
                            placeholder="—"
                            className="h-9 text-right"
                            aria-label={`Counted ${r.name}`}
                          />
                        </td>
                        <td
                          className={cn('px-3 py-2 text-right font-medium tabular-nums', diff > 0 && 'text-success', diff < 0 && 'text-destructive', !diff && 'text-muted-foreground')}
                          data-label="Difference"
                        >
                          {diff === null ? '—' : diff > 0 ? `+${formatNumber(diff)}` : formatNumber(diff)}
                        </td>
                      </tr>
                    );
                  })}
                  {!rows.length && (
                    <tr>
                      <td colSpan={4} className="px-3 py-8 text-center text-muted-foreground">
                        {withStockOnly ? 'The books show no stock here. Untick "Only products the books show here" to count other products.' : 'No products match.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <Field label="Notes">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Year-end count by Ramesh and Suresh" />
            </Field>

            <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center justify-between gap-2 border-t bg-background/95 px-4 py-3 backdrop-blur">
              <p className="text-sm text-muted-foreground">
                {entered.length} counted · <span className={cn(differences.length && 'font-medium text-foreground')}>{differences.length} difference(s)</span>. Products
                left blank are not changed.
              </p>
              <Button onClick={() => setConfirm(true)} disabled={!entered.length}>
                <ClipboardCheck className="h-4 w-4" /> Post count
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={post}
        loading={busy}
        tone="default"
        title={`Post the count of ${data?.warehouse?.name || 'this warehouse'}?`}
        message={
          differences.length
            ? `${differences.length} difference(s) will be adjusted, dated ${formatDate(date)}. This cannot be edited afterwards.`
            : `Everything counted matches the books. The count is recorded for ${formatDate(date)}.`
        }
        confirmLabel="Post count"
      />
    </div>
  );
}
