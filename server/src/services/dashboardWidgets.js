import { currentLocale } from '../utils/localeFormat.js';
import mongoose from 'mongoose';
import dayjs from 'dayjs';

import Invoice from '../models/Invoice.js';
import Payment from '../models/Payment.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import Attendance from '../models/Attendance.js';
import Visit from '../models/Visit.js';
import StockRequest from '../models/StockRequest.js';
import PurchaseBill from '../models/PurchaseBill.js';
import Target from '../models/Target.js';
import BeatPlan from '../models/BeatPlan.js';
import Customer from '../models/Customer.js';
import Route from '../models/Route.js';
import { startOfDay, dayKey } from './fieldForceService.js';
import { findReport } from './reportRegistry.js';

/**
 * Dashboard widgets. Each widget is a small, fast summary - a KPI tile, a
 * chart or a short list - with:
 *   roles     who gets it by default (the admin can change this per company)
 *   requires  permissions for the data it shows (always enforced)
 *   module    a plan module it belongs to (e.g. purchase)
 *   load(ctx) the data, scoped to the user (salesman: own, manager: team)
 *
 * Shapes:  kpi  { value, format, hint, trend, tone }
 *          chart { points: [{ label, value }], format }
 *          list { rows: [{ title, subtitle, value, format, to, tone }], empty }
 */

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const LIVE_INVOICE = ['ISSUED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'];
const A = 'COMPANY_ADMIN';
const M = 'MANAGER';
const C = 'ACCOUNTANT';
const W = 'WAREHOUSE';
const S = 'SALESMAN';

/** Change vs the same days of last month, as a percent (null when nothing to compare). */
const trendOf = (now, before) => (before > 0 ? r2(((now - before) / before) * 100) : null);

const windows = (tz) => {
  // Day and month boundaries in the company's timezone (servers run on UTC).
  const key = dayKey(new Date(), tz); // YYYY-MM-DD, company local
  const today = startOfDay(key, tz);
  const tomorrow = dayjs(today).add(1, 'day').toDate();
  const monthKey = `${key.slice(0, 8)}01`;
  const monthStart = startOfDay(monthKey, tz);
  const daysIn = Number(key.slice(8, 10));
  const lastMonthKey = dayjs(monthKey).subtract(1, 'month').format('YYYY-MM-DD');
  const lastMonthStart = startOfDay(lastMonthKey, tz);
  const lastMonthSameDay = dayjs(lastMonthStart).add(daysIn, 'day').toDate();
  return { today, tomorrow, monthStart, lastMonthStart, lastMonthSameDay };
};

/** The users whose numbers count (ctx.user.scopeIds from the user's data scope; null = all). */
const scopeIdsOf = (ctx) => {
  const { role, id, teamIds = [] } = ctx.user;
  if ('scopeIds' in ctx.user) return ctx.user.scopeIds ? ctx.user.scopeIds.map(oid) : null;
  if (role === S) return [oid(id)];
  if (role === M) return [id, ...teamIds].map(oid);
  return null;
};

/** { field: { $in: [users] } } by the user's data scope, {} for everyone. */
const scopeOf = (ctx, field) => {
  const ids = scopeIdsOf(ctx);
  return ids ? { [field]: { $in: ids } } : {};
};

const sumOf = async (Model, match, field, dateField, from, to) => {
  const [row] = await Model.aggregate([
    { $match: { ...match, [dateField]: { $gte: from, $lt: to } } },
    { $group: { _id: null, total: { $sum: `$${field}` }, count: { $sum: 1 } } },
  ]);
  return { total: r2(row?.total), count: row?.count || 0 };
};

const base = (ctx) => ({ companyId: oid(ctx.companyId), isDeleted: { $ne: true } });

/** Daily totals for a tile's trend line: one number per company day, `days` days ending today. */
const dailyOf = async (ctx, Model, match, field, dateField, days) => {
  const w = windows(ctx.tz);
  const from = dayjs(w.today).subtract(days - 1, 'day').toDate();
  const rows = await Model.aggregate([
    { $match: { ...match, [dateField]: { $gte: from, $lt: w.tomorrow } } },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: `$${dateField}`, timezone: ctx.tz } }, v: { $sum: `$${field}` } } },
  ]);
  const by = new Map(rows.map((x) => [x._id, x.v]));
  const todayKey = dayKey(new Date(), ctx.tz);
  return Array.from({ length: days }, (_, i) => r2(by.get(dayjs(todayKey).subtract(days - 1 - i, 'day').format('YYYY-MM-DD'))));
};
/** Days of this month so far (at least 2, so a line can be drawn). */
const monthDays = (ctx) => Math.max(2, Number(dayKey(new Date(), ctx.tz).slice(8, 10)));

// ===========================================================================

const WIDGETS = [
  {
    key: 'sales-today',
    title: 'Sales today',
    type: 'kpi',
    icon: 'IndianRupee',
    roles: [A, M, C, S],
    requires: ['invoices.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const match = { ...base(ctx), status: { $in: LIVE_INVOICE }, ...scopeOf(ctx, 'salesman') };
      const lastWeek = dayjs(w.today).subtract(7, 'day').toDate();
      const [inv, ord, before, spark] = await Promise.all([
        sumOf(Invoice, match, 'total', 'invoiceDate', w.today, w.tomorrow),
        sumOf(Order, { ...base(ctx), status: { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] }, ...scopeOf(ctx, 'salesman') }, 'total', 'orderDate', w.today, w.tomorrow),
        sumOf(Invoice, match, 'total', 'invoiceDate', lastWeek, dayjs(lastWeek).add(1, 'day').toDate()),
        dailyOf(ctx, Invoice, match, 'total', 'invoiceDate', 14),
      ]);
      return {
        value: inv.total,
        format: 'money',
        hint: `${inv.count} invoices · ${ord.count} orders booked (${ord.total.toLocaleString(currentLocale())})`,
        trend: trendOf(inv.total, before.total),
        trendLabel: 'vs same day last week',
        spark,
        tone: 'brand',
        to: '/app/reports/sales-register',
      };
    },
  },
  {
    key: 'sales-month',
    title: 'Sales this month',
    type: 'kpi',
    icon: 'TrendingUp',
    roles: [A, M, C, S],
    requires: ['invoices.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const match = { ...base(ctx), status: { $in: LIVE_INVOICE }, ...scopeOf(ctx, 'salesman') };
      const [now, before, spark] = await Promise.all([
        sumOf(Invoice, match, 'total', 'invoiceDate', w.monthStart, w.tomorrow),
        sumOf(Invoice, match, 'total', 'invoiceDate', w.lastMonthStart, w.lastMonthSameDay),
        dailyOf(ctx, Invoice, match, 'total', 'invoiceDate', monthDays(ctx)),
      ]);
      return {
        value: now.total,
        format: 'money',
        hint: `${now.count} invoices`,
        trend: trendOf(now.total, before.total),
        trendLabel: 'vs same days last month',
        spark,
        tone: 'success',
        to: '/app/reports/sales-register',
      };
    },
  },
  {
    key: 'gross-profit-month',
    title: 'Gross profit this month',
    type: 'kpi',
    icon: 'PiggyBank',
    roles: [A],
    requires: ['invoices.view', 'products.cost.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const gpOf = async (from, to) => {
        const [row] = await Invoice.aggregate([
          { $match: { ...base(ctx), status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: from, $lt: to }, ...scopeOf(ctx, 'salesman') } },
          { $unwind: '$items' },
          { $group: { _id: null, sales: { $sum: '$items.taxableAmount' }, cost: { $sum: { $multiply: ['$items.costPrice', '$items.qty'] } } } },
        ]);
        const sales = r2(row?.sales);
        return { sales, gp: r2(sales - Number(row?.cost || 0)) };
      };
      const [{ sales, gp }, before] = await Promise.all([gpOf(w.monthStart, w.tomorrow), gpOf(w.lastMonthStart, w.lastMonthSameDay)]);
      return {
        value: gp,
        format: 'money',
        hint: sales ? `Margin ${r2((gp / sales) * 100)}% on ${sales.toLocaleString(currentLocale())} sales` : 'No sales yet',
        trend: trendOf(gp, before.gp),
        trendLabel: 'vs same days last month',
        tone: gp < 0 ? 'destructive' : 'success',
        to: '/app/reports/profit-loss',
      };
    },
  },
  {
    key: 'collections-month',
    title: 'Collected this month',
    type: 'kpi',
    icon: 'Wallet',
    roles: [A, M, C, S],
    requires: ['payments.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const match = { ...base(ctx), status: 'RECEIVED', ...scopeOf(ctx, 'collectedBy') };
      const [now, before, today, spark] = await Promise.all([
        sumOf(Payment, match, 'amount', 'paymentDate', w.monthStart, w.tomorrow),
        sumOf(Payment, match, 'amount', 'paymentDate', w.lastMonthStart, w.lastMonthSameDay),
        sumOf(Payment, match, 'amount', 'paymentDate', w.today, w.tomorrow),
        dailyOf(ctx, Payment, match, 'amount', 'paymentDate', monthDays(ctx)),
      ]);
      return {
        value: now.total,
        format: 'money',
        hint: `Today ${today.total.toLocaleString(currentLocale())}`,
        trend: trendOf(now.total, before.total),
        trendLabel: 'vs same days last month',
        spark,
        tone: 'info',
        to: '/app/reports/receipt-register',
      };
    },
  },
  {
    key: 'receivables',
    title: 'Customers owe',
    type: 'kpi',
    icon: 'HandCoins',
    roles: [A, M, C],
    requires: ['invoices.view'],
    load: async (ctx) => {
      const today = startOfDay(new Date(), ctx.tz);
      const match = { ...base(ctx), status: { $in: LIVE_INVOICE }, balanceDue: { $gt: 0 }, ...scopeOf(ctx, 'salesman') };
      const [all] = await Invoice.aggregate([{ $match: match }, { $group: { _id: null, due: { $sum: '$balanceDue' } } }]);
      const [overdue] = await Invoice.aggregate([{ $match: { ...match, dueDate: { $lt: today } } }, { $group: { _id: null, due: { $sum: '$balanceDue' }, n: { $sum: 1 } } }]);
      return { value: r2(all?.due), format: 'money', hint: `${overdue?.n || 0} overdue · ${r2(overdue?.due).toLocaleString(currentLocale())}`, tone: overdue?.n ? 'warning' : 'muted' };
    },
  },
  {
    key: 'outlets-billed',
    title: 'Outlets billed this month',
    type: 'kpi',
    icon: 'Store',
    roles: [A, M, S],
    requires: ['invoices.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const match = { ...base(ctx), status: { $in: LIVE_INVOICE }, ...scopeOf(ctx, 'salesman') };
      const outlets = async (from, to) => (await Invoice.distinct('customerId', { ...match, invoiceDate: { $gte: from, $lt: to } })).length;
      const [now, before] = await Promise.all([outlets(w.monthStart, w.tomorrow), outlets(w.lastMonthStart, w.lastMonthSameDay)]);
      return { value: now, format: 'number', hint: `${before} by this day last month`, trend: trendOf(now, before), trendLabel: 'vs same days last month', tone: 'violet', to: '/app/reports/customer-health' };
    },
  },
  {
    key: 'customers-at-risk',
    title: 'Customers slipping away',
    type: 'kpi',
    icon: 'AlarmClock',
    roles: [A, M],
    requires: ['invoices.view', 'customers.view'],
    load: async (ctx) => {
      const now = Date.now();
      const rows = await Invoice.aggregate([
        { $match: { ...base(ctx), status: { $in: LIVE_INVOICE }, ...scopeOf(ctx, 'salesman') } },
        { $group: { _id: '$customerId', last: { $max: '$invoiceDate' } } },
      ]);
      const since = rows.map((x) => Math.floor((now - new Date(x.last)) / 86400000));
      const slipping = since.filter((d) => d > 30 && d <= 90).length;
      const lost = since.filter((d) => d > 90).length;
      return {
        value: slipping,
        format: 'number',
        hint: `No order in 31-90 days · ${lost} lost (90+ days)`,
        tone: slipping ? 'warning' : 'success',
        to: '/app/reports/customer-health?status=NEEDS',
      };
    },
  },
  {
    key: 'payables',
    title: 'We owe suppliers',
    type: 'kpi',
    icon: 'Landmark',
    roles: [A, C],
    module: 'purchase',
    requires: ['bills.view'],
    load: async (ctx) => {
      const weekEnd = dayjs(startOfDay(new Date(), ctx.tz)).add(7, 'day').toDate();
      const open = { ...base(ctx), status: { $in: ['POSTED', 'PARTIALLY_PAID'] }, balanceDue: { $gt: 0 } };
      const [all] = await PurchaseBill.aggregate([{ $match: open }, { $group: { _id: null, due: { $sum: '$balanceDue' } } }]);
      const [week] = await PurchaseBill.aggregate([{ $match: { ...open, dueDate: { $lt: weekEnd } } }, { $group: { _id: null, due: { $sum: '$balanceDue' }, n: { $sum: 1 } } }]);
      return { value: r2(all?.due), format: 'money', hint: `${week?.n || 0} bill(s) due in 7 days · ${r2(week?.due).toLocaleString(currentLocale())}`, tone: 'warning' };
    },
  },
  {
    key: 'stock-value',
    title: 'Stock value',
    type: 'kpi',
    icon: 'Boxes',
    roles: [A],
    requires: ['inventory.view', 'products.cost.view'],
    load: async (ctx) => {
      const [row] = await Product.aggregate([
        { $match: { ...base(ctx), isActive: { $ne: false } } },
        { $group: { _id: null, value: { $sum: { $multiply: ['$stock', { $cond: [{ $gt: ['$avgCost', 0] }, '$avgCost', '$purchasePrice'] }] } }, items: { $sum: { $cond: [{ $gt: ['$stock', 0] }, 1, 0] } } } },
      ]);
      return { value: r2(row?.value), format: 'money', hint: `${row?.items || 0} products in stock (at average cost)`, tone: 'violet' };
    },
  },
  {
    key: 'low-stock',
    title: 'Low stock',
    type: 'kpi',
    icon: 'PackageX',
    roles: [A, W, M],
    requires: ['inventory.view'],
    load: async (ctx) => {
      const [row] = await Product.aggregate([
        { $match: { ...base(ctx), isActive: { $ne: false }, $expr: { $lte: ['$stock', '$lowStockLevel'] } } },
        { $group: { _id: null, n: { $sum: 1 }, out: { $sum: { $cond: [{ $lte: ['$stock', 0] }, 1, 0] } } } },
      ]);
      return { value: row?.n || 0, format: 'number', hint: `${row?.out || 0} out of stock`, tone: row?.n ? 'destructive' : 'success', to: '/app/reports/low-stock-list' };
    },
  },
  {
    key: 'pending-approvals',
    title: 'Orders to approve',
    type: 'kpi',
    icon: 'ShieldCheck',
    roles: [A, M],
    requires: ['orders.approve'],
    load: async (ctx) => {
      const [row] = await Order.aggregate([
        { $match: { ...base(ctx), status: 'PENDING_APPROVAL', ...scopeOf(ctx, 'salesman') } },
        { $group: { _id: null, n: { $sum: 1 }, value: { $sum: '$total' } } },
      ]);
      return { value: row?.n || 0, format: 'number', hint: `Worth ${r2(row?.value).toLocaleString(currentLocale())}`, tone: row?.n ? 'warning' : 'muted', to: '/app/orders?status=PENDING_APPROVAL' };
    },
  },
  {
    key: 'team-today',
    title: 'Team on the field today',
    type: 'kpi',
    icon: 'Users',
    roles: [A, M],
    requires: ['fieldforce.attendance.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const scope = scopeIdsOf(ctx);
      const reps = await User.find({ role: S, isActive: true, ...(scope ? { _id: { $in: scope } } : {}) }).select('_id').lean();
      const ids = reps.map((u) => u._id);
      const [present, visits] = await Promise.all([
        Attendance.countDocuments({ user: { $in: ids }, day: { $gte: w.today, $lt: w.tomorrow }, status: { $in: ['PRESENT', 'HALF_DAY'] } }),
        Visit.countDocuments({ salesman: { $in: ids }, createdAt: { $gte: w.today, $lt: w.tomorrow } }),
      ]);
      return { value: `${present}/${ids.length}`, format: 'text', hint: `${visits} shop visits so far`, tone: 'brand', to: '/app/attendance' };
    },
  },
  {
    key: 'dispatch-pending',
    title: 'Orders to dispatch',
    type: 'kpi',
    icon: 'Truck',
    roles: [A, W, M],
    requires: ['orders.view'],
    load: async (ctx) => {
      const [row] = await Order.aggregate([
        { $match: { ...base(ctx), status: { $in: ['CONFIRMED', 'PARTIALLY_INVOICED', 'FULLY_INVOICED'] } } },
        { $group: { _id: null, n: { $sum: 1 }, value: { $sum: '$total' } } },
      ]);
      return { value: row?.n || 0, format: 'number', hint: `Confirmed, not yet dispatched`, tone: row?.n ? 'warning' : 'success', to: '/app/orders?status=CONFIRMED' };
    },
  },
  {
    key: 'van-requests',
    title: 'Van stock requests',
    type: 'kpi',
    icon: 'ClipboardList',
    roles: [A, W, M],
    requires: ['inventory.view'],
    load: async () => {
      const n = await StockRequest.countDocuments({ status: 'SUBMITTED' });
      return { value: n, format: 'number', hint: 'Waiting for approval', tone: n ? 'warning' : 'muted', to: '/app/stock-requests' };
    },
  },
  {
    key: 'sales-trend',
    title: 'Sales - last 30 days',
    type: 'chart',
    icon: 'LineChart',
    roles: [A, M, C, S],
    requires: ['invoices.view'],
    wide: true,
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const from = dayjs(w.today).subtract(29, 'day').toDate();
      const rows = await Invoice.aggregate([
        { $match: { ...base(ctx), status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: from, $lt: w.tomorrow }, ...scopeOf(ctx, 'salesman') } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$invoiceDate', timezone: ctx.tz } }, total: { $sum: '$total' } } },
      ]);
      const by = new Map(rows.map((x) => [x._id, x.total]));
      // Calendar days of the company (the server clock runs on UTC).
      const todayKey = dayKey(new Date(), ctx.tz);
      const points = Array.from({ length: 30 }, (_, i) => {
        const d = dayjs(todayKey).subtract(29 - i, 'day');
        return { label: d.format('D MMM'), value: r2(by.get(d.format('YYYY-MM-DD'))) };
      });
      return { points, format: 'money' };
    },
  },
  {
    key: 'top-products',
    title: 'Top products this month',
    type: 'list',
    icon: 'Package',
    roles: [A, M],
    requires: ['invoices.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const rows = await Invoice.aggregate([
        { $match: { ...base(ctx), status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: w.monthStart, $lt: w.tomorrow }, ...scopeOf(ctx, 'salesman') } },
        { $unwind: '$items' },
        // Quantity in the base unit (a carton of 10 counts as 10).
        { $group: { _id: '$items.product', name: { $first: '$items.name' }, qty: { $sum: { $ifNull: ['$items.baseQty', '$items.qty'] } }, value: { $sum: '$items.taxableAmount' } } },
        { $sort: { value: -1 } },
        { $limit: 5 },
      ]);
      return { rows: rows.map((x) => ({ title: x.name, subtitle: `${r2(x.qty)} sold`, value: r2(x.value), format: 'money' })), empty: 'No sales this month yet' };
    },
  },
  {
    key: 'top-customers',
    title: 'Top customers this month',
    type: 'list',
    icon: 'Store',
    roles: [A, M, C],
    requires: ['invoices.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const rows = await Invoice.aggregate([
        { $match: { ...base(ctx), status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: w.monthStart, $lt: w.tomorrow }, ...scopeOf(ctx, 'salesman') } },
        { $group: { _id: '$customerId', name: { $first: '$customerName' }, n: { $sum: 1 }, value: { $sum: '$total' } } },
        { $sort: { value: -1 } },
        { $limit: 5 },
      ]);
      return { rows: rows.map((x) => ({ title: x.name, subtitle: `${x.n} invoice(s)`, value: r2(x.value), format: 'money' })), empty: 'No sales this month yet' };
    },
  },
  {
    key: 'salesman-leaderboard',
    title: 'Salesman leaderboard',
    type: 'list',
    icon: 'Award',
    roles: [A, M],
    requires: ['orders.view'],
    load: async (ctx) => {
      const w = windows(ctx.tz);
      const rows = await Order.aggregate([
        { $match: { ...base(ctx), status: { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] }, orderDate: { $gte: w.monthStart, $lt: w.tomorrow }, salesman: { $ne: null }, ...scopeOf(ctx, 'salesman') } },
        { $group: { _id: '$salesman', n: { $sum: 1 }, value: { $sum: '$total' } } },
        { $sort: { value: -1 } },
        { $limit: 5 },
      ]);
      const names = new Map((await User.find({ _id: { $in: rows.map((x) => x._id) } }).select('name').lean()).map((u) => [String(u._id), u.name]));
      return { rows: rows.map((x, i) => ({ title: `${['🥇', '🥈', '🥉'][i] || `${i + 1}.`} ${names.get(String(x._id)) || '—'}`, subtitle: `${x.n} orders this month`, value: r2(x.value), format: 'money' })), empty: 'No orders booked this month' };
    },
  },
  {
    key: 'overdue-invoices',
    title: 'Overdue invoices',
    type: 'list',
    icon: 'AlarmClock',
    roles: [A, M, C, S],
    requires: ['invoices.view'],
    load: async (ctx) => {
      const today = startOfDay(new Date(), ctx.tz);
      const docs = await Invoice.find({ status: { $in: LIVE_INVOICE }, balanceDue: { $gt: 0 }, dueDate: { $lt: today }, ...scopeOf(ctx, 'salesman') })
        .select('invoiceNo customerName dueDate balanceDue')
        .sort({ dueDate: 1 })
        .limit(5)
        .lean();
      return {
        rows: docs.map((d) => ({ title: d.customerName, subtitle: `${d.invoiceNo} · ${dayjs(today).diff(dayjs(d.dueDate), 'day')} days late`, value: r2(d.balanceDue), format: 'money', tone: 'destructive', to: `/app/invoices/${d._id}` })),
        empty: 'Nothing overdue - nice!',
      };
    },
  },
  {
    key: 'bills-due',
    title: 'Supplier bills due',
    type: 'list',
    icon: 'ReceiptText',
    roles: [A, C],
    module: 'purchase',
    requires: ['bills.view'],
    load: async (ctx) => {
      const weekEnd = dayjs(startOfDay(new Date(), ctx.tz)).add(7, 'day').toDate();
      const docs = await PurchaseBill.find({ status: { $in: ['POSTED', 'PARTIALLY_PAID'] }, balanceDue: { $gt: 0 }, dueDate: { $lt: weekEnd } })
        .select('billNo supplierName supplierInvoiceNo dueDate balanceDue')
        .sort({ dueDate: 1 })
        .limit(5)
        .lean();
      return {
        rows: docs.map((d) => ({ title: d.supplierName, subtitle: `Inv ${d.supplierInvoiceNo} · due ${dayjs(d.dueDate).format('D MMM')}`, value: r2(d.balanceDue), format: 'money', tone: 'warning', to: '/app/purchase-bills' })),
        empty: 'No supplier bills due this week',
      };
    },
  },
  {
    key: 'target-progress',
    title: 'Targets this period',
    type: 'list',
    icon: 'Target',
    roles: [A, M, S],
    requires: ['fieldforce.targets.view'],
    load: async (ctx) => {
      const now = new Date();
      const docs = await Target.find({ startDate: { $lte: now }, endDate: { $gte: now }, ...scopeOf(ctx, 'salesman') })
        .select('salesmanName periodLabel targetValue achievedValue')
        .sort({ achievedValue: -1 })
        .limit(5)
        .lean();
      return {
        rows: docs.map((t) => {
          const pct = t.targetValue ? r2((t.achievedValue / t.targetValue) * 100) : 0;
          return { title: t.salesmanName || 'Team', subtitle: `${t.periodLabel} · ${r2(t.achievedValue).toLocaleString(currentLocale())} of ${r2(t.targetValue).toLocaleString(currentLocale())}`, value: pct, format: 'percent', progress: Math.min(100, pct), tone: pct >= 100 ? 'success' : pct >= 60 ? 'brand' : 'warning' };
        }),
        empty: 'No targets running right now',
      };
    },
  },
];

/**
 * Things that need someone today, each from the report that explains it:
 * stock running out, customers who stopped buying, cash still with salesmen,
 * orders waiting over a week, salesmen behind their target pace.
 */
const ALERTS = {
  key: 'alerts',
  title: 'Needs attention',
  type: 'list',
  icon: 'AlertTriangle',
  roles: [A, M],
  requires: ['invoices.view'],
  wide: true,
  load: async (ctx) => {
    const run = (code, params) => findReport(code).run(params, ctx);
    const top = (rows, key, n = 3) => rows.slice(0, n).map((r) => r[key]).join(', ') + (rows.length > n ? ` +${rows.length - n} more` : '');
    const w = windows(ctx.tz);
    const checks = [
      ctx.can('inventory.view') &&
        run('stock-cover', { days: 30, status: 'NEEDS' }).then(({ rows }) => {
          const out = rows.filter((r) => r.stock <= 0).length;
          return rows.length
            ? { title: `${rows.length} product${rows.length > 1 ? 's' : ''} running out`, subtitle: `${out ? `${out} already out · ` : ''}${top(rows, 'name')}`, value: rows.length, format: 'number', tone: out ? 'destructive' : 'warning', to: '/app/reports/stock-cover?status=NEEDS' }
            : null;
        }),
      ctx.can('customers.view') &&
        run('customer-rfm', { status: 'AT_RISK' }).then(({ rows }) =>
          rows.length
            ? { title: `${rows.length} big buyer${rows.length > 1 ? 's' : ''} gone quiet`, subtitle: top(rows, 'customer'), value: rows.reduce((t, r) => t + r.value, 0), format: 'money', tone: 'warning', to: '/app/reports/customer-rfm?status=AT_RISK' }
            : null
        ),
      ctx.can('payments.view') &&
        run('salesman-cash', { from: dayKey(dayjs(w.today).subtract(7, 'day').toDate(), ctx.tz), to: dayKey(dayjs(w.today).subtract(1, 'day').toDate(), ctx.tz), status: 'ATTENTION' }).then(({ rows, totals }) =>
          totals?.withSalesman > 0
            ? { title: 'Cash still with salesmen', subtitle: `Last 7 days · ${[...new Set(rows.filter((r) => r.withSalesman > 0).map((r) => r.salesman))].join(', ')}`, value: totals.withSalesman, format: 'money', tone: 'destructive', to: '/app/reports/salesman-cash?status=ATTENTION' }
            : null
        ),
      ctx.can('orders.view') &&
        Order.countDocuments({ ...base(ctx), status: { $in: ['PENDING_APPROVAL', 'CONFIRMED', 'PARTIALLY_INVOICED'] }, orderDate: { $lt: dayjs(w.today).subtract(7, 'day').toDate() }, ...scopeOf(ctx, 'salesman') }).then((n) =>
          n ? { title: `${n} order${n > 1 ? 's' : ''} waiting over 7 days`, subtitle: 'Booked but not billed in full', value: n, format: 'number', tone: 'warning', to: '/app/orders' } : null
        ),
      ctx.can('fieldforce.targets.view') &&
        Target.find({ startDate: { $lte: new Date() }, endDate: { $gte: new Date() }, salesman: { $ne: null }, targetValue: { $gt: 0 }, ...scopeOf(ctx, 'salesman') })
          .select('salesmanName startDate endDate targetValue achievedValue')
          .lean()
          .then((docs) => {
            const now = Date.now();
            const behind = docs.filter((t) => {
              const elapsed = Math.min(1, (now - new Date(t.startDate)) / Math.max(1, new Date(t.endDate) - new Date(t.startDate)));
              return elapsed >= 0.2 && t.achievedValue / t.targetValue < elapsed - 0.15;
            });
            return behind.length
              ? { title: `${behind.length} salesm${behind.length > 1 ? 'en' : 'an'} behind target pace`, subtitle: behind.slice(0, 3).map((t) => `${t.salesmanName} ${r2((t.achievedValue / t.targetValue) * 100)}%`).join(', '), value: behind.length, format: 'number', tone: 'warning', to: '/app/reports/target-achievement' }
              : null;
          }),
    ].filter(Boolean);
    const rows = (await Promise.allSettled(checks)).map((x) => (x.status === 'fulfilled' ? x.value : null)).filter(Boolean);
    return { rows, empty: 'All clear - nothing needs attention right now' };
  },
};
/**
 * The salesman's home: today's beat shop by shop (billed, visited, still to
 * go) and the cash in hand to give in.
 */
const MY_BEAT = {
  key: 'my-beat',
  title: "Today's beat",
  type: 'list',
  icon: 'MapPin',
  roles: [S],
  requires: ['fieldforce.visits.view'],
  load: async (ctx) => {
    const w = windows(ctx.tz);
    const me = oid(ctx.user.id);
    const plan = await BeatPlan.findOne({ salesman: me, day: dayKey(new Date(), ctx.tz) }).select('route').lean();
    if (!plan) return { rows: [], empty: 'No beat planned for today - ask your manager, or visit any shop from Sales.' };
    const [route, shops, visits, bills] = await Promise.all([
      Route.findById(plan.route).select('name').lean(),
      Customer.find({ route: plan.route, isActive: { $ne: false } }).select('name address.city').sort({ name: 1 }).lean(),
      Visit.find({ salesman: me, visitDay: { $gte: w.today, $lt: w.tomorrow } }).select('customerId status outcome').lean(),
      Invoice.aggregate([
        { $match: { ...base(ctx), salesman: me, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: w.today, $lt: w.tomorrow } } },
        { $group: { _id: '$customerId', v: { $sum: '$total' } } },
      ]),
    ]);
    const visitOf = new Map();
    visits.forEach((v) => {
      const k = String(v.customerId);
      // A finished visit says more than a plan or an open one.
      if (!visitOf.has(k) || v.status === 'COMPLETED' || v.status === 'IN_PROGRESS') visitOf.set(k, v);
    });
    const billed = new Map(bills.map((b) => [String(b._id), b.v]));
    const STEP = { billed: 0, open: 1, todo: 2, visited: 3 };
    const rows = shops
      .map((c) => {
        const k = String(c._id);
        const v = visitOf.get(k);
        const value = billed.get(k) || 0;
        const state = value > 0 ? 'billed' : v?.status === 'IN_PROGRESS' ? 'open' : v?.status === 'COMPLETED' ? 'visited' : 'todo';
        const subtitle = {
          billed: 'Billed today',
          open: 'Checked in now',
          visited: v?.outcome === 'ORDER_TAKEN' ? 'Order taken' : 'Visited - no bill',
          todo: c.address?.city ? `Not visited yet · ${c.address.city}` : 'Not visited yet',
        }[state];
        return { state, title: c.name, subtitle, value, format: 'money', tone: { billed: 'success', open: 'brand', visited: 'warning', todo: undefined }[state], to: '/app/sales' };
      })
      .sort((a, b) => STEP[a.state] - STEP[b.state]);
    const done = rows.filter((r) => r.state !== 'todo').length;
    return {
      headline: `${route?.name || 'Beat'} · ${done} of ${rows.length} shops visited · ${rows.filter((r) => r.state === 'billed').length} billed`,
      progress: rows.length ? Math.round((done / rows.length) * 100) : 0,
      rows: rows.slice(0, 12).map(({ state, ...r }) => r),
      empty: 'No shops on this beat yet',
    };
  },
};

const CASH_IN_HAND = {
  key: 'cash-in-hand',
  title: 'Cash in hand today',
  type: 'kpi',
  icon: 'Wallet',
  roles: [S],
  requires: ['payments.view'],
  load: async (ctx) => {
    const today = dayKey(new Date(), ctx.tz);
    const { rows } = await findReport('salesman-cash').run({ from: today, to: today, salesman: ctx.user.id }, ctx);
    const t = rows.reduce((a, r) => ({ cash: a.cash + r.cash, spent: a.spent + r.approved + r.pending, left: a.left + r.withSalesman }), { cash: 0, spent: 0, left: 0 });
    return {
      value: r2(t.left),
      format: 'money',
      hint: `Cash collected ${r2(t.cash).toLocaleString(currentLocale())} · expenses from it ${r2(t.spent).toLocaleString(currentLocale())}`,
      tone: t.left > 0 ? 'warning' : 'success',
      to: '/app/day-cashout',
    };
  },
};

/** The manager's home: each salesman's day so far. */
const TEAM_LIVE = {
  key: 'team-live',
  title: 'Team today',
  type: 'list',
  icon: 'Users',
  roles: [A, M],
  requires: ['fieldforce.attendance.view', 'invoices.view'],
  wide: true,
  load: async (ctx) => {
    const w = windows(ctx.tz);
    const scope = scopeIdsOf(ctx);
    const reps = await User.find({ role: S, isActive: true, ...(scope ? { _id: { $in: scope } } : {}) }).select('name').lean();
    const ids = reps.map((u) => u._id);
    const today = { $gte: w.today, $lt: w.tomorrow };
    const [att, visits, sales, cash] = await Promise.all([
      Attendance.find({ user: { $in: ids }, day: today }).select('user checkIn checkOut isCheckedIn').lean(),
      Visit.aggregate([
        { $match: { ...base(ctx), salesman: { $in: ids }, visitDay: today, status: { $in: ['IN_PROGRESS', 'COMPLETED'] } } },
        { $group: { _id: '$salesman', calls: { $sum: 1 }, productive: { $sum: { $cond: [{ $in: ['$outcome', ['ORDER_TAKEN', 'INVOICED']] }, 1, 0] } } } },
      ]),
      Invoice.aggregate([
        { $match: { ...base(ctx), salesman: { $in: ids }, status: { $in: LIVE_INVOICE }, invoiceDate: today } },
        { $group: { _id: '$salesman', v: { $sum: '$total' } } },
      ]),
      Payment.aggregate([
        { $match: { ...base(ctx), collectedBy: { $in: ids }, status: 'RECEIVED', paymentDate: today } },
        { $group: { _id: '$collectedBy', v: { $sum: '$amount' } } },
      ]),
    ]);
    const map = (list, key = '_id') => new Map(list.map((x) => [String(x[key]), x]));
    const [a, v, s, c] = [map(att, 'user'), map(visits), map(sales), map(cash)];
    const time = (d) => new Intl.DateTimeFormat(currentLocale(), { timeZone: ctx.tz, hour: 'numeric', minute: '2-digit' }).format(new Date(d));
    const rows = reps
      .map((u) => {
        const k = String(u._id);
        const day = a.get(k);
        const calls = v.get(k)?.calls || 0;
        const productive = v.get(k)?.productive || 0;
        const status = !day?.checkIn?.at ? 'Not marked in' : day.isCheckedIn ? `In since ${time(day.checkIn.at)}` : `Out at ${day.checkOut?.at ? time(day.checkOut.at) : '-'}`;
        const sold = r2(s.get(k)?.v);
        return {
          title: u.name,
          subtitle: `${status} · ${calls} call${calls === 1 ? '' : 's'}, ${productive} productive · collected ${r2(c.get(k)?.v).toLocaleString(currentLocale())}`,
          value: sold,
          format: 'money',
          tone: !day?.checkIn?.at ? 'destructive' : sold > 0 ? 'success' : 'warning',
          to: `/app/reports/salesman-scorecard?from=${dayKey(new Date(), ctx.tz)}&to=${dayKey(new Date(), ctx.tz)}`,
        };
      })
      .sort((x, y) => y.value - x.value);
    const inField = rows.filter((r) => !r.subtitle.startsWith('Not marked in')).length;
    return { headline: `${inField} of ${rows.length} salesmen marked in today`, rows, empty: 'No salesmen yet' };
  },
};

WIDGETS.unshift(ALERTS, TEAM_LIVE, MY_BEAT, CASH_IN_HAND);

export const DASHBOARD_WIDGETS = WIDGETS;
export const findWidget = (key) => WIDGETS.find((w) => w.key === key) || null;

/**
 * Does this role get this widget? Module on, the admin's per-widget role list
 * (or the widget's default roles) names the role, and the role can see the
 * widget's data.
 */
export const widgetOn = (widget, { can, company, settings, role }) => {
  if (widget.module && company?.featureFlags?.[widget.module] === false) return false;
  const listed = settings?.dashboardAccess?.[widget.key];
  const roles = Array.isArray(listed) ? listed : widget.roles;
  return roles.includes(role) && (widget.requires || []).every((perm) => can(perm));
};

export const widgetMissing = (widget, can) => (widget.requires || []).filter((perm) => !can(perm));

