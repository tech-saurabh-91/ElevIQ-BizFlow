import mongoose from 'mongoose';
import dayjs from 'dayjs';

import Invoice from '../models/Invoice.js';
import CreditNote from '../models/CreditNote.js';
import Payment from '../models/Payment.js';
import Order from '../models/Order.js';
import Customer from '../models/Customer.js';
import Product from '../models/Product.js';
import Supplier from '../models/Supplier.js';
import User from '../models/User.js';
import StockMovement from '../models/StockMovement.js';
import StockBalance from '../models/StockBalance.js';
import GoodsReceipt from '../models/GoodsReceipt.js';
import PurchaseBill from '../models/PurchaseBill.js';
import PurchaseReturn from '../models/PurchaseReturn.js';
import SupplierPayment from '../models/SupplierPayment.js';
import Target from '../models/Target.js';
import Expense from '../models/Expense.js';
import Visit from '../models/Visit.js';
import VanDayClose from '../models/VanDayClose.js';
import VanAssignment from '../models/VanAssignment.js';
import Warehouse from '../models/Warehouse.js';
import Attendance from '../models/Attendance.js';
import Route from '../models/Route.js';
import Scheme from '../models/Scheme.js';
import { startOfDay, dayKey, DEFAULT_TZ } from './fieldForceService.js';
import { lateMovementIds } from './yearCloseService.js';
import { CUSTOMER_LEGS, SUPPLIER_LEGS } from './ledgerService.js';
import { nonCashText, paymentModeText } from '../utils/paymentModes.js';

/**
 * Report registry: every printable report in one place.
 *
 * A report declares its group (REGISTER = document-by-document books,
 * MIS = summaries for decisions, LISTING = master lists), the permission(s)
 * it needs on top of its group's, the filters it takes and a `run` that
 * returns { columns, rows, totals, note? }. The hub, the viewer and the Excel
 * export all work from this one definition.
 *
 * Column types: text | date | money | number | percent.
 */

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const MAX_ROWS = 5000;

export const REPORT_GROUPS = {
  REGISTER: { label: 'Register Reports', permission: 'reports.register.view' },
  MIS: { label: 'MIS Reports', permission: 'reports.mis.view' },
  LISTING: { label: 'Listing Reports', permission: 'reports.listing.view' },
};

const LIVE_INVOICE = ['ISSUED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'];
const LIVE_BILL = ['POSTED', 'PARTIALLY_PAID', 'PAID'];

// ---- shared helpers ---------------------------------------------------------

const col = (key, label, type = 'text') => ({ key, label, type });
const totalsOf = (rows, columns) => {
  const out = {};
  columns.filter((c) => ['money', 'number'].includes(c.type) && !c.noTotal).forEach((c) => {
    out[c.key] = r2(rows.reduce((s, r) => s + Number(r[c.key] || 0), 0));
  });
  return out;
};
const finish = (columns, rows, extra = {}) => ({
  columns,
  rows: rows.slice(0, MAX_ROWS),
  totals: totalsOf(rows, columns),
  truncated: rows.length > MAX_ROWS,
  ...extra,
});

/** Inclusive date window from YYYY-MM-DD params in the company's timezone (default: this month). */
export const windowOf = (params, tz = DEFAULT_TZ) => {
  // "Today" is the company's today, not the server's (servers run on UTC).
  const todayKey = dayKey(new Date(), tz);
  const fromKey = params.from || `${todayKey.slice(0, 8)}01`;
  const toKey = params.to || todayKey;
  const from = startOfDay(fromKey, tz);
  const to = dayjs(startOfDay(toKey, tz)).add(1, 'day').toDate();
  return { from, to, fromKey, toKey };
};

/** The users whose documents count (the user's data scope; null = everyone). */
const scopeIdsOf = (ctx) => {
  const { role, id, teamIds = [] } = ctx.user;
  if ('scopeIds' in ctx.user) return ctx.user.scopeIds ? ctx.user.scopeIds.map(oid) : null;
  if (role === 'SALESMAN') return [oid(id)];
  if (role === 'MANAGER') return [id, ...teamIds].map(oid);
  return null;
};

/** By data scope: a salesman their own documents, a manager their team's (or as set per user). */
const ownScope = (ctx, field = 'salesman', alsoCreated = true) => {
  const ids = scopeIdsOf(ctx);
  if (!ids) return {};
  return alsoCreated ? { $and: [{ $or: [{ [field]: { $in: ids } }, { createdBy: { $in: ids } }] }] } : { [field]: { $in: ids } };
};

const by = (params, key, field = key) => (params[key] ? { [field]: oid(params[key]) } : {});
const names = async (Model, ids, field = 'name') => {
  const list = await Model.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }).select(field).lean();
  return new Map(list.map((d) => [String(d._id), d[field]]));
};
const ageBucket = (dueDate, today) => {
  if (!dueDate) return 'notDue';
  const days = Math.floor((today - new Date(dueDate)) / 86400000);
  if (days <= 0) return 'notDue';
  if (days <= 30) return 'd30';
  if (days <= 60) return 'd60';
  if (days <= 90) return 'd90';
  return 'd90plus';
};
const AGEING_COLUMNS = (who) => [
  col('name', who),
  col('docs', 'Open docs', 'number'),
  col('notDue', 'Not due', 'money'),
  col('d30', '1-30 days', 'money'),
  col('d60', '31-60 days', 'money'),
  col('d90', '61-90 days', 'money'),
  col('d90plus', '90+ days', 'money'),
  col('total', 'Total due', 'money'),
];

// ---- filter vocabulary (the client renders these) -------------------------
// dateRange | customer | supplier | product | salesman | warehouse | status | groupBy | days | includeZero

// ===========================================================================
// Registers
// ===========================================================================

const salesRegister = {
  code: 'sales-register',
  group: 'REGISTER',
  title: 'Sales Register',
  description: 'Every invoice with taxable value, GST split, paid and balance.',
  icon: 'FileText',
  requires: ['invoices.view'],
  filters: ['dateRange', 'customer', 'salesman', 'status'],
  statuses: [['', 'All live'], ['CANCELLED', 'Cancelled']],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await Invoice.find({
      invoiceDate: { $gte: from, $lt: to },
      status: p.status === 'CANCELLED' ? 'CANCELLED' : { $in: LIVE_INVOICE },
      ...by(p, 'customer', 'customerId'),
      ...by(p, 'salesman'),
      ...ownScope(ctx),
    })
      .sort({ invoiceDate: 1, invoiceNo: 1 })
      .lean();
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'Invoice'),
      col('party', 'Customer'),
      col('gstin', 'GSTIN'),
      col('taxable', 'Taxable', 'money'),
      col('cgst', 'CGST', 'money'),
      col('sgst', 'SGST', 'money'),
      col('igst', 'IGST', 'money'),
      col('total', 'Total', 'money'),
      col('returns', 'Returns', 'money'),
      col('paid', 'Received', 'money'),
      col('balance', 'Balance', 'money'),
      col('status', 'Status'),
    ];
    const rows = docs.map((d) => ({
      date: d.invoiceDate,
      docNo: d.invoiceNo,
      party: d.customerName,
      gstin: d.customerGstin || '',
      taxable: d.taxableTotal,
      cgst: d.taxBreakup?.cgst,
      sgst: d.taxBreakup?.sgst,
      igst: d.taxBreakup?.igst,
      total: d.total,
      returns: d.creditNoteTotal,
      paid: d.amountPaid,
      balance: d.balanceDue,
      status: d.status,
    }));
    return finish(columns, rows);
  },
};

const salesReturnRegister = {
  code: 'sales-return-register',
  group: 'REGISTER',
  title: 'Sales Return Register',
  description: 'Credit notes raised against invoices, with tax.',
  icon: 'Undo2',
  requires: ['creditnotes.view'],
  filters: ['dateRange', 'customer'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await CreditNote.find({
      creditNoteDate: { $gte: from, $lt: to },
      status: 'ISSUED',
      ...by(p, 'customer', 'customerId'),
      ...ownScope(ctx),
    })
      .sort({ creditNoteDate: 1 })
      .lean();
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'Credit note'),
      col('invoiceNo', 'Invoice'),
      col('party', 'Customer'),
      col('reason', 'Reason'),
      col('taxable', 'Taxable', 'money'),
      col('tax', 'Tax', 'money'),
      col('total', 'Total', 'money'),
    ];
    const rows = docs.map((d) => ({
      date: d.creditNoteDate,
      docNo: d.creditNoteNo,
      invoiceNo: d.invoiceNo,
      party: d.customerName,
      reason: String(d.reason || '').replace(/_/g, ' ').toLowerCase(),
      taxable: d.taxableTotal,
      tax: d.taxTotal,
      total: d.total,
    }));
    return finish(columns, rows);
  },
};

const receiptRegister = {
  code: 'receipt-register',
  group: 'REGISTER',
  title: 'Receipt Register',
  description: 'Money collected from customers, by mode and reference.',
  icon: 'Wallet',
  requires: ['payments.view'],
  filters: ['dateRange', 'customer', 'salesman', 'status'],
  statuses: [['', 'Received'], ['BOUNCED', 'Bounced'], ['CANCELLED', 'Cancelled']],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await Payment.find({
      paymentDate: { $gte: from, $lt: to },
      status: p.status || 'RECEIVED',
      ...by(p, 'customer', 'customerId'),
      ...by(p, 'salesman', 'collectedBy'),
      ...ownScope(ctx, 'collectedBy'),
    })
      .sort({ paymentDate: 1 })
      .lean();
    const collectors = await names(User, docs.map((d) => d.collectedBy));
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'Receipt'),
      col('party', 'Customer'),
      col('mode', 'Mode'),
      col('reference', 'Reference'),
      col('collector', 'Collected by'),
      col('amount', 'Amount', 'money'),
      col('applied', 'Set off', 'money'),
      col('unapplied', 'On account', 'money'),
    ];
    const rows = docs.map((d) => ({
      date: d.paymentDate,
      docNo: d.paymentNo,
      party: d.customerName,
      mode: paymentModeText(d.mode),
      reference: d.reference || '',
      collector: collectors.get(String(d.collectedBy)) || '',
      amount: d.amount,
      applied: d.amountApplied,
      unapplied: d.unappliedAmount,
    }));
    return finish(columns, rows);
  },
};

const orderRegister = {
  code: 'order-register',
  group: 'REGISTER',
  title: 'Order Register',
  description: 'Sales orders booked, by customer and salesman, with status.',
  icon: 'ShoppingCart',
  requires: ['orders.view'],
  filters: ['dateRange', 'customer', 'salesman', 'status'],
  statuses: [['', 'All booked'], ['PENDING_APPROVAL', 'Pending approval'], ['CONFIRMED', 'Confirmed'], ['DELIVERED', 'Delivered'], ['CANCELLED', 'Cancelled'], ['REJECTED', 'Rejected']],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await Order.find({
      orderDate: { $gte: from, $lt: to },
      status: p.status || { $ne: 'DRAFT' },
      ...by(p, 'customer', 'customerId'),
      ...by(p, 'salesman'),
      ...ownScope(ctx),
    })
      .sort({ orderDate: 1 })
      .lean();
    const reps = await names(User, docs.map((d) => d.salesman));
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'Order'),
      col('party', 'Customer'),
      col('salesman', 'Salesman'),
      col('items', 'Lines', 'number'),
      col('taxable', 'Taxable', 'money'),
      col('total', 'Total', 'money'),
      col('invoiced', 'Invoiced', 'money'),
      col('status', 'Status'),
    ];
    const rows = docs.map((d) => ({
      date: d.orderDate,
      docNo: d.orderNo,
      party: d.customerName,
      salesman: reps.get(String(d.salesman)) || '',
      items: d.itemCount,
      taxable: d.taxableTotal,
      total: d.total,
      invoiced: d.invoicedAmount,
      status: d.status,
    }));
    return finish(columns, rows);
  },
};

const NO_ORDER_LABELS = {
  STOCK_AVAILABLE: 'Has enough stock',
  SHOP_CLOSED: 'Shop closed',
  OWNER_ABSENT: 'Owner / buyer not available',
  NO_PAYMENT: 'Payment issue / pending dues',
  PRICE_ISSUE: 'Price or margin issue',
  WAITING_FOR_SCHEME: 'Waiting for a scheme',
  COMPETITOR: 'Buying from a competitor',
  OTHER: 'Other',
};
const PRODUCTIVE = ['ORDER_TAKEN', 'INVOICED'];
const titleOf = (v) => String(v || '').toLowerCase().replace(/_/g, ' ').replace(/^\w/, (ch) => ch.toUpperCase());
/** "14:05" in the company's timezone. */
const clockIn = (at, tz) =>
  at ? new Intl.DateTimeFormat('en-GB', { timeZone: tz || DEFAULT_TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at)) : '';
const pointOf = (p) => (p?.lat != null && p?.lng != null ? `${p.lat},${p.lng}` : '');

/** What the "Show" filter of the visit register means. */
const VISIT_SHOW = {
  PRODUCTIVE: { status: 'COMPLETED', outcome: { $in: PRODUCTIVE } },
  NO_ORDER: { status: 'COMPLETED', outcome: { $nin: PRODUCTIVE } },
  OPEN: { status: 'IN_PROGRESS' },
  AWAY: { outsideGeofence: true },
  MISSED: { status: 'PLANNED' },
  SKIPPED: { status: { $in: ['SKIPPED', 'CANCELLED'] } },
};

const visitRegister = {
  code: 'visit-register',
  group: 'REGISTER',
  title: 'Visit Register',
  description: 'Every shop visit: check-in and check-out time, time at the shop, where the rep checked in, outcome, no-order reason and what was booked.',
  icon: 'MapPin',
  requires: ['fieldforce.visits.view'],
  filters: ['dateRange', 'customer', 'salesman', 'status'],
  statuses: [
    ['', 'All visits'],
    ['PRODUCTIVE', 'Productive (order / invoice)'],
    ['NO_ORDER', 'Visited, no order'],
    ['OPEN', 'Not checked out'],
    ['AWAY', 'Checked in away from the shop'],
    ['MISSED', 'Planned, not visited'],
    ['SKIPPED', 'Skipped / cancelled'],
  ],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const show = VISIT_SHOW[p.status] || { status: { $ne: 'PLANNED' } };
    const docs = await Visit.find({
      visitDay: { $gte: from, $lt: to },
      ...show,
      ...by(p, 'customer', 'customerId'),
      ...by(p, 'salesman'),
      ...ownScope(ctx, 'salesman', false),
    })
      .sort({ visitDay: 1, 'checkIn.at': 1 })
      .lean();
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'Visit'),
      col('party', 'Customer'),
      col('salesman', 'Salesman'),
      col('route', 'Route'),
      col('checkIn', 'In'),
      col('checkOut', 'Out'),
      { ...col('stay', 'Minutes at shop', 'number'), noTotal: true },
      { ...col('away', 'Metres from shop', 'number'), noTotal: true },
      col('location', 'Check-in location', 'location'),
      col('outcome', 'Outcome'),
      col('reason', 'Reason / notes'),
      col('orderValue', 'Order', 'money'),
      col('invoiceValue', 'Invoice', 'money'),
      col('collected', 'Collected', 'money'),
    ];
    const rows = docs.map((d) => ({
      date: d.visitDay,
      docNo: d.visitNo,
      party: d.customerName,
      salesman: d.salesmanName,
      route: d.routeName,
      checkIn: clockIn(d.checkIn?.at, ctx.tz),
      checkOut: clockIn(d.checkOut?.at, ctx.tz),
      stay: d.checkOut?.at ? d.durationMinutes : null,
      away: d.checkInDistanceM ?? null,
      location: pointOf(d.checkIn?.location),
      outcome:
        d.status === 'COMPLETED'
          ? titleOf(d.outcome) + (d.outsideGeofence ? ' (away)' : '')
          : d.status === 'IN_PROGRESS'
            ? 'Not checked out'
            : d.status === 'PLANNED'
              ? 'Not visited'
              : titleOf(d.status),
      reason: [NO_ORDER_LABELS[d.noOrderReason] || '', d.skipReason, d.notes].filter(Boolean).join(' · '),
      orderValue: d.orderValue,
      invoiceValue: d.invoiceValue,
      collected: d.collectionAmount,
    }));
    const visited = docs.filter((d) => d.checkIn?.at);
    const productive = visited.filter((d) => PRODUCTIVE.includes(d.outcome)).length;
    const stays = visited.filter((d) => d.checkOut?.at);
    const avgStay = stays.length ? Math.round(stays.reduce((s, d) => s + (d.durationMinutes || 0), 0) / stays.length) : 0;
    const summary = [
      { label: 'Shops visited', qty: visited.length, strong: true },
      { label: `Productive (${visited.length ? Math.round((productive / visited.length) * 100) : 0}%)`, qty: productive, tone: 'in' },
      { label: 'Avg. minutes at shop', qty: avgStay },
      { label: 'Away from shop', qty: visited.filter((d) => d.outsideGeofence).length, tone: 'out' },
    ];
    return finish(columns, rows, { summary });
  },
};

const purchaseRegister = {
  code: 'purchase-register',
  group: 'REGISTER',
  title: 'Purchase Register',
  description: 'Supplier bills with input GST split, paid and balance.',
  icon: 'ReceiptText',
  requires: ['bills.view'],
  module: 'purchase',
  filters: ['dateRange', 'supplier', 'status'],
  statuses: [['', 'All live'], ['CANCELLED', 'Cancelled']],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await PurchaseBill.find({
      supplierInvoiceDate: { $gte: from, $lt: to },
      status: p.status === 'CANCELLED' ? 'CANCELLED' : { $in: LIVE_BILL },
      ...by(p, 'supplier', 'supplierId'),
    })
      .sort({ supplierInvoiceDate: 1 })
      .lean();
    const columns = [
      col('date', 'Invoice date', 'date'),
      col('docNo', 'Bill'),
      col('supplierInvoiceNo', 'Supplier invoice'),
      col('party', 'Supplier'),
      col('gstin', 'GSTIN'),
      col('taxable', 'Taxable', 'money'),
      col('cgst', 'CGST', 'money'),
      col('sgst', 'SGST', 'money'),
      col('igst', 'IGST', 'money'),
      col('other', 'Other charges', 'money'),
      col('total', 'Total', 'money'),
      col('returns', 'Returns', 'money'),
      col('paid', 'Paid', 'money'),
      col('balance', 'Balance', 'money'),
    ];
    const rows = docs.map((d) => ({
      date: d.supplierInvoiceDate,
      docNo: d.billNo,
      supplierInvoiceNo: d.supplierInvoiceNo,
      party: d.supplierName,
      gstin: d.supplierGstin || '',
      taxable: d.taxableTotal,
      cgst: d.taxBreakup?.cgst,
      sgst: d.taxBreakup?.sgst,
      igst: d.taxBreakup?.igst,
      other: d.otherCharges,
      total: d.total,
      returns: d.returnTotal,
      paid: d.amountPaid,
      balance: d.balanceDue,
    }));
    return finish(columns, rows);
  },
};

const purchaseReturnRegister = {
  code: 'purchase-return-register',
  group: 'REGISTER',
  title: 'Purchase Return Register',
  description: 'Goods sent back to suppliers (debit notes).',
  icon: 'PackageMinus',
  requires: ['purchasereturns.view'],
  module: 'purchase',
  filters: ['dateRange', 'supplier'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await PurchaseReturn.find({ returnDate: { $gte: from, $lt: to }, status: 'POSTED', ...by(p, 'supplier', 'supplierId') })
      .sort({ returnDate: 1 })
      .lean();
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'Debit note'),
      col('grnNo', 'GRN'),
      col('party', 'Supplier'),
      col('reason', 'Reason'),
      col('taxable', 'Taxable', 'money'),
      col('tax', 'Tax', 'money'),
      col('total', 'Total', 'money'),
      col('billed', 'Off bills', 'money'),
    ];
    const rows = docs.map((d) => ({
      date: d.returnDate,
      docNo: d.returnNo,
      grnNo: d.grnNo,
      party: d.supplierName,
      reason: d.reason,
      taxable: d.taxableTotal,
      tax: d.taxTotal,
      total: d.total,
      billed: d.billedTotal,
    }));
    return finish(columns, rows);
  },
};

const supplierPaymentRegister = {
  code: 'supplier-payment-register',
  group: 'REGISTER',
  title: 'Supplier Payment Register',
  description: 'Payments made to suppliers and the bills they settled.',
  icon: 'HandCoins',
  requires: ['supplierpayments.view'],
  module: 'purchase',
  filters: ['dateRange', 'supplier'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await SupplierPayment.find({ paymentDate: { $gte: from, $lt: to }, status: 'POSTED', ...by(p, 'supplier', 'supplierId') })
      .sort({ paymentDate: 1 })
      .lean();
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'Payment'),
      col('party', 'Supplier'),
      col('mode', 'Mode'),
      col('reference', 'Reference'),
      col('bills', 'Against'),
      col('amount', 'Amount', 'money'),
      col('advance', 'Advance', 'money'),
    ];
    const rows = docs.map((d) => ({
      date: d.paymentDate,
      docNo: d.paymentNo,
      party: d.supplierName,
      mode: paymentModeText(d.mode),
      reference: d.reference,
      bills: (d.allocations || []).map((a) => a.billNo).join(', '),
      amount: d.amount,
      advance: d.advanceAmount,
    }));
    return finish(columns, rows);
  },
};

const grnRegister = {
  code: 'grn-register',
  group: 'REGISTER',
  title: 'Goods Receipt Register',
  description: 'Goods received into warehouses, with value.',
  icon: 'PackagePlus',
  requires: ['grn.view'],
  module: 'purchase',
  filters: ['dateRange', 'supplier', 'warehouse'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await GoodsReceipt.find({
      grnDate: { $gte: from, $lt: to },
      status: 'POSTED',
      ...by(p, 'supplier', 'supplierId'),
      ...by(p, 'warehouse'),
    })
      .sort({ grnDate: 1 })
      .lean();
    const columns = [
      col('date', 'Date', 'date'),
      col('docNo', 'GRN'),
      col('poNo', 'PO'),
      col('party', 'Supplier'),
      col('warehouse', 'Warehouse'),
      col('challan', 'Challan / bill'),
      col('qty', 'Qty accepted', 'number'),
      col('value', 'Value', 'money'),
    ];
    const rows = docs.map((d) => ({
      date: d.grnDate,
      docNo: d.grnNo,
      poNo: d.poNo,
      party: d.supplierName,
      warehouse: d.warehouseName,
      challan: d.invoiceNo,
      qty: d.totalAcceptedQty,
      value: d.totalValue,
    }));
    return finish(columns, rows);
  },
};

const TYPE_LABEL = {
  OPENING: 'Opening',
  PURCHASE_RECEIPT: 'Purchase',
  SALES_OUT: 'Sale',
  SALES_RETURN: 'Sales return',
  PURCHASE_RETURN: 'Purchase return',
  ADJUSTMENT: 'Adjustment',
  TRANSFER_IN: 'Transfer in',
  TRANSFER_OUT: 'Transfer out',
  DAMAGE: 'Damage',
  COUNT: 'Stock count',
};

/**
 * Stock ledger, item by item: an opening line per product, then every
 * movement with its running quantity, running value and the weighted average
 * cost after it (running value / running quantity) - the way ERP stock
 * ledgers show it. Costs follow the moving average the stock is valued at.
 */
const stockRegister = {
  code: 'stock-register',
  group: 'REGISTER',
  title: 'Stock Movement Register',
  description: 'Stock ledger item by item: opening, every receipt and issue, running balance, running value and weighted average cost.',
  icon: 'ArrowLeftRight',
  requires: ['inventory.view'],
  filters: ['dateRange', 'product', 'warehouse'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const scope = { ...by(p, 'product'), ...by(p, 'warehouse') };
    const match = { companyId: oid(ctx.companyId), isDeleted: { $ne: true }, ...scope };
    if (match.product) match.product = oid(match.product);
    if (match.warehouse) match.warehouse = oid(match.warehouse);
    const [docs, before] = await Promise.all([
      StockMovement.find({ movedAt: { $gte: from, $lt: to }, ...scope })
        .sort({ movedAt: 1, _id: 1 })
        .limit(MAX_ROWS + 1)
        .lean(),
      // What each product had in hand before the period (same filters).
      StockMovement.aggregate([
        { $match: { ...match, movedAt: { $lt: from } } },
        { $group: { _id: '$product', qty: { $sum: '$qty' }, value: { $sum: '$value' }, name: { $last: '$productName' }, sku: { $last: '$productSku' } } },
      ]),
    ]);

    const columns = [
      col('code', 'Item code'),
      col('product', 'Item name'),
      col('docNo', 'Document no'),
      col('date', 'Date', 'date'),
      col('type', 'Doc type'),
      col('warehouse', 'Warehouse'),
      { ...col('qtyIn', 'Receipt', 'number'), tone: 'in' },
      { ...col('qtyOut', 'Issue', 'number'), tone: 'out' },
      { ...col('runningQty', 'Running bal', 'number'), noTotal: true },
      { ...col('rate', 'Rate', 'money'), noTotal: true },
      col('lineValue', 'Line value', 'money'),
      { ...col('runningValue', 'Running value', 'money'), noTotal: true },
      { ...col('wtAvgCost', 'Wt. avg cost', 'money'), noTotal: true },
      col('note', 'Note'),
    ];

    // Running figures per product, starting from its opening.
    const run = new Map();
    const openingRows = [];
    before
      .filter((b) => Math.abs(b.qty) > 1e-9 || Math.abs(b.value) > 0.004 || docs.some((d) => String(d.product) === String(b._id)))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .forEach((b) => {
        const qty = r2(b.qty);
        const value = r2(b.value);
        run.set(String(b._id), { qty, value });
        openingRows.push({
          code: b.sku || '',
          product: b.name,
          docNo: 'Opening',
          date: from,
          type: 'Opening balance',
          warehouse: p.warehouse ? '' : 'All',
          qtyIn: 0,
          qtyOut: 0,
          runningQty: qty,
          rate: null,
          lineValue: 0,
          runningValue: value,
          wtAvgCost: qty > 0 ? r2(value / qty) : 0,
          note: 'Brought forward',
          _style: 'opening',
        });
      });

    const rows = docs.map((d) => {
      const key = String(d.product);
      const cur = run.get(key) || { qty: 0, value: 0 };
      cur.qty = r2(cur.qty + Number(d.qty || 0));
      cur.value = r2(cur.value + Number(d.value || 0));
      run.set(key, cur);
      return {
        code: d.productSku || '',
        product: d.productName,
        docNo: d.refNo || '',
        date: d.movedAt,
        type: TYPE_LABEL[d.type] || String(d.type || '').replace(/_/g, ' ').toLowerCase(),
        warehouse: d.warehouseName || 'Company',
        qtyIn: d.qty > 0 ? d.qty : 0,
        qtyOut: d.qty < 0 ? -d.qty : 0,
        runningQty: cur.qty,
        rate: r2(d.unitCost),
        lineValue: r2(d.value),
        runningValue: cur.value,
        wtAvgCost: cur.qty > 0 ? r2(cur.value / cur.qty) : 0,
        note: [d.reason, d.note].filter(Boolean).join(' - '),
        _tone: d.qty > 0 ? 'in' : d.qty < 0 ? 'out' : '',
      };
    });

    const openQty = r2(before.reduce((t, b) => t + b.qty, 0));
    const openValue = r2(before.reduce((t, b) => t + b.value, 0));
    const inQty = rows.reduce((t, x) => t + x.qtyIn, 0);
    const outQty = rows.reduce((t, x) => t + x.qtyOut, 0);
    const inValue = rows.reduce((t, x) => t + (x.lineValue > 0 ? x.lineValue : 0), 0);
    const outValue = rows.reduce((t, x) => t + (x.lineValue < 0 ? -x.lineValue : 0), 0);
    const qtyNote = p.product ? '' : ' Quantities of different products are added together in the tiles.';
    return finish(columns, [...openingRows, ...rows], {
      summary: [
        { label: 'Opening stock', qty: openQty, value: openValue },
        { label: 'Total in', qty: r2(inQty), value: r2(inValue), tone: 'in' },
        { label: 'Total out', qty: r2(outQty), value: r2(outValue), tone: 'out' },
        { label: 'Net in hand', qty: r2(openQty + inQty - outQty), value: r2(openValue + inValue - outValue), strong: true },
      ],
      note:
        'Running balance, running value and weighted average cost are per item. Wt. avg cost = running value / running quantity (moving average). ' +
        'Green = stock came in, red = stock went out.' +
        qtyNote,
    });
  },
};

// ===========================================================================
// MIS
// ===========================================================================

const GP_GROUPS = [['product', 'Product'], ['customer', 'Customer'], ['salesman', 'Salesman'], ['category', 'Category'], ['month', 'Month']];

const grossProfit = {
  code: 'gross-profit',
  group: 'MIS',
  title: 'Gross Profit',
  description: 'Sales, cost of goods and margin by product, customer, salesman, category or month - net of returns.',
  icon: 'TrendingUp',
  requires: ['invoices.view', 'products.cost.view'],
  filters: ['dateRange', 'groupBy', 'customer', 'salesman'],
  groupBy: GP_GROUPS,
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const groupBy = GP_GROUPS.some(([g]) => g === p.groupBy) ? p.groupBy : 'product';
    const scope = { ...by(p, 'customer', 'customerId'), ...by(p, 'salesman'), ...ownScope(ctx) };
    const [invoices, notes] = await Promise.all([
      Invoice.find({ invoiceDate: { $gte: from, $lt: to }, status: { $in: LIVE_INVOICE }, ...scope })
        .select('invoiceDate customerId customerName salesman items.product items.name items.qty items.taxableAmount items.costPrice items._id')
        .lean(),
      CreditNote.find({ creditNoteDate: { $gte: from, $lt: to }, status: 'ISSUED', ...scope })
        .select('creditNoteDate invoice customerId customerName salesman items.product items.name items.qty items.taxableAmount items.invoiceItemId')
        .lean(),
    ]);
    // Cost of returned goods = what that invoice line cost.
    const lineCost = new Map();
    const noteInvoiceIds = notes.map((n) => n.invoice).filter(Boolean);
    const extraInvoices = noteInvoiceIds.length
      ? await Invoice.find({ _id: { $in: noteInvoiceIds } }).select('items._id items.costPrice').lean()
      : [];
    [...invoices, ...extraInvoices].forEach((inv) => inv.items.forEach((l) => lineCost.set(String(l._id), Number(l.costPrice || 0))));

    const productIds = [...invoices, ...notes].flatMap((d) => d.items.map((l) => l.product));
    const [products, reps] = await Promise.all([
      Product.find({ _id: { $in: productIds } }).select('category').lean(),
      names(User, [...invoices, ...notes].map((d) => d.salesman)),
    ]);
    const categoryOf = new Map(products.map((x) => [String(x._id), x.category || 'Uncategorised']));

    const keyOf = (doc, line, date) => {
      switch (groupBy) {
        case 'customer':
          return [String(doc.customerId), doc.customerName];
        case 'salesman':
          return [String(doc.salesman || ''), reps.get(String(doc.salesman)) || 'No salesman'];
        case 'category': {
          const c = categoryOf.get(String(line.product)) || 'Uncategorised';
          return [c, c];
        }
        case 'month': {
          const m = dayjs(date).format('YYYY-MM');
          return [m, dayjs(date).format('MMM YYYY')];
        }
        default:
          return [String(line.product), line.name];
      }
    };
    const acc = new Map();
    const add = (doc, line, date, sign, cost) => {
      const [k, label] = keyOf(doc, line, date);
      const row = acc.get(k) || { key: k, name: label, qty: 0, sales: 0, cost: 0 };
      row.qty += sign * Number(line.qty || 0);
      row.sales += sign * Number(line.taxableAmount || 0);
      row.cost += sign * cost;
      acc.set(k, row);
    };
    invoices.forEach((inv) => inv.items.forEach((l) => add(inv, l, inv.invoiceDate, 1, Number(l.costPrice || 0) * Number(l.qty || 0))));
    notes.forEach((n) => n.items.forEach((l) => add(n, l, n.creditNoteDate, -1, (lineCost.get(String(l.invoiceItemId)) || 0) * Number(l.qty || 0))));

    const rows = [...acc.values()]
      .map((r) => {
        const gp = r2(r.sales - r.cost);
        return { key: r.key, name: r.name, qty: r2(r.qty), sales: r2(r.sales), cost: r2(r.cost), grossProfit: gp, marginPercent: r.sales ? r2((gp / r.sales) * 100) : 0 };
      })
      .sort((a, b) => (groupBy === 'month' ? a.key.localeCompare(b.key) : b.sales - a.sales))
      .map(({ key, ...row }) => row);
    const label = GP_GROUPS.find(([g]) => g === groupBy)[1];
    const columns = [
      col('name', label),
      col('qty', 'Qty', 'number'),
      col('sales', 'Net sales (taxable)', 'money'),
      col('cost', 'Cost of goods', 'money'),
      col('grossProfit', 'Gross profit', 'money'),
      col('marginPercent', 'Margin %', 'percent'),
    ];
    const out = finish(columns, rows);
    out.totals.marginPercent = out.totals.sales ? r2((out.totals.grossProfit / out.totals.sales) * 100) : 0;
    out.note = 'Cost is the moving average cost when each invoice was issued. Returns (credit notes) are taken off at the cost they were sold at.';
    return out;
  },
};

/**
 * Trading and Profit & Loss account for a period, built from the documents:
 *   Trading  Dr: opening stock, purchases (net of returns), stock gained on counts
 *            Cr: sales (net of returns, before tax), closing stock, stock written off
 *   P&L      Dr: stock written off, expenses      Cr: gross profit, stock gained
 * Stock is valued at the moving average cost, so opening + purchases - closing
 * - write-offs + gains is exactly the cost of the goods sold.
 */
const plFigures = async (ctx, from, to) => {
  const company = oid(ctx.companyId);
  const live = { companyId: company, isDeleted: { $ne: true } };
  const sum = async (Model, match, field) => {
    const [r] = await Model.aggregate([{ $match: { ...live, ...match } }, { $group: { _id: null, v: { $sum: field } } }]);
    return r2(r?.v);
  };
  const stockAt = (date) => sum(StockMovement, { movedAt: { $lt: date } }, '$value');
  const [openingBefore, openingAdded, closing, purchases, purchaseReturns, adjustments, sales, salesReturns, expenses] = await Promise.all([
    stockAt(from),
    // Stock brought in as opening stock during the period counts as opening.
    sum(StockMovement, { movedAt: { $gte: from, $lt: to }, type: 'OPENING' }, '$value'),
    stockAt(to),
    sum(StockMovement, { movedAt: { $gte: from, $lt: to }, type: 'PURCHASE_RECEIPT' }, '$value'),
    sum(StockMovement, { movedAt: { $gte: from, $lt: to }, type: 'PURCHASE_RETURN' }, '$value'),
    StockMovement.aggregate([
      { $match: { ...live, movedAt: { $gte: from, $lt: to }, type: { $in: ['ADJUSTMENT', 'DAMAGE', 'COUNT'] } } },
      { $group: { _id: { $cond: [{ $gt: ['$value', 0] }, 'gain', 'loss'] }, v: { $sum: '$value' } } },
    ]),
    sum(Invoice, { invoiceDate: { $gte: from, $lt: to }, status: { $in: LIVE_INVOICE } }, '$taxableTotal'),
    sum(CreditNote, { creditNoteDate: { $gte: from, $lt: to }, status: 'ISSUED' }, '$taxableTotal'),
    Expense.aggregate([
      { $match: { ...live, expenseDate: { $gte: from, $lt: to }, status: { $in: ['APPROVED', 'PAID'] } } },
      { $group: { _id: '$category', v: { $sum: { $ifNull: ['$approvedAmount', '$amount'] } } } },
      { $sort: { _id: 1 } },
    ]),
  ]);
  const gain = r2(adjustments.find((a) => a._id === 'gain')?.v);
  const loss = r2(-(adjustments.find((a) => a._id === 'loss')?.v || 0));
  const opening = r2(openingBefore + openingAdded);
  const netPurchases = r2(purchases + purchaseReturns); // returns are negative values
  const netSales = r2(sales - salesReturns);
  const cogs = r2(opening + netPurchases + gain - loss - closing);
  const grossProfit = r2(netSales - cogs);
  const expenseRows = expenses.map((e) => ({ name: String(e._id || 'Other').replace(/_/g, ' ').toLowerCase(), v: r2(e.v) }));
  const expenseTotal = r2(expenseRows.reduce((t, e) => t + e.v, 0));
  const netProfit = r2(grossProfit - loss + gain - expenseTotal);
  return {
    opening, purchases: r2(purchases), purchaseReturns: r2(-purchaseReturns), netPurchases,
    sales, salesReturns, netSales, closing, gain, loss, cogs, grossProfit, expenseRows, expenseTotal, netProfit,
  };
};

const profitLoss = {
  code: 'profit-loss',
  group: 'MIS',
  title: 'Profit & Loss',
  description: 'Trading and profit & loss account: sales, cost of goods sold from stock at weighted average cost, gross profit, expenses and net profit, against last year.',
  icon: 'Scale',
  requires: ['invoices.view', 'products.cost.view'],
  filters: ['dateRange'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const prevFrom = dayjs(from).subtract(1, 'year').toDate();
    const prevTo = dayjs(to).subtract(1, 'year').toDate();
    const [cur, prev] = await Promise.all([plFigures(ctx, from, to), plFigures(ctx, prevFrom, prevTo)]);

    const rows = [];
    const head = (name) => rows.push({ section: name, particulars: '', current: null, previous: null, _style: 'head' });
    const line = (section, particulars, key, opts = {}) =>
      rows.push({
        section,
        particulars,
        current: typeof key === 'function' ? key(cur) : cur[key],
        previous: typeof key === 'function' ? key(prev) : prev[key],
        ...(opts.strong ? { _style: 'total' } : {}),
      });

    head('Trading account');
    line('Income', 'Sales (before tax)', 'sales');
    line('Income', 'Less: sales returns', (f) => -f.salesReturns);
    line('Income', 'Net sales', 'netSales', { strong: true });
    line('Cost of goods sold', 'Opening stock', 'opening');
    line('Cost of goods sold', 'Purchases (before tax)', 'purchases');
    line('Cost of goods sold', 'Less: purchase returns', (f) => -f.purchaseReturns);
    line('Cost of goods sold', 'Add: stock gained on counts', 'gain');
    line('Cost of goods sold', 'Less: stock written off', (f) => -f.loss);
    line('Cost of goods sold', 'Less: closing stock', (f) => -f.closing);
    line('Cost of goods sold', 'Cost of goods sold', 'cogs', { strong: true });
    line('Gross profit', 'Gross profit (net sales - cost of goods sold)', 'grossProfit', { strong: true });

    head('Profit & loss account');
    line('Expenses', 'Stock written off (damage, theft, expiry, shortage)', 'loss');
    const names = [...new Set([...cur.expenseRows, ...prev.expenseRows].map((e) => e.name))].sort();
    names.forEach((n) => line('Expenses', `Expense: ${n}`, (f) => f.expenseRows.find((e) => e.name === n)?.v || 0));
    line('Expenses', 'Total expenses', (f) => r2(f.loss + f.expenseTotal), { strong: true });
    line('Other income', 'Stock gained on counts', 'gain');
    line('Net result', 'Net profit (negative = net loss)', 'netProfit', { strong: true });

    const columns = [
      col('section', 'Group'),
      col('particulars', 'Particulars'),
      col('current', 'This period', 'money'),
      col('previous', 'Same period last year', 'money'),
    ];
    return {
      columns,
      rows,
      totals: {},
      summary: [
        { label: 'Net sales', qty: null, value: cur.netSales },
        { label: 'Cost of goods sold', qty: null, value: cur.cogs, tone: 'out' },
        { label: 'Gross profit', qty: null, value: cur.grossProfit, tone: cur.grossProfit >= 0 ? 'in' : 'out' },
        { label: cur.netProfit >= 0 ? 'Net profit' : 'Net loss', qty: null, value: cur.netProfit, tone: cur.netProfit >= 0 ? 'in' : 'out', strong: true },
      ],
      note:
        'Amounts are before tax. Stock is valued at the moving weighted average cost, so cost of goods sold = opening + purchases + gains - write-offs - closing. ' +
        'Expenses are approved or paid expense claims. Payments to suppliers and from customers are not income or expense: they settle bills and invoices already counted.',
    };
  },
};

const receivableAgeing = {
  code: 'receivable-ageing',
  group: 'MIS',
  title: 'Receivable Ageing',
  description: 'What customers owe, split by how long it is overdue.',
  icon: 'Hourglass',
  requires: ['invoices.view'],
  filters: ['customer', 'salesman'],
  run: async (p, ctx) => {
    const today = startOfDay(new Date(), ctx.tz);
    const docs = await Invoice.find({
      status: { $in: LIVE_INVOICE },
      balanceDue: { $gt: 0 },
      ...by(p, 'customer', 'customerId'),
      ...by(p, 'salesman'),
      ...ownScope(ctx),
    })
      .select('customerId customerName dueDate balanceDue')
      .lean();
    const acc = new Map();
    docs.forEach((d) => {
      const k = String(d.customerId);
      const row = acc.get(k) || { name: d.customerName, docs: 0, notDue: 0, d30: 0, d60: 0, d90: 0, d90plus: 0, total: 0 };
      row[ageBucket(d.dueDate, today)] += Number(d.balanceDue);
      row.total += Number(d.balanceDue);
      row.docs += 1;
      acc.set(k, row);
    });
    const rows = [...acc.values()].map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? r2(v) : v]))).sort((a, b) => b.total - a.total);
    return finish(AGEING_COLUMNS('Customer'), rows, { note: 'Days are counted from each invoice’s due date.' });
  },
};

const payableAgeing = {
  code: 'payable-ageing',
  group: 'MIS',
  title: 'Payable Ageing',
  description: 'What you owe suppliers, split by how long it is overdue.',
  icon: 'Timer',
  requires: ['bills.view'],
  module: 'purchase',
  filters: ['supplier'],
  run: async (p, ctx) => {
    const today = startOfDay(new Date(), ctx.tz);
    const docs = await PurchaseBill.find({ status: { $in: ['POSTED', 'PARTIALLY_PAID'] }, balanceDue: { $gt: 0 }, ...by(p, 'supplier', 'supplierId') })
      .select('supplierId supplierName dueDate balanceDue')
      .lean();
    const acc = new Map();
    docs.forEach((d) => {
      const k = String(d.supplierId);
      const row = acc.get(k) || { name: d.supplierName, docs: 0, notDue: 0, d30: 0, d60: 0, d90: 0, d90plus: 0, total: 0 };
      row[ageBucket(d.dueDate, today)] += Number(d.balanceDue);
      row.total += Number(d.balanceDue);
      row.docs += 1;
      acc.set(k, row);
    });
    const rows = [...acc.values()].map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? r2(v) : v]))).sort((a, b) => b.total - a.total);
    return finish(AGEING_COLUMNS('Supplier'), rows, { note: 'Days are counted from each bill’s due date.' });
  },
};

const stockValuation = {
  code: 'stock-valuation',
  group: 'MIS',
  title: 'Stock Valuation',
  description: 'Stock on hand at moving average cost, by product (or in one warehouse).',
  icon: 'Boxes',
  requires: ['inventory.view', 'products.cost.view'],
  filters: ['warehouse', 'includeZero'],
  run: async (p, ctx) => {
    let qtyOf = null;
    if (p.warehouse) {
      const balances = await StockBalance.find({ warehouse: oid(p.warehouse) }).select('product qty').lean();
      qtyOf = new Map(balances.map((b) => [String(b.product), Number(b.qty || 0)]));
    }
    const products = await Product.find({ isActive: { $ne: false } }).select('sku name category unit stock avgCost purchasePrice').sort({ name: 1 }).lean();
    const rows = products
      .map((x) => {
        const qty = qtyOf ? qtyOf.get(String(x._id)) || 0 : Number(x.stock || 0);
        const cost = Number(x.avgCost || 0) || Number(x.purchasePrice || 0);
        return { sku: x.sku, name: x.name, category: x.category || '', unit: x.unit, qty: r2(qty), avgCost: r2(cost), value: r2(qty * cost) };
      })
      .filter((r) => p.includeZero === 'true' || Math.abs(r.qty) > 0.0001);
    const columns = [col('sku', 'Code'), col('name', 'Product'), col('category', 'Category'), col('unit', 'Unit'), col('qty', 'On hand', 'number'), col('avgCost', 'Avg cost', 'money'), col('value', 'Value', 'money')];
    columns.find((c) => c.key === 'avgCost').noTotal = true;
    return finish(columns, rows, { note: 'Valued at each product’s moving average cost (all warehouses share one average).' });
  },
};

// ---- balance summaries: opening + movement in the period = closing ----------
// Same arithmetic as the year-end closing figures, so a closed year's closing
// balance is exactly the next year's opening balance.

/** Per-party sums of `value` for documents dated before `before` (or within [from, to)). */
const partySums = async (Model, match, dateField, party, value, { before, from, to }) => {
  const when = before ? { $lt: before } : { $gte: from, $lt: to };
  const rows = await Model.aggregate([
    { $match: { ...match, [dateField]: when } },
    { $group: { _id: `$${party}`, v: { $sum: value } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.v]));
};

const balanceSummary = async ({ p, ctx, Party, partyFilter, legs }) => {
  const { from, to } = windowOf(p, ctx.tz);
  const base = { companyId: oid(ctx.companyId), isDeleted: { $ne: true } };
  const parties = await Party.find(partyFilter).select('name code openingBalance createdAt').sort({ name: 1 }).lean();
  const before = {};
  const during = {};
  for (const leg of legs) {
    const match = { ...base, ...leg.match };
    before[leg.key] = await partySums(leg.Model, match, leg.date, leg.party, leg.value, { before: from });
    during[leg.key] = await partySums(leg.Model, match, leg.date, leg.party, leg.value, { from, to });
  }
  return parties
    .map((x) => {
      const id = String(x._id);
      const createdAt = new Date(x.createdAt);
      // A master's own opening balance counts from the day it was created.
      const masterBefore = createdAt < from ? Number(x.openingBalance || 0) : 0;
      const masterDuring = createdAt >= from && createdAt < to ? Number(x.openingBalance || 0) : 0;
      const opening = masterBefore + legs.reduce((sum, l) => sum + l.sign * (before[l.key].get(id) || 0), 0);
      const row = { name: x.name, code: x.code || '', opening: r2(opening) };
      let closing = opening + masterDuring;
      legs.forEach((l) => {
        row[l.key] = r2(during[l.key].get(id) || 0);
        closing += l.sign * row[l.key];
      });
      if (masterDuring) row[legs[0].key] = r2(row[legs[0].key] + masterDuring);
      row.closing = r2(closing);
      return row;
    })
    .filter((r) => p.includeZero === 'true' || [r.opening, r.closing, ...legs.map((l) => r[l.key])].some((v) => Math.abs(v) >= 0.01));
};

const customerBalances = {
  code: 'customer-balances',
  group: 'MIS',
  title: 'Customer Balance Summary',
  description: 'Opening balance, sales, receipts, credit notes and closing balance of every customer for a period.',
  icon: 'Scale',
  requires: ['invoices.view', 'payments.view'],
  filters: ['dateRange', 'customer', 'includeZero'],
  run: async (p, ctx) => {
    const rows = await balanceSummary({
      p,
      ctx,
      Party: Customer,
      partyFilter: p.customer ? { _id: oid(p.customer) } : {},
      legs: CUSTOMER_LEGS,
    });
    const columns = [col('name', 'Customer'), col('code', 'Code'), col('opening', 'Opening', 'money'), col('sales', 'Sales', 'money'), col('receipts', 'Receipts', 'money'), col('credits', 'Credit notes', 'money'), col('closing', 'Closing', 'money')];
    return finish(columns, rows, {
      note: 'Opening = balance at the start of the period. Receipts are what was set against invoices (advances not included). A new customer’s own opening balance shows under Sales.',
    });
  },
};

const supplierBalances = {
  code: 'supplier-balances',
  group: 'MIS',
  title: 'Supplier Balance Summary',
  description: 'Opening balance, bills, payments, returns and closing balance of every supplier for a period.',
  icon: 'Scale',
  requires: ['bills.view', 'supplierpayments.view'],
  module: 'purchase',
  filters: ['dateRange', 'supplier', 'includeZero'],
  run: async (p, ctx) => {
    const rows = await balanceSummary({
      p,
      ctx,
      Party: Supplier,
      partyFilter: p.supplier ? { _id: oid(p.supplier) } : {},
      legs: SUPPLIER_LEGS,
    });
    const columns = [col('name', 'Supplier'), col('code', 'Code'), col('opening', 'Opening', 'money'), col('bills', 'Bills', 'money'), col('payments', 'Payments', 'money'), col('returns', 'Returns', 'money'), col('closing', 'Closing', 'money')];
    return finish(columns, rows, { note: 'Opening = what you owed at the start of the period. A new supplier’s own opening balance shows under Bills.' });
  },
};

const stockSummary = {
  code: 'stock-summary',
  group: 'MIS',
  title: 'Stock Summary',
  description: 'Opening stock, inward, outward and closing stock with value for a period, by product.',
  icon: 'PackageSearch',
  requires: ['inventory.view', 'products.cost.view'],
  filters: ['dateRange', 'warehouse', 'product', 'includeZero'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const companyId = oid(ctx.companyId);
    const base = { companyId, isDeleted: { $ne: true }, ...by(p, 'warehouse'), ...by(p, 'product') };
    // A movement belongs to its document's date (late entries count in their own period).
    const upTo = async (end) => {
      const late = await lateMovementIds(companyId, end);
      const rows = await StockMovement.aggregate([
        { $match: { ...base, $or: [{ movedAt: { $lt: end } }, { _id: { $in: late } }] } },
        {
          $group: {
            _id: '$product',
            name: { $last: '$productName' },
            sku: { $last: '$productSku' },
            unit: { $last: '$unit' },
            qty: { $sum: '$qty' },
            value: { $sum: '$value' },
            inQty: { $sum: { $cond: [{ $gt: ['$qty', 0] }, '$qty', 0] } },
            inValue: { $sum: { $cond: [{ $gt: ['$qty', 0] }, '$value', 0] } },
            outQty: { $sum: { $cond: [{ $lt: ['$qty', 0] }, '$qty', 0] } },
            outValue: { $sum: { $cond: [{ $lt: ['$qty', 0] }, '$value', 0] } },
          },
        },
      ]);
      return new Map(rows.map((r) => [String(r._id), r]));
    };
    const [open, close] = await Promise.all([upTo(from), upTo(to)]);
    const zero = { qty: 0, value: 0, inQty: 0, inValue: 0, outQty: 0, outValue: 0 };
    const rows = [...close.entries()]
      .map(([id, c]) => {
        const o = open.get(id) || zero;
        return {
          sku: c.sku,
          name: c.name,
          unit: c.unit,
          openingQty: r2(o.qty),
          openingValue: r2(o.value),
          inQty: r2(c.inQty - o.inQty),
          inValue: r2(c.inValue - o.inValue),
          outQty: r2(-(c.outQty - o.outQty)),
          outValue: r2(-(c.outValue - o.outValue)),
          closingQty: r2(c.qty),
          closingValue: r2(c.value),
        };
      })
      .filter((r) => p.includeZero === 'true' || [r.openingQty, r.inQty, r.outQty, r.closingQty].some((v) => Math.abs(v) > 0.0001))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const columns = [
      col('sku', 'Code'),
      col('name', 'Product'),
      col('unit', 'Unit'),
      col('openingQty', 'Opening qty', 'number'),
      col('openingValue', 'Opening value', 'money'),
      col('inQty', 'In qty', 'number'),
      col('inValue', 'In value', 'money'),
      col('outQty', 'Out qty', 'number'),
      col('outValue', 'Out value', 'money'),
      col('closingQty', 'Closing qty', 'number'),
      col('closingValue', 'Closing value', 'money'),
    ];
    return finish(columns, rows, {
      note: 'Values at moving average cost from the stock ledger. Transfers count out of one warehouse and into another (they cancel out across all warehouses).',
    });
  },
};

const slowMoving = {
  code: 'slow-moving',
  group: 'MIS',
  title: 'Slow-moving Stock',
  description: 'Products in stock that have not sold for a while - money stuck on the shelf.',
  icon: 'Snail',
  requires: ['inventory.view'],
  filters: ['days'],
  run: async (p, ctx) => {
    const days = Math.max(1, Number(p.days || 60));
    const since = dayjs().subtract(days, 'day').toDate();
    const products = await Product.find({ isActive: { $ne: false }, stock: { $gt: 0 } }).select('sku name category unit stock avgCost purchasePrice').lean();
    const last = await StockMovement.aggregate([
      { $match: { companyId: oid(ctx.companyId), type: 'SALES_OUT', product: { $in: products.map((x) => x._id) } } },
      { $group: { _id: '$product', at: { $max: '$movedAt' } } },
    ]);
    const lastSold = new Map(last.map((x) => [String(x._id), x.at]));
    const rows = products
      .map((x) => {
        const at = lastSold.get(String(x._id)) || null;
        const cost = Number(x.avgCost || 0) || Number(x.purchasePrice || 0);
        return {
          sku: x.sku,
          name: x.name,
          category: x.category || '',
          qty: r2(x.stock),
          lastSold: at,
          idleDays: at ? Math.floor((Date.now() - new Date(at)) / 86400000) : null,
          value: r2(Number(x.stock) * cost),
        };
      })
      .filter((r) => !r.lastSold || new Date(r.lastSold) < since)
      .sort((a, b) => (b.idleDays ?? 99999) - (a.idleDays ?? 99999));
    const columns = [col('sku', 'Code'), col('name', 'Product'), col('category', 'Category'), col('qty', 'On hand', 'number'), col('lastSold', 'Last sold', 'date'), col('idleDays', 'Days idle', 'number'), col('value', 'Stock value', 'money')];
    columns.find((c) => c.key === 'idleDays').noTotal = true;
    return finish(columns, rows, { note: `In stock and not sold in the last ${days} days (or never).` });
  },
};

const gstSummary = {
  code: 'gst-summary',
  group: 'MIS',
  title: 'GST Summary',
  description: 'Output tax on sales against input tax on purchases, month by month.',
  icon: 'Landmark',
  requires: ['invoices.view'],
  filters: ['dateRange'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const companyId = oid(ctx.companyId);
    const month = (field) => ({ $dateToString: { format: '%Y-%m', date: `$${field}`, timezone: ctx.tz } });
    const sumTax = (dateField) => [
      { $group: { _id: month(dateField), taxable: { $sum: '$taxableTotal' }, cgst: { $sum: '$taxBreakup.cgst' }, sgst: { $sum: '$taxBreakup.sgst' }, igst: { $sum: '$taxBreakup.igst' } } },
    ];
    const base = { companyId, isDeleted: { $ne: true } };
    const [sales, salesRet, purch, purchRet] = await Promise.all([
      Invoice.aggregate([{ $match: { ...base, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: from, $lt: to } } }, ...sumTax('invoiceDate')]),
      CreditNote.aggregate([{ $match: { ...base, status: 'ISSUED', creditNoteDate: { $gte: from, $lt: to } } }, ...sumTax('creditNoteDate')]),
      PurchaseBill.aggregate([{ $match: { ...base, status: { $in: LIVE_BILL }, supplierInvoiceDate: { $gte: from, $lt: to } } }, ...sumTax('supplierInvoiceDate')]),
      PurchaseReturn.aggregate([{ $match: { ...base, status: 'POSTED', returnDate: { $gte: from, $lt: to } } }, ...sumTax('returnDate')]),
    ]);
    const months = new Map();
    const put = (list, sign, side) =>
      list.forEach((m) => {
        const row = months.get(m._id) || { key: m._id, outTaxable: 0, outTax: 0, inTaxable: 0, inTax: 0 };
        const tax = Number(m.cgst || 0) + Number(m.sgst || 0) + Number(m.igst || 0);
        row[`${side}Taxable`] += sign * Number(m.taxable || 0);
        row[`${side}Tax`] += sign * tax;
        months.set(m._id, row);
      });
    put(sales, 1, 'out');
    put(salesRet, -1, 'out');
    put(purch, 1, 'in');
    put(purchRet, -1, 'in');
    const rows = [...months.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((r) => ({
        month: dayjs(`${r.key}-01`).format('MMM YYYY'),
        outTaxable: r2(r.outTaxable),
        outTax: r2(r.outTax),
        inTaxable: r2(r.inTaxable),
        inTax: r2(r.inTax),
        net: r2(r.outTax - r.inTax),
      }));
    const columns = [
      col('month', 'Month'),
      col('outTaxable', 'Sales taxable', 'money'),
      col('outTax', 'Output tax', 'money'),
      col('inTaxable', 'Purchase taxable', 'money'),
      col('inTax', 'Input tax', 'money'),
      col('net', 'Net tax payable', 'money'),
    ];
    return finish(columns, rows, {
      // The GST portal and its GSTR forms exist only in India.
      note: `Net of sales returns and purchase returns. A guide for filing - reconcile with your ${ctx.word?.('GSTIN') === 'GSTIN' ? 'GST portal (GSTR-1 / 2B / 3B)' : 'tax return'} before paying.`,
    });
  },
};

const salesmanPerformance = {
  code: 'salesman-performance',
  group: 'MIS',
  title: 'Salesman Performance',
  description: 'Orders, billing and collections per salesman for the period.',
  icon: 'Award',
  requires: ['orders.view'],
  filters: ['dateRange', 'salesman'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const companyId = oid(ctx.companyId);
    const base = { companyId, isDeleted: { $ne: true } };
    const scopeIds = scopeIdsOf(ctx);
    const repMatch = (field) => (p.salesman ? { [field]: oid(p.salesman) } : scopeIds ? { [field]: { $in: scopeIds } } : {});
    const [orders, invoices, payments] = await Promise.all([
      Order.aggregate([
        { $match: { ...base, ...repMatch('salesman'), orderDate: { $gte: from, $lt: to }, status: { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] } } },
        { $group: { _id: '$salesman', orders: { $sum: 1 }, orderValue: { $sum: '$total' }, customers: { $addToSet: '$customerId' } } },
      ]),
      Invoice.aggregate([
        { $match: { ...base, ...repMatch('salesman'), invoiceDate: { $gte: from, $lt: to }, status: { $in: LIVE_INVOICE } } },
        { $group: { _id: '$salesman', invoiced: { $sum: '$total' } } },
      ]),
      Payment.aggregate([
        { $match: { ...base, ...repMatch('collectedBy'), paymentDate: { $gte: from, $lt: to }, status: 'RECEIVED' } },
        { $group: { _id: '$collectedBy', collected: { $sum: '$amount' } } },
      ]),
    ]);
    const acc = new Map();
    const row = (id) => {
      const k = String(id || '');
      if (!acc.has(k)) acc.set(k, { id: k, orders: 0, orderValue: 0, customers: 0, invoiced: 0, collected: 0 });
      return acc.get(k);
    };
    orders.forEach((o) => Object.assign(row(o._id), { orders: o.orders, orderValue: o.orderValue, customers: o.customers.length }));
    invoices.forEach((i) => (row(i._id).invoiced = i.invoiced));
    payments.forEach((x) => (row(x._id).collected = x.collected));
    const reps = await names(User, [...acc.keys()]);
    const rows = [...acc.values()]
      .map((r) => ({
        name: reps.get(r.id) || 'Not assigned',
        orders: r.orders,
        customers: r.customers,
        orderValue: r2(r.orderValue),
        avgOrder: r.orders ? r2(r.orderValue / r.orders) : 0,
        invoiced: r2(r.invoiced),
        collected: r2(r.collected),
      }))
      .sort((a, b) => b.orderValue - a.orderValue);
    const columns = [
      col('name', 'Salesman'),
      col('orders', 'Orders', 'number'),
      col('customers', 'Shops ordered', 'number'),
      col('orderValue', 'Order value', 'money'),
      col('avgOrder', 'Avg order', 'money'),
      col('invoiced', 'Invoiced', 'money'),
      col('collected', 'Collected', 'money'),
    ];
    columns.find((c) => c.key === 'avgOrder').noTotal = true;
    return finish(columns, rows);
  },
};

const targetAchievement = {
  code: 'target-achievement',
  group: 'MIS',
  title: 'Target vs Achievement',
  description: 'Each salesman’s targets for periods in the range and how far they got.',
  icon: 'Target',
  requires: ['fieldforce.targets.view'],
  filters: ['dateRange', 'salesman'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const docs = await Target.find({
      startDate: { $lt: to },
      endDate: { $gte: from },
      ...by(p, 'salesman'),
      ...ownScope(ctx, 'salesman', false),
    })
      .sort({ startDate: 1, salesmanName: 1 })
      .lean();
    const rows = docs.map((t) => ({
      name: t.salesmanName || t.name,
      period: t.periodLabel || t.periodKey,
      target: r2(t.targetValue),
      achieved: r2(t.achievedValue),
      percent: t.targetValue ? r2((t.achievedValue / t.targetValue) * 100) : 0,
      orders: t.achievedOrders,
      targetOrders: t.targetOrders,
      visits: t.achievedVisits,
    }));
    const columns = [
      col('name', 'Salesman'),
      col('period', 'Period'),
      col('target', 'Target', 'money'),
      col('achieved', 'Achieved', 'money'),
      col('percent', 'Achieved %', 'percent'),
      col('orders', 'Orders', 'number'),
      col('targetOrders', 'Order target', 'number'),
      col('visits', 'Visits', 'number'),
    ];
    const out = finish(columns, rows);
    out.totals.percent = out.totals.target ? r2((out.totals.achieved / out.totals.target) * 100) : 0;
    return out;
  },
};

// ===========================================================================
// Listings
// ===========================================================================

const customerList = {
  code: 'customer-list',
  group: 'LISTING',
  title: 'Customer List',
  description: 'All customers with contact, GSTIN, route, salesman, credit and outstanding.',
  icon: 'Users',
  requires: ['customers.view'],
  filters: ['salesman'],
  run: async (p, ctx) => {
    const docs = await Customer.find({ ...by(p, 'salesman', 'assignedTo'), ...ownScope(ctx, 'assignedTo', false) })
      .select('code name type phone email gstin address assignedTo route creditLimit creditDays outstanding isActive')
      .populate('route', 'name')
      .sort({ name: 1 })
      .lean();
    const reps = await names(User, docs.map((d) => d.assignedTo));
    const rows = docs.map((d) => ({
      code: d.code,
      name: d.name,
      type: d.type,
      phone: d.phone,
      gstin: d.gstin,
      city: d.address?.city || '',
      route: d.route?.name || '',
      salesman: reps.get(String(d.assignedTo)) || '',
      creditLimit: d.creditLimit,
      creditDays: d.creditDays,
      outstanding: d.outstanding,
      status: d.isActive === false ? 'Inactive' : 'Active',
    }));
    const columns = [
      col('code', 'Code'),
      col('name', 'Customer'),
      col('type', 'Type'),
      col('phone', 'Phone'),
      col('gstin', 'GSTIN'),
      col('city', 'City'),
      col('route', 'Route'),
      col('salesman', 'Salesman'),
      col('creditLimit', 'Credit limit', 'money'),
      col('creditDays', 'Credit days', 'number'),
      col('outstanding', 'Outstanding', 'money'),
      col('status', 'Status'),
    ];
    columns.find((c) => c.key === 'creditDays').noTotal = true;
    return finish(columns, rows);
  },
};

const productList = {
  code: 'product-list',
  group: 'LISTING',
  title: 'Product & Price List',
  description: 'Products with HSN, GST, MRP, selling and dealer price and stock.',
  icon: 'Package',
  requires: ['products.view'],
  filters: ['includeZero'],
  run: async (p, ctx) => {
    const docs = await Product.find({ ...(p.includeZero === 'true' ? {} : { isActive: { $ne: false } }) })
      .select('sku name category brand unit hsnCode gstRate mrp sellingPrice dealerPrice purchasePrice stock isActive')
      .sort({ name: 1 })
      .lean();
    const rows = docs.map((d) => ({
      sku: d.sku,
      name: d.name,
      category: d.category,
      brand: d.brand,
      unit: d.unit,
      hsn: d.hsnCode,
      gst: d.gstRate,
      mrp: d.mrp,
      sellingPrice: d.sellingPrice,
      dealerPrice: d.dealerPrice,
      purchasePrice: d.purchasePrice,
      stock: d.stock,
    }));
    const columns = [
      col('sku', 'Code'),
      col('name', 'Product'),
      col('category', 'Category'),
      col('brand', 'Brand'),
      col('unit', 'Unit'),
      col('hsn', 'HSN'),
      col('gst', 'GST %', 'percent'),
      col('mrp', 'MRP', 'money'),
      col('sellingPrice', 'Selling', 'money'),
      col('dealerPrice', 'Dealer', 'money'),
      ...(ctx.can('products.cost.view') ? [col('purchasePrice', 'Last purchase', 'money')] : []),
      col('stock', 'Stock', 'number'),
    ].map((c) => (['mrp', 'sellingPrice', 'dealerPrice', 'purchasePrice', 'gst'].includes(c.key) ? { ...c, noTotal: true } : c));
    return finish(columns, rows, { totals: {} });
  },
};

const supplierList = {
  code: 'supplier-list',
  group: 'LISTING',
  title: 'Supplier List',
  description: 'Suppliers with contact, GSTIN, credit days and what you owe them.',
  icon: 'Truck',
  requires: ['products.view'],
  filters: [],
  run: async () => {
    const docs = await Supplier.find({}).select('code name contactPerson phone email gstin address creditDays outstanding isActive').sort({ name: 1 }).lean();
    const rows = docs.map((d) => ({
      code: d.code,
      name: d.name,
      contact: d.contactPerson,
      phone: d.phone,
      gstin: d.gstin,
      city: d.address?.city || '',
      state: d.address?.state || '',
      creditDays: d.creditDays,
      outstanding: d.outstanding,
      status: d.isActive === false ? 'Inactive' : 'Active',
    }));
    const columns = [
      col('code', 'Code'),
      col('name', 'Supplier'),
      col('contact', 'Contact'),
      col('phone', 'Phone'),
      col('gstin', 'GSTIN'),
      col('city', 'City'),
      col('state', 'State'),
      col('creditDays', 'Credit days', 'number'),
      col('outstanding', 'We owe', 'money'),
      col('status', 'Status'),
    ];
    columns.find((c) => c.key === 'creditDays').noTotal = true;
    return finish(columns, rows);
  },
};

const lowStockList = {
  code: 'low-stock-list',
  group: 'LISTING',
  title: 'Low Stock List',
  description: 'Products at or below their reorder level - what to buy next.',
  icon: 'AlertTriangle',
  requires: ['inventory.view'],
  filters: [],
  run: async () => {
    const docs = await Product.find({ isActive: { $ne: false }, $expr: { $lte: ['$stock', '$lowStockLevel'] } })
      .select('sku name category unit stock lowStockLevel')
      .sort({ stock: 1 })
      .lean();
    const rows = docs.map((d) => ({
      sku: d.sku,
      name: d.name,
      category: d.category,
      unit: d.unit,
      stock: d.stock,
      reorderAt: d.lowStockLevel,
      shortBy: r2(Math.max(0, Number(d.lowStockLevel || 0) - Number(d.stock || 0))),
    }));
    const columns = [col('sku', 'Code'), col('name', 'Product'), col('category', 'Category'), col('unit', 'Unit'), col('stock', 'On hand', 'number'), col('reorderAt', 'Reorder level', 'number'), col('shortBy', 'Short by', 'number')];
    return finish(columns, rows);
  },
};

// ===========================================================================
// Analysis: salesman scorecard, customer health, ABC, stock cover
// ===========================================================================

const pct = (a, b) => (b ? r2((a / b) * 100) : 0);
const noTotal = (c) => ({ ...c, noTotal: true });
const LIVE_ORDER = { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] };

/**
 * The field-sales KPIs FMCG teams run on, per salesman: days in the field,
 * planned and actual calls (shop visits), productive calls and strike rate,
 * outlets billed, new outlets, bills, lines per bill, drop size (average
 * bill), what was booked, invoiced and collected.
 * A bill is an order, or an invoice made without an order (van sale) - an
 * invoice raised from an order is not counted again.
 */
const salesmanScorecard = {
  code: 'salesman-scorecard',
  group: 'MIS',
  title: 'Salesman Scorecard',
  description:
    'Field sales KPIs per salesman: days in the field, calls, productive calls and strike rate, beat coverage, outlets billed, new outlets, lines per bill, average bill, sales and collections.',
  icon: 'Award',
  requires: ['orders.view'],
  filters: ['dateRange', 'salesman'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const companyId = oid(ctx.companyId);
    const live = { companyId, isDeleted: { $ne: true } };
    const scopeIds = scopeIdsOf(ctx);
    const rep = (field) => (p.salesman ? { [field]: oid(p.salesman) } : scopeIds ? { [field]: { $in: scopeIds } } : {});
    const billAgg = (Model, dateField, match) =>
      Model.aggregate([
        { $match: { ...live, ...rep('salesman'), [dateField]: { $gte: from, $lt: to }, ...match } },
        { $group: { _id: '$salesman', bills: { $sum: 1 }, value: { $sum: '$total' }, lines: { $sum: { $size: { $ifNull: ['$items', []] } } }, outlets: { $addToSet: '$customerId' } } },
      ]);
    const [reps, attendance, visits, orders, vanBills, invoiced, collected, newOutlets] = await Promise.all([
      User.find({ role: 'SALESMAN', ...(p.salesman ? { _id: oid(p.salesman) } : scopeIds ? { _id: { $in: scopeIds } } : {}) }).select('name isActive').lean(),
      Attendance.aggregate([
        { $match: { ...live, ...rep('user'), day: { $gte: from, $lt: to }, isCheckedIn: true } },
        { $group: { _id: '$user', days: { $sum: 1 } } },
      ]),
      Visit.aggregate([
        { $match: { ...live, ...rep('salesman'), visitDay: { $gte: from, $lt: to } } },
        {
          $group: {
            _id: '$salesman',
            planned: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$plannedAt', null] }, null] }, 1, 0] } },
            missed: { $sum: { $cond: [{ $eq: ['$status', 'PLANNED'] }, 1, 0] } },
            calls: { $sum: { $cond: [{ $in: ['$status', ['IN_PROGRESS', 'COMPLETED']] }, 1, 0] } },
            productive: { $sum: { $cond: [{ $in: ['$outcome', PRODUCTIVE] }, 1, 0] } },
            minutes: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, '$durationMinutes', 0] } },
            done: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } },
          },
        },
      ]),
      billAgg(Order, 'orderDate', { status: LIVE_ORDER }),
      // Invoices made without an order: the van sale is the bill itself.
      billAgg(Invoice, 'invoiceDate', { status: { $in: LIVE_INVOICE }, order: null, 'orders.0': { $exists: false } }),
      Invoice.aggregate([
        { $match: { ...live, ...rep('salesman'), invoiceDate: { $gte: from, $lt: to }, status: { $in: LIVE_INVOICE } } },
        { $group: { _id: '$salesman', value: { $sum: '$total' } } },
      ]),
      Payment.aggregate([
        { $match: { ...live, ...rep('collectedBy'), paymentDate: { $gte: from, $lt: to }, status: 'RECEIVED' } },
        { $group: { _id: '$collectedBy', value: { $sum: '$amount' } } },
      ]),
      Customer.aggregate([
        { $match: { ...live, ...rep('createdBy'), createdAt: { $gte: from, $lt: to } } },
        { $group: { _id: '$createdBy', n: { $sum: 1 } } },
      ]),
    ]);

    const by = (list) => new Map(list.map((x) => [String(x._id), x]));
    const [att, vis, ord, van, inv, col_, fresh] = [attendance, visits, orders, vanBills, invoiced, collected, newOutlets].map(by);
    // Salesmen only: office staff who bill or collect are not scored here.
    const ids = reps.map((u) => String(u._id));
    const repNames = new Map(reps.map((u) => [String(u._id), u.name]));

    const raw = ids.map((id) => {
      const v = vis.get(id) || {};
      const o = ord.get(id) || {};
      const b = van.get(id) || {};
      const bills = (o.bills || 0) + (b.bills || 0);
      const booked = Number(o.value || 0) + Number(b.value || 0);
      const lines = (o.lines || 0) + (b.lines || 0);
      const outlets = new Set([...(o.outlets || []), ...(b.outlets || [])].map(String)).size;
      return {
        name: repNames.get(id),
        days: att.get(id)?.days || 0,
        planned: v.planned || 0,
        missed: v.missed || 0,
        calls: v.calls || 0,
        productive: v.productive || 0,
        outlets,
        newOutlets: fresh.get(id)?.n || 0,
        bills,
        lines,
        booked: r2(booked),
        invoiced: r2(inv.get(id)?.value),
        collected: r2(col_.get(id)?.value),
        minutes: v.minutes || 0,
        done: v.done || 0,
      };
    });
    const shape = (r) => ({
      name: r.name,
      days: r.days,
      planned: r.planned,
      calls: r.calls,
      productive: r.productive,
      strikeRate: pct(r.productive, r.calls),
      coverage: r.planned ? pct(r.planned - r.missed, r.planned) : null,
      callsPerDay: r.days ? r2(r.calls / r.days) : 0,
      outlets: r.outlets,
      newOutlets: r.newOutlets,
      bills: r.bills,
      linesPerBill: r.bills ? r2(r.lines / r.bills) : 0,
      avgBill: r.bills ? r2(r.booked / r.bills) : 0,
      booked: r.booked,
      invoiced: r.invoiced,
      collected: r.collected,
      minutesPerCall: r.done ? Math.round(r.minutes / r.done) : 0,
    });
    const rows = raw
      .filter((r) => r.days || r.calls || r.bills || r.invoiced || r.collected || r.newOutlets)
      .map(shape)
      .sort((a, b) => b.booked - a.booked || b.calls - a.calls);

    const columns = [
      col('name', 'Salesman'),
      col('days', 'Days in field', 'number'),
      col('planned', 'Planned calls', 'number'),
      col('calls', 'Calls made', 'number'),
      col('productive', 'Productive calls', 'number'),
      noTotal(col('strikeRate', 'Strike rate', 'percent')),
      noTotal(col('coverage', 'Beat coverage', 'percent')),
      noTotal(col('callsPerDay', 'Calls / day', 'number')),
      col('outlets', 'Outlets billed', 'number'),
      col('newOutlets', 'New outlets', 'number'),
      col('bills', 'Bills', 'number'),
      noTotal(col('linesPerBill', 'Lines / bill', 'number')),
      noTotal(col('avgBill', 'Avg bill value', 'money')),
      col('booked', 'Booked value', 'money'),
      col('invoiced', 'Invoiced', 'money'),
      col('collected', 'Collected', 'money'),
      noTotal(col('minutesPerCall', 'Minutes / call', 'number')),
    ];
    const out = finish(columns, rows);
    // The team's own rates, not a sum of rates.
    const all = raw.reduce(
      (t, r) => ({ calls: t.calls + r.calls, productive: t.productive + r.productive, planned: t.planned + r.planned, missed: t.missed + r.missed, bills: t.bills + r.bills, lines: t.lines + r.lines, booked: t.booked + r.booked, days: t.days + r.days }),
      { calls: 0, productive: 0, planned: 0, missed: 0, bills: 0, lines: 0, booked: 0, days: 0 }
    );
    Object.assign(out.totals, {
      strikeRate: pct(all.productive, all.calls),
      coverage: all.planned ? pct(all.planned - all.missed, all.planned) : null,
      callsPerDay: all.days ? r2(all.calls / all.days) : 0,
      linesPerBill: all.bills ? r2(all.lines / all.bills) : 0,
      avgBill: all.bills ? r2(all.booked / all.bills) : 0,
    });
    out.summary = [
      { label: 'Calls made', qty: all.calls, strong: true },
      { label: `Strike rate % (${all.productive} productive)`, qty: pct(all.productive, all.calls), tone: 'in' },
      { label: 'Average bill value', value: out.totals.avgBill, cost: false },
      { label: 'Lines per bill', qty: out.totals.linesPerBill },
    ];
    out.note =
      'A call is a shop check-in; productive = an order or invoice was booked in it. Strike rate = productive ÷ calls. Beat coverage = planned shops visited ÷ planned. A bill is an order, or an invoice made without an order (van sale). Average bill = booked value ÷ bills.';
    return out;
  },
};

const HEALTH = {
  NEW: { label: 'New', rank: 4 },
  ACTIVE: { label: 'Active', rank: 5 },
  AT_RISK: { label: 'At risk', rank: 2 },
  DORMANT: { label: 'Dormant', rank: 1 },
  LOST: { label: 'Lost', rank: 3 },
  NEVER: { label: 'Never bought', rank: 6 },
};

/**
 * Every customer's buying health: when they first and last bought, how many
 * days ago, the last 90 days against the 90 before, and what they owe.
 *   New (first bill in the last 30 days) · Active (bought in 30 days) ·
 *   At risk (31-60 days) · Dormant (61-90) · Lost (over 90) · Never bought.
 */
const customerHealth = {
  code: 'customer-health',
  group: 'MIS',
  title: 'Customer Health',
  description: 'New, active, at-risk, dormant and lost customers: last purchase, days since, last 90 days against the 90 before, and what they owe - the list to win shops back.',
  icon: 'Users',
  requires: ['invoices.view', 'customers.view'],
  filters: ['salesman', 'status'],
  statuses: [
    ['', 'All customers'],
    ['NEEDS', 'Needs attention (at risk, dormant, lost)'],
    ...Object.entries(HEALTH).map(([k, v]) => [k, v.label]),
  ],
  run: async (p, ctx) => {
    const companyId = oid(ctx.companyId);
    const live = { companyId, isDeleted: { $ne: true } };
    const scopeIds = scopeIdsOf(ctx);
    const owner = p.salesman ? { assignedTo: oid(p.salesman) } : scopeIds ? { assignedTo: { $in: scopeIds } } : {};
    const now = new Date();
    const day = (n) => dayjs(now).subtract(n, 'day').toDate();
    const [customers, sales] = await Promise.all([
      Customer.find({ ...owner, isActive: { $ne: false } }).select('name code assignedTo route address.city phone').lean(),
      Invoice.aggregate([
        { $match: { ...live, status: { $in: LIVE_INVOICE } } },
        {
          $group: {
            _id: '$customerId',
            first: { $min: '$invoiceDate' },
            last: { $max: '$invoiceDate' },
            last90: { $sum: { $cond: [{ $gte: ['$invoiceDate', day(90)] }, '$total', 0] } },
            prev90: { $sum: { $cond: [{ $and: [{ $gte: ['$invoiceDate', day(180)] }, { $lt: ['$invoiceDate', day(90)] }] }, '$total', 0] } },
            bills90: { $sum: { $cond: [{ $gte: ['$invoiceDate', day(90)] }, 1, 0] } },
            due: { $sum: '$balanceDue' },
          },
        },
      ]),
    ]);
    const byCustomer = new Map(sales.map((s) => [String(s._id), s]));
    const [people, routes] = await Promise.all([names(User, customers.map((c) => c.assignedTo)), names(Route, customers.map((c) => c.route))]);
    const statusOf = (s) => {
      if (!s) return 'NEVER';
      const since = Math.floor((now - new Date(s.last)) / 86400000);
      if (new Date(s.first) >= day(30)) return 'NEW';
      if (since <= 30) return 'ACTIVE';
      if (since <= 60) return 'AT_RISK';
      if (since <= 90) return 'DORMANT';
      return 'LOST';
    };
    const all = customers.map((c) => {
      const s = byCustomer.get(String(c._id));
      const status = statusOf(s);
      return {
        status,
        customer: c.name,
        salesman: people.get(String(c.assignedTo)) || '',
        route: routes.get(String(c.route)) || '',
        city: c.address?.city || '',
        health: HEALTH[status].label,
        firstBought: s?.first || null,
        lastBought: s?.last || null,
        daysSince: s ? Math.floor((now - new Date(s.last)) / 86400000) : null,
        bills90: s?.bills90 || 0,
        last90: r2(s?.last90),
        prev90: r2(s?.prev90),
        change: s?.prev90 > 0 ? r2(((s.last90 - s.prev90) / s.prev90) * 100) : null,
        due: r2(s?.due),
      };
    });
    const counts = Object.fromEntries(Object.keys(HEALTH).map((k) => [k, all.filter((r) => r.status === k)]));
    const rows = all
      .filter((r) => !p.status || (p.status === 'NEEDS' ? ['AT_RISK', 'DORMANT', 'LOST'].includes(r.status) : r.status === p.status))
      .sort((a, b) => HEALTH[a.status].rank - HEALTH[b.status].rank || b.prev90 + b.last90 - (a.prev90 + a.last90))
      .map(({ status, ...r }) => r);
    const columns = [
      col('customer', 'Customer'),
      col('salesman', 'Salesman'),
      col('route', 'Route'),
      col('city', 'City'),
      col('health', 'Health'),
      col('firstBought', 'First bought', 'date'),
      col('lastBought', 'Last bought', 'date'),
      noTotal(col('daysSince', 'Days since', 'number')),
      col('bills90', 'Bills (90 days)', 'number'),
      { ...col('last90', 'Last 90 days', 'money'), tone: 'in' },
      col('prev90', 'Previous 90 days', 'money'),
      noTotal(col('change', 'Change', 'percent')),
      col('due', 'Outstanding', 'money'),
    ];
    const lostValue = r2([...counts.DORMANT, ...counts.LOST].reduce((t, r) => t + r.prev90, 0));
    return finish(columns, rows, {
      summary: [
        { label: 'Active + new', qty: counts.ACTIVE.length + counts.NEW.length, tone: 'in', strong: true },
        { label: 'At risk (31-60 days)', qty: counts.AT_RISK.length },
        { label: 'Dormant + lost', qty: counts.DORMANT.length + counts.LOST.length, tone: 'out', value: lostValue, cost: false },
        { label: 'Never bought', qty: counts.NEVER.length },
      ],
      note: 'Health by the last invoice: New = first bill in the last 30 days; Active = bought in the last 30 days; At risk = 31-60 days; Dormant = 61-90 days; Lost = over 90 days. The dormant + lost tile shows what they bought in the 90 days before.',
    });
  },
};

/**
 * ABC (Pareto) analysis: products ranked by sales value; the few that make
 * 80% of sales are A, the next 15% B, the long tail C.
 */
const abcAnalysis = {
  code: 'abc-analysis',
  group: 'MIS',
  title: 'ABC Analysis',
  description: 'Products ranked by sales value: A = the few that make 80% of sales, B = the next 15%, C = the long tail. With quantity, margin and stock on hand.',
  icon: 'TrendingUp',
  requires: ['invoices.view'],
  filters: ['dateRange', 'includeZero'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const companyId = oid(ctx.companyId);
    const sold = await Invoice.aggregate([
      { $match: { companyId, isDeleted: { $ne: true }, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: from, $lt: to }, ...ownScope(ctx) } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.product',
          qty: { $sum: '$items.qty' },
          value: { $sum: '$items.taxableAmount' },
          cost: { $sum: { $multiply: [{ $ifNull: ['$items.costPrice', 0] }, '$items.qty'] } },
          customers: { $addToSet: '$customerId' },
        },
      },
    ]);
    const products = await Product.find(p.includeZero === 'true' ? { isActive: { $ne: false } } : { _id: { $in: sold.map((s) => s._id) } })
      .select('sku name category unit stock')
      .lean();
    const meta = new Map(products.map((x) => [String(x._id), x]));
    const bySold = new Map(sold.map((s) => [String(s._id), s]));
    const total = sold.reduce((t, s) => t + Number(s.value || 0), 0);
    const ids = [...new Set([...sold.map((s) => String(s._id)), ...products.map((x) => String(x._id))])];
    let running = 0;
    const rows = ids
      .map((id) => ({ id, s: bySold.get(id) || { qty: 0, value: 0, cost: 0, customers: [] }, m: meta.get(id) || {} }))
      .sort((a, b) => b.s.value - a.s.value)
      .map(({ s, m }, i) => {
        const before = running;
        running += Number(s.value || 0);
        const share = pct(s.value, total);
        const cum = pct(running, total);
        // The class is set by where the product starts: the one that crosses 80% is still A.
        const cls = !s.value ? 'No sales' : pct(before, total) < 80 ? 'A' : pct(before, total) < 95 ? 'B' : 'C';
        const gp = r2(s.value - s.cost);
        return {
          rank: i + 1,
          sku: m.sku || '',
          name: m.name || 'Deleted product',
          category: m.category || '',
          cls,
          qty: r2(s.qty),
          sales: r2(s.value),
          share,
          cumulative: cum,
          customers: s.customers.length,
          grossProfit: gp,
          marginPercent: pct(gp, s.value),
          stock: r2(m.stock),
        };
      });
    const columns = [
      noTotal(col('rank', '#', 'number')),
      col('sku', 'Code'),
      col('name', 'Product'),
      col('category', 'Category'),
      col('cls', 'Class'),
      col('qty', 'Qty sold', 'number'),
      { ...col('sales', 'Sales (before tax)', 'money'), tone: 'in' },
      noTotal(col('share', 'Share', 'percent')),
      noTotal(col('cumulative', 'Cumulative', 'percent')),
      noTotal(col('customers', 'Customers', 'number')),
      col('grossProfit', 'Gross profit', 'money'),
      noTotal(col('marginPercent', 'Margin %', 'percent')),
      col('stock', 'Stock on hand', 'number'),
    ];
    const out = finish(columns, rows);
    out.totals.marginPercent = pct(out.totals.grossProfit, out.totals.sales);
    const tile = (k) => {
      const list = rows.filter((r) => r.cls === k);
      return { n: list.length, share: r2(list.reduce((t, r) => t + r.share, 0)) };
    };
    const [a, b, c] = ['A', 'B', 'C'].map(tile);
    out.summary = [
      { label: `A: ${a.share}% of sales`, qty: a.n, tone: 'in', strong: true },
      { label: `B: ${b.share}% of sales`, qty: b.n },
      { label: `C: ${c.share}% of sales`, qty: c.n, tone: 'out' },
      { label: 'Products sold', qty: sold.length },
    ];
    out.note = 'Sales before tax, from issued invoices in the period (returns not taken off). Keep A products always in stock; question the C tail.';
    return out;
  },
};

const COVER = {
  OUT: 'Out of stock',
  CRITICAL: 'Critical (under 7 days)',
  LOW: 'Low (7-15 days)',
  OK: 'OK',
  EXCESS: 'Excess (over 90 days)',
  NO_SALES: 'Not selling',
};

/**
 * How many days the stock lasts at the current rate of sale, and how much to
 * order to cover the same number of days again.
 */
const stockCover = {
  code: 'stock-cover',
  group: 'MIS',
  title: 'Stock Cover & Reorder',
  description: 'Days of stock left at the current rate of sale, and a suggested reorder for each product - what runs out first, what is piling up.',
  icon: 'Timer',
  requires: ['inventory.view'],
  filters: ['salesDays', 'warehouse', 'status'],
  statuses: [['', 'All products'], ['NEEDS', 'To reorder (out, critical, low)'], ...Object.entries(COVER)],
  run: async (p, ctx) => {
    const days = Math.min(365, Math.max(7, Number(p.days || 30)));
    const since = dayjs().subtract(days, 'day').toDate();
    const companyId = oid(ctx.companyId);
    const live = { companyId, isDeleted: { $ne: true } };
    const where = p.warehouse ? { warehouse: oid(p.warehouse) } : {};
    const lines = (field) => [{ $unwind: '$items' }, { $group: { _id: '$items.product', qty: { $sum: `$items.${field}` } } }];
    // Sold = invoice lines less returns (credit notes on those invoices), as the sales reports count them.
    const [products, sold, returned, balances] = await Promise.all([
      Product.find({ isActive: { $ne: false } }).select('sku name category unit stock avgCost purchasePrice').lean(),
      Invoice.aggregate([{ $match: { ...live, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: since }, ...where } }, ...lines('qty')]),
      p.warehouse
        ? Invoice.find({ ...live, ...where }).distinct('_id').then((ids) =>
            CreditNote.aggregate([{ $match: { ...live, status: 'ISSUED', creditNoteDate: { $gte: since }, invoice: { $in: ids } } }, ...lines('qty')])
          )
        : CreditNote.aggregate([{ $match: { ...live, status: 'ISSUED', creditNoteDate: { $gte: since } } }, ...lines('qty')]),
      p.warehouse ? StockBalance.find({ warehouse: oid(p.warehouse) }).select('product qty').lean() : Promise.resolve(null),
    ]);
    const soldBy = new Map(sold.map((m) => [String(m._id), Number(m.qty || 0)]));
    returned.forEach((m) => soldBy.set(String(m._id), (soldBy.get(String(m._id)) || 0) - Number(m.qty || 0)));
    const stockBy = balances ? new Map(balances.map((b) => [String(b.product), Number(b.qty || 0)])) : null;
    const all = products.map((x) => {
      const id = String(x._id);
      const stock = r2(stockBy ? stockBy.get(id) || 0 : x.stock);
      const sold = r2(Math.max(0, soldBy.get(id) || 0));
      const perDay = sold / days;
      const cover = perDay > 0 ? Math.floor(Math.max(0, stock) / perDay) : null;
      const status = perDay <= 0 ? (stock > 0 ? 'NO_SALES' : null) : stock <= 0 ? 'OUT' : cover < 7 ? 'CRITICAL' : cover < 15 ? 'LOW' : cover > 90 ? 'EXCESS' : 'OK';
      const cost = Number(x.avgCost || 0) || Number(x.purchasePrice || 0);
      return {
        status,
        sku: x.sku,
        name: x.name,
        category: x.category || '',
        unit: x.unit || '',
        stock,
        sold,
        perDay: r2(perDay),
        cover,
        reorder: perDay > 0 ? Math.max(0, Math.ceil(perDay * days - Math.max(0, stock))) : 0,
        value: r2(Math.max(0, stock) * cost),
        coverStatus: status ? COVER[status] : '',
      };
    });
    const ORDER = { OUT: 0, CRITICAL: 1, LOW: 2, OK: 3, EXCESS: 4, NO_SALES: 5 };
    const rows = all
      .filter((r) => r.status)
      .filter((r) => !p.status || (p.status === 'NEEDS' ? ['OUT', 'CRITICAL', 'LOW'].includes(r.status) : r.status === p.status))
      .sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.cover ?? 0) - (b.cover ?? 0) || b.sold - a.sold)
      .map(({ status, ...r }) => r);
    const n = (k) => all.filter((r) => r.status === k).length;
    const columns = [
      col('sku', 'Code'),
      col('name', 'Product'),
      col('category', 'Category'),
      col('unit', 'Unit'),
      col('stock', 'On hand', 'number'),
      col('sold', `Sold in ${days} days`, 'number'),
      noTotal(col('perDay', 'Avg / day', 'number')),
      noTotal(col('cover', 'Days of cover', 'number')),
      { ...col('reorder', `Reorder for ${days} days`, 'number'), tone: 'out' },
      col('value', 'Stock value', 'money'),
      col('coverStatus', 'Status'),
    ];
    return finish(columns, rows, {
      summary: [
        { label: 'Out of stock (selling)', qty: n('OUT'), tone: 'out', strong: true },
        { label: 'Critical + low', qty: n('CRITICAL') + n('LOW'), tone: 'out' },
        { label: 'Excess (over 90 days)', qty: n('EXCESS') },
        { label: 'Not selling', qty: n('NO_SALES') },
      ],
      note: `Rate of sale = sold in the last ${days} days (net of returns) ÷ ${days}. Days of cover = on hand ÷ rate of sale. Reorder = what ${days} days of sales need, less what is on hand.${p.warehouse ? ' Stock and sales of the chosen warehouse only.' : ''}`,
    });
  },
};

const RFM_SEGMENTS = {
  CHAMPIONS: 'Champions',
  LOYAL: 'Loyal',
  PROMISING: 'Promising',
  NEEDS_ATTENTION: 'Needs attention',
  AT_RISK: 'At risk - big buyers gone quiet',
  HIBERNATING: 'Hibernating',
  LOST: 'Lost',
};
const RFM_ORDER = Object.keys(RFM_SEGMENTS);

/** 1-5 by where a value sits among the others (mid-rank, so ties score alike). */
const quintile = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return (v) => {
    if (!n) return 1;
    const lower = sorted.filter((x) => x < v).length;
    const equal = sorted.filter((x) => x === v).length;
    return Math.min(5, 1 + Math.floor(((lower + equal / 2) / n) * 5));
  };
};
const recencyScore = (days) => (days <= 15 ? 5 : days <= 30 ? 4 : days <= 60 ? 3 : days <= 90 ? 2 : 1);
const rfmSegment = (r, fm) => {
  if (r >= 4) return fm >= 4 ? 'CHAMPIONS' : fm >= 3 ? 'LOYAL' : 'PROMISING';
  if (r === 3) return fm >= 3 ? 'LOYAL' : 'NEEDS_ATTENTION';
  if (fm >= 3) return 'AT_RISK';
  return r === 2 ? 'HIBERNATING' : 'LOST';
};

/**
 * RFM segmentation over the last 12 months: Recency (days since the last
 * bill), Frequency (bills) and Monetary (value), each scored 1-5, then
 * grouped into segments the sales team can act on.
 */
const customerRfm = {
  code: 'customer-rfm',
  group: 'MIS',
  title: 'Customer RFM Segments',
  description: 'Customers grouped by how recently, how often and how much they buy (last 12 months): Champions, Loyal, Promising, At risk, Hibernating, Lost.',
  icon: 'Target',
  requires: ['invoices.view', 'customers.view'],
  filters: ['salesman', 'status'],
  statuses: [['', 'All segments'], ...Object.entries(RFM_SEGMENTS)],
  run: async (p, ctx) => {
    const companyId = oid(ctx.companyId);
    const scopeIds = scopeIdsOf(ctx);
    const owner = p.salesman ? { assignedTo: oid(p.salesman) } : scopeIds ? { assignedTo: { $in: scopeIds } } : {};
    const now = new Date();
    const since = dayjs(now).subtract(365, 'day').toDate();
    const [customers, sales, dues] = await Promise.all([
      Customer.find({ ...owner, isActive: { $ne: false } }).select('name assignedTo route').lean(),
      Invoice.aggregate([
        { $match: { companyId, isDeleted: { $ne: true }, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: since } } },
        { $group: { _id: '$customerId', last: { $max: '$invoiceDate' }, bills: { $sum: 1 }, value: { $sum: '$total' } } },
      ]),
      Invoice.aggregate([
        { $match: { companyId, isDeleted: { $ne: true }, status: { $in: LIVE_INVOICE }, balanceDue: { $gt: 0 } } },
        { $group: { _id: '$customerId', due: { $sum: '$balanceDue' } } },
      ]),
    ]);
    const mine = new Map(customers.map((c) => [String(c._id), c]));
    const bought = sales.filter((s) => mine.has(String(s._id)));
    const dueBy = new Map(dues.map((d) => [String(d._id), d.due]));
    const fScore = quintile(bought.map((s) => s.bills));
    const mScore = quintile(bought.map((s) => s.value));
    const [people, routes] = await Promise.all([names(User, customers.map((c) => c.assignedTo)), names(Route, customers.map((c) => c.route))]);
    const all = bought.map((s) => {
      const c = mine.get(String(s._id));
      const days = Math.floor((now - new Date(s.last)) / 86400000);
      const r = recencyScore(days);
      const f = fScore(s.bills);
      const m = mScore(s.value);
      const seg = rfmSegment(r, Math.round((f + m) / 2));
      return {
        seg,
        customer: c.name,
        salesman: people.get(String(c.assignedTo)) || '',
        route: routes.get(String(c.route)) || '',
        segment: RFM_SEGMENTS[seg],
        lastBought: s.last,
        daysSince: days,
        bills: s.bills,
        value: r2(s.value),
        avgBill: r2(s.value / s.bills),
        rfm: `${r}-${f}-${m}`,
        due: r2(dueBy.get(String(s._id))),
      };
    });
    const rows = all
      .filter((x) => !p.status || x.seg === p.status)
      .sort((a, b) => RFM_ORDER.indexOf(a.seg) - RFM_ORDER.indexOf(b.seg) || b.value - a.value)
      .map(({ seg, ...x }) => x);
    const group = (...segs) => {
      const list = all.filter((x) => segs.includes(x.seg));
      return { n: list.length, value: r2(list.reduce((t, x) => t + x.value, 0)) };
    };
    const best = group('CHAMPIONS', 'LOYAL');
    const risk = group('AT_RISK', 'NEEDS_ATTENTION');
    const fresh = group('PROMISING');
    const gone = group('HIBERNATING', 'LOST');
    const columns = [
      col('customer', 'Customer'),
      col('salesman', 'Salesman'),
      col('route', 'Route'),
      col('segment', 'Segment'),
      col('lastBought', 'Last bought', 'date'),
      noTotal(col('daysSince', 'Days since', 'number')),
      col('bills', 'Bills (12 months)', 'number'),
      { ...col('value', 'Bought (12 months)', 'money'), tone: 'in' },
      noTotal(col('avgBill', 'Avg bill', 'money')),
      col('rfm', 'R-F-M score'),
      col('due', 'Outstanding', 'money'),
    ];
    return finish(columns, rows, {
      summary: [
        { label: `Champions + loyal (${best.n})`, value: best.value, tone: 'in', strong: true, cost: false },
        { label: `At risk + needs attention (${risk.n})`, value: risk.value, tone: 'out', cost: false },
        { label: `Promising (${fresh.n})`, value: fresh.value, cost: false },
        { label: `Hibernating + lost (${gone.n})`, value: gone.value, cost: false },
      ],
      note: 'Last 12 months of issued invoices. R (recency) = 5 within 15 days, 4 within 30, 3 within 60, 2 within 90, else 1. F (bills) and M (value) = 1-5 by rank among the customers shown (5 = top fifth). Champions: recent and top buyers; At risk: bought well but not lately - call them first. Customers who never bought are in Customer Health.',
    });
  },
};

/**
 * Profit per customer, not just sales: what was sold, discounts, returns, the
 * cost of what stayed sold, gross profit and margin, what they owe and how
 * many days of sales that is (DSO).
 */
const customerProfitability = {
  code: 'customer-profitability',
  group: 'MIS',
  title: 'Customer Profitability',
  description: 'Gross profit and margin per customer after discounts and returns, with what they owe and how many days they take to pay (DSO).',
  icon: 'Scale',
  requires: ['invoices.view', 'products.cost.view'],
  filters: ['dateRange', 'salesman'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const companyId = oid(ctx.companyId);
    const live = { companyId, isDeleted: { $ne: true } };
    const rep = p.salesman ? { salesman: oid(p.salesman) } : ownScope(ctx);
    const [sold, notes, dues] = await Promise.all([
      Invoice.aggregate([
        { $match: { ...live, ...rep, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: from, $lt: to } } },
        {
          $project: {
            customerId: 1,
            total: 1,
            discountTotal: 1,
            sales: { $sum: '$items.taxableAmount' },
            cost: { $sum: { $map: { input: '$items', as: 'i', in: { $multiply: [{ $ifNull: ['$$i.costPrice', 0] }, '$$i.qty'] } } } },
          },
        },
        { $group: { _id: '$customerId', bills: { $sum: 1 }, billed: { $sum: '$total' }, discount: { $sum: '$discountTotal' }, sales: { $sum: '$sales' }, cost: { $sum: '$cost' } } },
      ]),
      CreditNote.find({ ...live, ...rep, status: 'ISSUED', creditNoteDate: { $gte: from, $lt: to } }).select('customerId invoice taxableTotal items.invoiceItemId items.qty').lean(),
      Invoice.aggregate([
        { $match: { ...live, status: { $in: LIVE_INVOICE }, balanceDue: { $gt: 0 } } },
        { $group: { _id: '$customerId', due: { $sum: '$balanceDue' } } },
      ]),
    ]);
    // The cost of what came back, at the cost it was sold at.
    const sourceInvoices = await Invoice.find({ _id: { $in: notes.map((n) => n.invoice) } }).select('items._id items.costPrice').lean();
    const costOfLine = new Map(sourceInvoices.flatMap((inv) => inv.items.map((i) => [String(i._id), Number(i.costPrice || 0)])));
    const back = new Map();
    notes.forEach((n) => {
      const k = String(n.customerId);
      const t = back.get(k) || { value: 0, cost: 0 };
      t.value += Number(n.taxableTotal || 0);
      t.cost += (n.items || []).reduce((s, i) => s + Number(i.qty || 0) * (costOfLine.get(String(i.invoiceItemId)) || 0), 0);
      back.set(k, t);
    });
    const dueBy = new Map(dues.map((d) => [String(d._id), d.due]));
    const soldBy = new Map(sold.map((x) => [String(x._id), x]));
    const ids = [...new Set([...sold.map((s) => String(s._id)), ...back.keys()])];
    const customers = await Customer.find({ _id: { $in: ids } }).select('name assignedTo').lean();
    const meta = new Map(customers.map((c) => [String(c._id), c]));
    const people = await names(User, customers.map((c) => c.assignedTo));
    const days = Math.max(1, Math.round((to - from) / 86400000));
    const rows = ids
      .map((id) => {
        const s = soldBy.get(id) || { bills: 0, billed: 0, discount: 0, sales: 0, cost: 0 };
        const b = back.get(id) || { value: 0, cost: 0 };
        const netSales = r2(s.sales - b.value);
        const cost = r2(s.cost - b.cost);
        const grossProfit = r2(netSales - cost);
        const due = r2(dueBy.get(id));
        const perDay = s.billed / days;
        return {
          customer: meta.get(id)?.name || 'Deleted customer',
          salesman: people.get(String(meta.get(id)?.assignedTo)) || '',
          bills: s.bills,
          sales: r2(s.sales),
          discount: r2(s.discount),
          returns: r2(b.value),
          netSales,
          cost,
          grossProfit,
          marginPercent: pct(grossProfit, netSales),
          due,
          dso: perDay > 0 ? Math.round(due / perDay) : null,
        };
      })
      .sort((a, b) => b.grossProfit - a.grossProfit);
    const columns = [
      col('customer', 'Customer'),
      col('salesman', 'Salesman'),
      col('bills', 'Bills', 'number'),
      col('sales', 'Sales (before tax)', 'money'),
      col('discount', 'Discount given', 'money'),
      col('returns', 'Returns', 'money'),
      { ...col('netSales', 'Net sales', 'money'), tone: 'in' },
      col('cost', 'Cost', 'money'),
      col('grossProfit', 'Gross profit', 'money'),
      noTotal(col('marginPercent', 'Margin %', 'percent')),
      col('due', 'Outstanding', 'money'),
      noTotal(col('dso', 'Days to pay (DSO)', 'number')),
    ];
    const out = finish(columns, rows);
    out.totals.marginPercent = pct(out.totals.grossProfit, out.totals.netSales);
    const billed = sold.reduce((t, s) => t + s.billed, 0);
    out.totals.dso = billed > 0 ? Math.round(out.totals.due / (billed / days)) : null;
    const lossMakers = rows.filter((r) => r.grossProfit < 0).length;
    out.summary = [
      { label: 'Net sales', value: out.totals.netSales, strong: true, cost: false },
      { label: 'Gross profit', value: out.totals.grossProfit, tone: 'in' },
      { label: 'Margin %', qty: out.totals.marginPercent },
      { label: 'Customers at a loss', qty: lossMakers, tone: lossMakers ? 'out' : undefined },
    ];
    out.note = `Net sales = sales before tax less returns (issued credit notes) in the period; cost of returns is taken back at the cost it was sold at. DSO = outstanding today ÷ average daily billing in the period (${days} days).`;
    return out;
  },
};

const OPEN_ORDER = ['PENDING_APPROVAL', 'CONFIRMED', 'PARTIALLY_INVOICED'];
const FILL_GROUPS = [
  ['salesman', 'Salesman'],
  ['customer', 'Customer'],
];

/**
 * How much of what was ordered got billed: fill rate by quantity and value,
 * order -> invoice conversion, open orders and their age, and cancellations.
 */
const orderFulfilment = {
  code: 'order-fulfilment',
  group: 'MIS',
  title: 'Order Fill Rate & Conversion',
  description: 'Ordered against billed: fill rate by quantity and value, orders converted to invoices, open orders and how old they are, cancelled and rejected orders.',
  icon: 'Truck',
  requires: ['orders.view'],
  filters: ['dateRange', 'groupBy', 'salesman'],
  groupBy: FILL_GROUPS,
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const groupBy = FILL_GROUPS.some(([g]) => g === p.groupBy) ? p.groupBy : 'salesman';
    const field = groupBy === 'customer' ? 'customerId' : 'salesman';
    const week = dayjs().subtract(7, 'day').toDate();
    const orders = await Order.find({
      companyId: oid(ctx.companyId),
      isDeleted: { $ne: true },
      status: { $ne: 'DRAFT' },
      orderDate: { $gte: from, $lt: to },
      ...(p.salesman ? { salesman: oid(p.salesman) } : ownScope(ctx)),
    })
      .select('salesman customerId customerName status orderDate total invoicedQty invoicedAmount items.qty cancelReason rejectionReason')
      .lean();
    const acc = new Map();
    const reasons = new Map();
    orders.forEach((o) => {
      const k = String(o[field] || '');
      const t = acc.get(k) || { name: o.customerName, orders: 0, dropped: 0, value: 0, billedValue: 0, qty: 0, billedQty: 0, converted: 0, open: 0, old: 0 };
      t.orders += 1;
      if (['CANCELLED', 'REJECTED'].includes(o.status)) {
        t.dropped += 1;
        const why = (o.cancelReason || o.rejectionReason || 'No reason given').trim();
        reasons.set(why, (reasons.get(why) || 0) + 1);
      } else {
        const qty = (o.items || []).reduce((s, i) => s + Number(i.qty || 0), 0);
        t.value += Number(o.total || 0);
        t.billedValue += Math.min(Number(o.invoicedAmount || 0), Number(o.total || 0));
        t.qty += qty;
        t.billedQty += Math.min(Number(o.invoicedQty || 0), qty);
        if (Number(o.invoicedQty || 0) > 0 || ['FULLY_INVOICED', 'DISPATCHED', 'DELIVERED'].includes(o.status)) t.converted += 1;
        if (OPEN_ORDER.includes(o.status)) {
          t.open += 1;
          if (new Date(o.orderDate) < week) t.old += 1;
        }
      }
      acc.set(k, t);
    });
    const reps = groupBy === 'salesman' ? await names(User, [...acc.keys()]) : null;
    const rows = [...acc.entries()]
      .map(([k, t]) => {
        const live = t.orders - t.dropped;
        return {
          name: reps ? reps.get(k) || 'Not assigned' : t.name,
          orders: t.orders,
          dropped: t.dropped,
          converted: t.converted,
          conversion: pct(t.converted, live),
          value: r2(t.value),
          billedValue: r2(t.billedValue),
          valueFill: pct(t.billedValue, t.value),
          qty: r2(t.qty),
          billedQty: r2(t.billedQty),
          qtyFill: pct(t.billedQty, t.qty),
          open: t.open,
          old: t.old,
        };
      })
      .sort((a, b) => b.value - a.value);
    const columns = [
      col('name', groupBy === 'customer' ? 'Customer' : 'Salesman'),
      col('orders', 'Orders', 'number'),
      col('dropped', 'Cancelled / rejected', 'number'),
      col('converted', 'Billed (any part)', 'number'),
      noTotal(col('conversion', 'Conversion', 'percent')),
      col('value', 'Ordered value', 'money'),
      { ...col('billedValue', 'Billed value', 'money'), tone: 'in' },
      noTotal(col('valueFill', 'Fill rate (value)', 'percent')),
      col('qty', 'Ordered qty', 'number'),
      col('billedQty', 'Billed qty', 'number'),
      noTotal(col('qtyFill', 'Fill rate (qty)', 'percent')),
      col('open', 'Still open', 'number'),
      { ...col('old', 'Open over 7 days', 'number'), tone: 'out' },
    ];
    const out = finish(columns, rows);
    const t = out.totals;
    Object.assign(t, { conversion: pct(t.converted, t.orders - t.dropped), valueFill: pct(t.billedValue, t.value), qtyFill: pct(t.billedQty, t.qty) });
    const topReasons = [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    out.summary = [
      { label: 'Fill rate (qty) %', qty: t.qtyFill, tone: 'in', strong: true },
      { label: 'Order → invoice conversion %', qty: t.conversion },
      { label: 'Open over 7 days', qty: t.old || 0, tone: t.old ? 'out' : undefined },
      { label: 'Cancelled / rejected', qty: t.dropped || 0 },
    ];
    out.note = `Orders booked in the period (drafts left out). Fill rate = billed ÷ ordered (cancelled and rejected orders left out). Conversion = orders billed at least in part ÷ live orders.${topReasons.length ? ` Top reasons for cancelling: ${topReasons.map(([w, n]) => `${w} (${n})`).join(', ')}.` : ''}`;
    return out;
  },
};

const FLOW_GROUPS = [
  ['week', 'Week'],
  ['month', 'Month'],
  ['day', 'Day'],
];

/**
 * Money in against money out per day, week or month: receipts from
 * customers (cash and bank), payments to suppliers and expenses paid, the
 * net and the running net for the period.
 */
const cashFlow = {
  code: 'cash-flow',
  group: 'MIS',
  title: 'Cash Flow',
  description: 'Money in (customer receipts, cash and bank) against money out (supplier payments, expenses paid) per day, week or month, with the net and running net.',
  icon: 'ArrowLeftRight',
  requires: ['payments.view', 'supplierpayments.view'],
  filters: ['dateRange', 'groupBy'],
  groupBy: FLOW_GROUPS,
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const groupBy = FLOW_GROUPS.some(([g]) => g === p.groupBy) ? p.groupBy : 'week';
    const live = { companyId: oid(ctx.companyId), isDeleted: { $ne: true } };
    const daily = (Model, match, dateField, extra = {}) =>
      Model.aggregate([
        { $match: { ...live, ...match, [dateField]: { $gte: from, $lt: to } } },
        { $group: { _id: { day: { $dateToString: { format: '%Y-%m-%d', date: `$${dateField}`, timezone: ctx.tz } }, ...extra }, v: { $sum: '$amount' } } },
      ]);
    const withExpenses = ctx.can('fieldforce.expenses.view');
    const [receipts, paid, expenses] = await Promise.all([
      daily(Payment, { status: 'RECEIVED' }, 'paymentDate', { cash: { $eq: ['$mode', 'CASH'] } }),
      daily(SupplierPayment, { status: 'POSTED' }, 'paymentDate'),
      withExpenses ? daily(Expense, { status: 'PAID', paidAt: { $ne: null } }, 'paidAt') : Promise.resolve([]),
    ]);
    const keyOf = (day) => {
      const d = dayjs(day);
      if (groupBy === 'day') return day;
      if (groupBy === 'month') return day.slice(0, 7);
      return d.subtract((d.day() + 6) % 7, 'day').format('YYYY-MM-DD'); // weeks start on Monday
    };
    const labelOf = (key) => {
      if (groupBy === 'month') return dayjs(`${key}-01`).format('MMM YYYY');
      if (groupBy === 'day') return dayjs(key).format('DD MMM YYYY');
      return `Week of ${dayjs(key).format('DD MMM')}`;
    };
    const acc = new Map();
    const row = (day) => {
      const k = keyOf(day);
      if (!acc.has(k)) acc.set(k, { key: k, cashIn: 0, bankIn: 0, suppliers: 0, expenses: 0 });
      return acc.get(k);
    };
    receipts.forEach((x) => (row(x._id.day)[x._id.cash ? 'cashIn' : 'bankIn'] += x.v));
    paid.forEach((x) => (row(x._id.day).suppliers += x.v));
    expenses.forEach((x) => (row(x._id.day).expenses += x.v));
    let running = 0;
    const rows = [...acc.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((x) => {
        const moneyIn = x.cashIn + x.bankIn;
        const moneyOut = x.suppliers + x.expenses;
        running += moneyIn - moneyOut;
        return {
          period: labelOf(x.key),
          cashIn: r2(x.cashIn),
          bankIn: r2(x.bankIn),
          moneyIn: r2(moneyIn),
          suppliers: r2(x.suppliers),
          expenses: r2(x.expenses),
          moneyOut: r2(moneyOut),
          net: r2(moneyIn - moneyOut),
          running: r2(running),
        };
      });
    const columns = [
      col('period', groupBy === 'month' ? 'Month' : groupBy === 'day' ? 'Day' : 'Week'),
      col('cashIn', 'Received in cash', 'money'),
      col('bankIn', `Received by ${nonCashText(ctx.company?.address?.country).replace(/^C/, 'c')}`, 'money'),
      { ...col('moneyIn', 'Money in', 'money'), tone: 'in' },
      col('suppliers', 'Paid to suppliers', 'money'),
      ...(withExpenses ? [col('expenses', 'Expenses paid', 'money')] : []),
      { ...col('moneyOut', 'Money out', 'money'), tone: 'out' },
      col('net', 'Net', 'money'),
      noTotal(col('running', 'Running net', 'money')),
    ];
    const out = finish(columns, rows);
    out.summary = [
      { label: 'Money in', value: out.totals.moneyIn || 0, tone: 'in', cost: false },
      { label: 'Money out', value: out.totals.moneyOut || 0, tone: 'out', cost: false },
      { label: 'Net', value: out.totals.net || 0, strong: true, cost: false },
      { label: `Net per ${groupBy}`, value: rows.length ? r2((out.totals.net || 0) / rows.length) : 0, cost: false },
    ];
    out.note = 'Receipts that are received (not bounced or cancelled), supplier payments that are posted, and expense claims marked paid (on the day they were paid). Purchase bills and sales on credit are not money yet - see the ageing reports.';
    return out;
  },
};

/**
 * The business in one table: the chosen dates against the same dates last
 * month and last year - sales, returns, profit, bills, outlets, orders,
 * collections, purchases, payments, expenses and new customers.
 */
const periodComparison = {
  code: 'period-comparison',
  group: 'MIS',
  title: 'Period Comparison',
  description: 'The chosen dates against the same dates last month and last year: sales, returns, gross profit, bills, outlets, orders, collections, purchases, expenses and new customers.',
  icon: 'LineChart',
  requires: ['invoices.view'],
  filters: ['dateRange'],
  run: async (p, ctx) => {
    const now = windowOf(p, ctx.tz);
    // Shift the company dates, not the instants (a month back from 1 Dec is 1 Nov in the company's time zone).
    const shift = (unit) => {
      const key = (k) => dayjs(k).subtract(1, unit).format('YYYY-MM-DD');
      return windowOf({ from: key(now.fromKey), to: key(now.toKey) }, ctx.tz);
    };
    const windows = [now, shift('month'), shift('year')];
    const companyId = oid(ctx.companyId);
    const live = { companyId, isDeleted: { $ne: true } };
    const sales = p.salesman ? { salesman: oid(p.salesman) } : ownScope(ctx);
    const seeCost = ctx.can('products.cost.view');
    const sum = async (Model, match, dateField, field, w) => {
      const [x] = await Model.aggregate([{ $match: { ...live, ...match, [dateField]: { $gte: w.from, $lt: w.to } } }, { $group: { _id: null, v: { $sum: `$${field}` }, n: { $sum: 1 } } }]);
      return { v: Number(x?.v || 0), n: x?.n || 0 };
    };
    const figures = async (w) => {
      const [inv, items, returns, outlets, orders, collected, bought, paid, spent, fresh] = await Promise.all([
        sum(Invoice, { ...sales, status: { $in: LIVE_INVOICE } }, 'invoiceDate', 'total', w),
        Invoice.aggregate([
          { $match: { ...live, ...sales, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: w.from, $lt: w.to } } },
          { $unwind: '$items' },
          { $group: { _id: null, sales: { $sum: '$items.taxableAmount' }, cost: { $sum: { $multiply: [{ $ifNull: ['$items.costPrice', 0] }, '$items.qty'] } } } },
        ]).then(([x]) => ({ sales: Number(x?.sales || 0), cost: Number(x?.cost || 0) })),
        sum(CreditNote, { ...sales, status: 'ISSUED' }, 'creditNoteDate', 'taxableTotal', w),
        Invoice.distinct('customerId', { ...live, ...sales, status: { $in: LIVE_INVOICE }, invoiceDate: { $gte: w.from, $lt: w.to } }).then((x) => x.length),
        sum(Order, { ...sales, status: LIVE_ORDER }, 'orderDate', 'total', w),
        ctx.can('payments.view') ? sum(Payment, { status: 'RECEIVED', ...(scopeIdsOf(ctx) ? { collectedBy: { $in: scopeIdsOf(ctx) } } : {}) }, 'paymentDate', 'amount', w) : null,
        ctx.can('purchases.view') ? sum(PurchaseBill, { status: { $ne: 'CANCELLED' } }, 'billDate', 'total', w) : null,
        ctx.can('supplierpayments.view') ? sum(SupplierPayment, { status: 'POSTED' }, 'paymentDate', 'amount', w) : null,
        ctx.can('fieldforce.expenses.view') ? sum(Expense, { status: { $in: ['APPROVED', 'PAID'] } }, 'expenseDate', 'amount', w) : null,
        ctx.can('customers.view') ? Customer.countDocuments({ ...live, createdAt: { $gte: w.from, $lt: w.to } }) : null,
      ]);
      const gp = items.sales - items.cost;
      return {
        sales: inv.v,
        beforeTax: items.sales,
        returns: returns.v,
        net: items.sales - returns.v,
        gp,
        margin: items.sales ? (gp / items.sales) * 100 : 0,
        bills: inv.n,
        avgBill: inv.n ? inv.v / inv.n : 0,
        outlets,
        orders: orders.v,
        orderCount: orders.n,
        collected: collected?.v ?? null,
        bought: bought?.v ?? null,
        paid: paid?.v ?? null,
        spent: spent?.v ?? null,
        fresh,
      };
    };
    const [cur, prev, last] = await Promise.all(windows.map(figures));
    const METRICS = [
      ['sales', 'Sales (₹, with tax)'],
      ['beforeTax', 'Sales before tax (₹)'],
      ['returns', 'Returns (₹, before tax)'],
      ['net', 'Net sales (₹, before tax)'],
      ...(seeCost ? [['gp', 'Gross profit (₹)'], ['margin', 'Margin % (change in points)', true]] : []),
      ['bills', 'Invoices'],
      ['avgBill', 'Average bill (₹)'],
      ['outlets', 'Outlets billed'],
      ['orders', 'Orders booked (₹)'],
      ['orderCount', 'Orders booked'],
      ['collected', 'Collections (₹)'],
      ['bought', 'Purchases (₹)'],
      ['paid', 'Paid to suppliers (₹)'],
      ['spent', 'Expenses (₹, approved)'],
      ['fresh', 'New customers'],
    ];
    // Margin moves in points, and only when both periods had sales.
    const change = (a, b, points, other) => (points ? (other?.beforeTax && cur.beforeTax ? r2(a - b) : null) : b ? r2(((a - b) / Math.abs(b)) * 100) : null);
    const rows = METRICS.filter(([k]) => cur[k] != null).map(([k, label, points]) => ({
      metric: label,
      current: r2(cur[k]),
      previous: r2(prev[k]),
      vsPrevious: change(cur[k], prev[k], points, prev),
      lastYear: r2(last[k]),
      vsLastYear: change(cur[k], last[k], points, last),
    }));
    const span = (w) => `${dayjs(w.fromKey).format('DD MMM YYYY')} - ${dayjs(w.toKey).format('DD MMM YYYY')}`;
    const columns = [
      col('metric', 'Measure'),
      noTotal(col('current', 'This period', 'number')),
      noTotal(col('previous', 'Same dates last month', 'number')),
      noTotal(col('vsPrevious', 'Change vs last month %', 'percent')),
      noTotal(col('lastYear', 'Same dates last year', 'number')),
      noTotal(col('vsLastYear', 'Change vs last year %', 'percent')),
    ];
    const tile = (label, k, than = prev) => {
      const c = change(cur[k], than[k]);
      return { label, qty: c, tone: c == null ? undefined : c >= 0 ? 'in' : 'out' };
    };
    return finish(columns, rows, {
      summary: [
        { ...tile('Sales vs last month %', 'sales'), strong: true },
        tile('Sales vs last year %', 'sales', last),
        tile('Outlets billed vs last month %', 'outlets'),
        ...(cur.collected != null ? [tile('Collections vs last month %', 'collected')] : [tile('Orders vs last month %', 'orders')]),
      ],
      note: `This period ${span(windows[0])}; last month ${span(windows[1])}; last year ${span(windows[2])}. A change is left blank when the earlier figure is zero.`,
    });
  },
};

/**
 * Where the sales come from: every shop with a GPS point as a pin (sized by
 * what it bought in the period), and the table by city - shops, shops
 * billed, sales and share. Shops without a location are counted, not mapped.
 */
const salesMap = {
  code: 'sales-map',
  group: 'MIS',
  title: 'Sales Map',
  description: 'Shops on a map sized by what they bought, with a 3D view, and sales by city: where the business is strong and where shops are not buying.',
  icon: 'MapPin',
  view: 'map',
  requires: ['invoices.view', 'customers.view'],
  filters: ['dateRange', 'salesman'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const scopeIds = scopeIdsOf(ctx);
    const owner = p.salesman ? { assignedTo: oid(p.salesman) } : scopeIds ? { assignedTo: { $in: scopeIds } } : {};
    const customers = await Customer.find({ ...owner, isActive: { $ne: false } })
      .select('name assignedTo route address.city address.gps gps')
      .lean();
    const sales = await Invoice.aggregate([
      {
        $match: {
          companyId: oid(ctx.companyId),
          isDeleted: { $ne: true },
          status: { $in: LIVE_INVOICE },
          invoiceDate: { $gte: from, $lt: to },
          customerId: { $in: customers.map((c) => c._id) },
        },
      },
      { $group: { _id: '$customerId', value: { $sum: '$total' }, bills: { $sum: 1 }, last: { $max: '$invoiceDate' } } },
    ]);
    const byCustomer = new Map(sales.map((s) => [String(s._id), s]));
    const people = await names(User, customers.map((c) => c.assignedTo));
    const gpsOf = (c) => [c.address?.gps, c.gps].find((g) => g && Number.isFinite(g.lat) && Number.isFinite(g.lng) && !(g.lat === 0 && g.lng === 0)) || null;
    const located = (c) => Boolean(gpsOf(c));
    const points = customers.filter(located).map((c) => {
      const s = byCustomer.get(String(c._id));
      return {
        id: String(c._id),
        name: c.name,
        city: c.address?.city || '',
        salesman: people.get(String(c.assignedTo)) || '',
        lat: gpsOf(c).lat,
        lng: gpsOf(c).lng,
        value: r2(s?.value),
        bills: s?.bills || 0,
      };
    });
    const total = sales.reduce((t, s) => t + Number(s.value || 0), 0);
    const cities = new Map();
    customers.forEach((c) => {
      const k = (c.address?.city || '').trim() || 'No city';
      const t = cities.get(k) || { city: k, shops: 0, mapped: 0, billed: 0, sales: 0, bills: 0 };
      const s = byCustomer.get(String(c._id));
      t.shops += 1;
      if (located(c)) t.mapped += 1;
      if (s) {
        t.billed += 1;
        t.sales += Number(s.value || 0);
        t.bills += s.bills;
      }
      cities.set(k, t);
    });
    const rows = [...cities.values()]
      .map((t) => ({ ...t, sales: r2(t.sales), notBilled: t.shops - t.billed, coverage: pct(t.billed, t.shops), perShop: t.billed ? r2(t.sales / t.billed) : 0, share: pct(t.sales, total) }))
      .sort((a, b) => b.sales - a.sales);
    const columns = [
      col('city', 'City / area'),
      col('shops', 'Shops', 'number'),
      col('mapped', 'On the map', 'number'),
      col('billed', 'Billed', 'number'),
      { ...col('notBilled', 'Not billed', 'number'), tone: 'out' },
      noTotal(col('coverage', 'Billed %', 'percent')),
      col('bills', 'Invoices', 'number'),
      { ...col('sales', 'Sales', 'money'), tone: 'in' },
      noTotal(col('perShop', 'Per billed shop', 'money')),
      noTotal(col('share', 'Share', 'percent')),
    ];
    const out = finish(columns, rows);
    out.totals.coverage = pct(out.totals.billed, out.totals.shops);
    const unmapped = customers.length - points.length;
    out.summary = [
      { label: 'Shops on the map', qty: points.length, strong: true },
      { label: 'Billed in the period', qty: out.totals.billed || 0, tone: 'in', value: r2(total), cost: false },
      { label: 'Not billed', qty: out.totals.notBilled || 0, tone: 'out' },
      { label: 'No location yet', qty: unmapped },
    ];
    out.points = points;
    out.note = `Pins are shops with a GPS location (set on the customer); bigger and greener = bought more in the period, grey = no bill in the period.${unmapped ? ` ${unmapped} shop(s) have no location yet and are only in the table.` : ''}`;
    return out;
  },
};

const GAP_TOP = 10;

/**
 * Cross-sell gaps: the top products (by sales in the period) across the
 * top, the customers who bought in the period down the side; a blank cell is
 * a top product the shop does not buy - the next thing to offer.
 */
const productGaps = {
  code: 'product-gaps',
  group: 'MIS',
  title: 'Product Gap Matrix',
  description: `What each shop buys out of your top ${GAP_TOP} products, and what it does not - the cross-sell list for the salesman.`,
  icon: 'Boxes',
  requires: ['invoices.view', 'customers.view'],
  filters: ['dateRange', 'salesman'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const match = {
      companyId: oid(ctx.companyId),
      isDeleted: { $ne: true },
      status: { $in: LIVE_INVOICE },
      invoiceDate: { $gte: from, $lt: to },
      ...(p.salesman ? { salesman: oid(p.salesman) } : ownScope(ctx)),
    };
    const lines = await Invoice.aggregate([
      { $match: match },
      { $unwind: '$items' },
      { $match: { 'items.isFree': { $ne: true } } },
      { $group: { _id: { c: '$customerId', p: '$items.product' }, qty: { $sum: '$items.qty' }, value: { $sum: '$items.taxableAmount' } } },
    ]);
    const byProduct = new Map();
    lines.forEach((l) => byProduct.set(String(l._id.p), (byProduct.get(String(l._id.p)) || 0) + Number(l.value || 0)));
    const top = [...byProduct.entries()].sort((a, b) => b[1] - a[1]).slice(0, GAP_TOP).map(([id]) => id);
    const [products, customers] = await Promise.all([
      Product.find({ _id: { $in: top } }).select('name sku').lean(),
      Customer.find({ _id: { $in: [...new Set(lines.map((l) => String(l._id.c)))] } }).select('name assignedTo').lean(),
    ]);
    const pName = new Map(products.map((x) => [String(x._id), x.name]));
    const people = await names(User, customers.map((c) => c.assignedTo));
    const cell = new Map(lines.map((l) => [`${l._id.c}|${l._id.p}`, l]));
    const spent = new Map();
    lines.forEach((l) => spent.set(String(l._id.c), (spent.get(String(l._id.c)) || 0) + Number(l.value || 0)));
    const rows = customers
      .map((c) => {
        const id = String(c._id);
        const row = { customer: c.name, salesman: people.get(String(c.assignedTo)) || '' };
        const sales = spent.get(id) || 0;
        const missing = [];
        top.forEach((pid, i) => {
          const l = cell.get(`${id}|${pid}`);
          row[`p${i}`] = l ? r2(l.qty) : null;
          if (!l) missing.push(pName.get(pid) || 'Product');
        });
        return { ...row, sales: r2(sales), bought: top.length - missing.length, gaps: missing.length, offer: missing.slice(0, 3).join(', ') };
      })
      .sort((a, b) => b.sales - a.sales);
    const columns = [
      col('customer', 'Customer'),
      col('salesman', 'Salesman'),
      { ...col('sales', 'Bought (before tax)', 'money'), tone: 'in' },
      noTotal(col('bought', `Top ${top.length} bought`, 'number')),
      { ...noTotal(col('gaps', 'Gaps', 'number')), tone: 'out' },
      col('offer', 'Offer next'),
      ...top.map((pid, i) => col(`p${i}`, pName.get(pid) || 'Product', 'number')),
    ];
    const out = finish(columns, rows);
    // Per product: how many shops buy it (not a sum of quantities).
    top.forEach((pid, i) => (out.totals[`p${i}`] = rows.filter((r) => r[`p${i}`] != null).length));
    const reach = top.map((pid, i) => ({ name: pName.get(pid), shops: out.totals[`p${i}`] }));
    const weakest = [...reach].sort((a, b) => a.shops - b.shops)[0];
    const avg = rows.length ? r2(rows.reduce((t, r) => t + r.bought, 0) / rows.length) : 0;
    out.summary = [
      { label: 'Shops billed', qty: rows.length, strong: true },
      { label: `Avg top products per shop (of ${top.length})`, qty: avg, tone: 'in' },
      { label: 'Gaps to sell into', qty: rows.reduce((t, r) => t + r.gaps, 0), tone: 'out' },
      { label: weakest ? `Least spread: ${weakest.name}` : 'Least spread', qty: weakest?.shops ?? 0 },
    ];
    out.note = `Columns are the top ${top.length} products by sales in the period (free goods left out); a number is the quantity the shop bought, a blank is a gap. The total row counts the shops buying each product. "Offer next" lists the biggest products the shop does not buy yet.`;
    return out;
  },
};

/**
 * Was the scheme worth it? What it cost (scheme discount and free goods at
 * cost) against how much more of its products sold while it ran, compared
 * with the same number of days just before it started.
 */
const schemeEffectiveness = {
  code: 'scheme-effectiveness',
  group: 'MIS',
  title: 'Scheme Effectiveness',
  description: 'Each scheme: bills and shops reached, discount and free goods it cost, and the lift in sales of its products against the same days before it started.',
  icon: 'TrendingUp',
  requires: ['invoices.view'],
  filters: ['dateRange'],
  run: async (p, ctx) => {
    const { from, to } = windowOf(p, ctx.tz);
    const companyId = oid(ctx.companyId);
    const live = { companyId, isDeleted: { $ne: true }, status: { $in: LIVE_INVOICE } };
    const seeCost = ctx.can('products.cost.view');
    const used = await Invoice.aggregate([
      // Any line with a scheme ($ne: null on an array would drop bills that also have plain lines).
      { $match: { ...live, invoiceDate: { $gte: from, $lt: to }, 'items.scheme': { $type: 'objectId' } } },
      { $unwind: '$items' },
      { $match: { 'items.scheme': { $type: 'objectId' } } },
      {
        $group: {
          _id: '$items.scheme',
          bills: { $addToSet: '$_id' },
          customers: { $addToSet: '$customerId' },
          qty: { $sum: { $cond: ['$items.isFree', 0, '$items.qty'] } },
          sales: { $sum: { $cond: ['$items.isFree', 0, '$items.taxableAmount'] } },
          discount: { $sum: { $cond: ['$items.isFree', 0, { $divide: [{ $multiply: ['$items.qty', '$items.unitPrice', { $ifNull: ['$items.schemeDiscountPercent', 0] }] }, 100] }] } },
          freeQty: { $sum: { $cond: ['$items.isFree', '$items.qty', 0] } },
          freeCost: { $sum: { $cond: ['$items.isFree', { $multiply: ['$items.qty', { $ifNull: ['$items.costPrice', 0] }] }, 0] } },
        },
      },
    ]);
    const usedBy = new Map(used.map((u) => [String(u._id), u]));
    const schemes = await Scheme.find({
      $or: [{ _id: { $in: used.map((u) => u._id) } }, { validFrom: { $lt: to }, $or: [{ validTo: null }, { validTo: { $gte: from } }] }],
    })
      .select('code name type productScope products categories brands validFrom validTo isActive')
      .lean();
    const productsOf = async (s) => {
      if (s.productScope === 'ALL') return null;
      if (s.productScope === 'CATEGORY') return (await Product.find({ category: { $in: s.categories } }).select('_id').lean()).map((x) => x._id);
      if (s.productScope === 'BRAND') return (await Product.find({ brand: { $in: s.brands } }).select('_id').lean()).map((x) => x._id);
      return s.products || [];
    };
    const salesOf = async (ids, a, b) => {
      if (b <= a) return 0;
      const [x] = await Invoice.aggregate([
        { $match: { ...live, invoiceDate: { $gte: a, $lt: b } } },
        { $unwind: '$items' },
        { $match: { 'items.isFree': { $ne: true }, ...(ids ? { 'items.product': { $in: ids } } : {}) } },
        { $group: { _id: null, v: { $sum: '$items.taxableAmount' } } },
      ]);
      return Number(x?.v || 0);
    };
    const DAY = 86400000;
    const rows = await Promise.all(
      schemes.map(async (s) => {
        const u = usedBy.get(String(s._id)) || { bills: [], customers: [], qty: 0, sales: 0, discount: 0, freeQty: 0, freeCost: 0 };
        // The days it ran inside the period, and as many days just before it started.
        // Scheme dates are company days.
        const opens = startOfDay(dayKey(s.validFrom, ctx.tz), ctx.tz);
        const closes = s.validTo ? dayjs(startOfDay(dayKey(s.validTo, ctx.tz), ctx.tz)).add(1, 'day').valueOf() : Infinity;
        const start = new Date(Math.max(from, opens));
        const end = new Date(Math.min(to, closes, Date.now()));
        const days = end > start ? Math.ceil((end - start) / DAY) : 0; // today counts as a day
        const ids = await productsOf(s);
        // Free goods: only the free line carries the scheme - the paid lines of its products on those bills are what it sold.
        if (s.type === 'FREE_GOODS' && u.bills.length) {
          const [x] = await Invoice.aggregate([
            { $match: { _id: { $in: u.bills } } },
            { $unwind: '$items' },
            { $match: { 'items.isFree': { $ne: true }, ...(ids ? { 'items.product': { $in: ids } } : {}) } },
            { $group: { _id: null, qty: { $sum: '$items.qty' }, sales: { $sum: '$items.taxableAmount' } } },
          ]);
          Object.assign(u, { qty: Number(x?.qty || 0), sales: Number(x?.sales || 0) });
        }
        const [during, before] = days ? await Promise.all([salesOf(ids, start, end), salesOf(ids, new Date(opens - days * DAY), opens)]) : [0, 0];
        const cost = r2(u.discount + (seeCost ? u.freeCost : 0));
        const extra = during - before;
        return {
          scheme: s.code ? `${s.code} - ${s.name}` : s.name,
          type: { FREE_GOODS: 'Free goods', QTY_DISCOUNT: 'Qty discount', VALUE_DISCOUNT: 'Value discount' }[s.type] || s.type,
          runs: `${dayjs(s.validFrom).format('DD MMM YY')} - ${s.validTo ? dayjs(s.validTo).format('DD MMM YY') : 'open'}${s.isActive === false ? ' (off)' : ''}`,
          days,
          bills: u.bills.length,
          customers: u.customers.length,
          qty: r2(u.qty),
          sales: r2(u.sales),
          discount: r2(u.discount),
          freeQty: r2(u.freeQty),
          freeGoodsCost: r2(u.freeCost),
          schemeCost: cost,
          before: r2(before),
          during: r2(during),
          uplift: before > 0 ? pct(extra, before) : null,
          perRupee: cost > 0 ? r2(extra / cost) : null,
        };
      })
    );
    rows.sort((a, b) => b.sales - a.sales || b.days - a.days);
    const columns = [
      col('scheme', 'Scheme'),
      col('type', 'Type'),
      col('runs', 'Runs'),
      noTotal(col('days', 'Days in period', 'number')),
      col('bills', 'Bills with it', 'number'),
      col('customers', 'Shops reached', 'number'),
      col('qty', 'Qty sold on it', 'number'),
      { ...col('sales', 'Sales on it (before tax)', 'money'), tone: 'in' },
      col('discount', 'Scheme discount', 'money'),
      col('freeQty', 'Free qty given', 'number'),
      ...(seeCost ? [col('freeGoodsCost', 'Free goods at cost', 'money')] : []),
      { ...col('schemeCost', 'Scheme cost', 'money'), tone: 'out' },
      col('before', 'Its products: same days before', 'money'),
      col('during', 'Its products: while running', 'money'),
      noTotal(col('uplift', 'Lift %', 'percent')),
      noTotal(col('perRupee', 'Extra sales per 1 spent on the scheme', 'number')),
    ];
    const out = finish(columns, rows);
    out.totals.uplift = out.totals.before > 0 ? pct(out.totals.during - out.totals.before, out.totals.before) : null;
    out.totals.perRupee = out.totals.schemeCost > 0 ? r2((out.totals.during - out.totals.before) / out.totals.schemeCost) : null;
    out.summary = [
      { label: 'Schemes in the period', qty: rows.length, strong: true },
      { label: 'Sales on schemes', value: out.totals.sales || 0, tone: 'in', cost: false },
      { label: 'Scheme cost', value: out.totals.schemeCost || 0, tone: 'out', cost: false },
      { label: 'Lift % (all schemes)', qty: out.totals.uplift },
    ];
    out.note = `Scheme cost = the scheme's share of the discount${seeCost ? ' + free goods at cost' : ''}. Lift compares sales (before tax) of the scheme's products on the days it ran in the period with the same number of days just before it started - other things (season, new shops) move sales too, so read it as a guide. Extra sales per ₹1 = (while running - before) ÷ scheme cost.`;
    return out;
  },
};

// ===========================================================================
// Salesman cash book
// ===========================================================================

const CASHOUT_LABEL = { SUBMITTED: 'Waiting approval', APPROVED: 'Approved', REJECTED: 'Rejected - resubmit' };

/**
 * One row per salesman per day: what they sold, the cash and other money they
 * collected, the expenses they paid out of that cash, what they had to hand
 * over, what they handed over in the day cashout, short or excess, and what
 * is still with them. Covers the cases a manager chases: cashout not
 * submitted, expense waiting or rejected, cash short, cash collected with no
 * van (so no cashout at all).
 */
const salesmanCash = {
  code: 'salesman-cash',
  group: 'MIS',
  title: 'Salesman Cash Book',
  description:
    'Day by day for each salesman: sales, cash and other collections, expenses paid from the cash, what was to be handed over, what was handed over, short or excess, and what is still with them.',
  icon: 'Banknote',
  requires: ['payments.view'],
  filters: ['dateRange', 'salesman', 'status'],
  statuses: [
    ['', 'All days'],
    ['ATTENTION', 'Needs attention'],
  ],
  run: async (p, ctx) => {
    const { from, to, fromKey, toKey } = windowOf(p, ctx.tz);
    const scope = scopeIdsOf(ctx);
    const inScope = (id) => Boolean(id) && (!scope || scope.some((s) => String(s) === String(id))) && (!p.salesman || String(p.salesman) === String(id));
    const only = p.salesman ? [oid(p.salesman)] : scope;
    const who = (field) => (only ? { [field]: { $in: only } } : {});

    const [invoices, payments, expenses, closes, spells] = await Promise.all([
      Invoice.find({ invoiceDate: { $gte: from, $lt: to }, status: { $in: LIVE_INVOICE }, ...who('salesman') })
        .select('salesman invoiceDate total balanceDue')
        .lean(),
      Payment.find({ paymentDate: { $gte: from, $lt: to }, status: 'RECEIVED', ...who('collectedBy') })
        .select('collectedBy paymentDate amount mode')
        .lean(),
      Expense.find({ paidFromCash: true, vanDay: { $gte: fromKey, $lte: toKey }, status: { $ne: 'DRAFT' }, ...who('claimant') })
        .select('claimant van vanDay amount approvedAmount status')
        .lean(),
      VanDayClose.find({ day: { $gte: fromKey, $lte: toKey } })
        .select('warehouse executive closedBy day status cashCollected cashExpected cashDeposited cashVariance')
        .lean(),
      VanAssignment.find({}).select('warehouse executive fromDate toDate').lean(),
    ]);

    // Who drove a van on a day, and which van a salesman drove.
    const covers = (s, day) => {
      const start = startOfDay(day, ctx.tz);
      const end = dayjs(start).add(1, 'day').toDate();
      return new Date(s.fromDate) < end && (!s.toDate || new Date(s.toDate) >= start);
    };
    const driverOf = (van, day) => spells.find((s) => String(s.warehouse) === String(van) && covers(s, day))?.executive || null;
    const vanOf = (salesman, day) => spells.find((s) => String(s.executive) === String(salesman) && covers(s, day))?.warehouse || null;

    const rows = new Map();
    const row = (salesman, day) => {
      const key = `${salesman}|${day}`;
      if (!rows.has(key)) {
        rows.set(key, { salesman: String(salesman), day, van: null, sales: 0, unpaid: 0, cash: 0, other: 0, approved: 0, pending: 0, rejected: 0, close: null });
      }
      return rows.get(key);
    };

    invoices.forEach((d) => {
      if (!d.salesman) return;
      const r = row(d.salesman, dayKey(d.invoiceDate, ctx.tz));
      r.sales += Number(d.total || 0);
      r.unpaid += Number(d.balanceDue || 0);
    });
    payments.forEach((d) => {
      if (!d.collectedBy) return;
      const r = row(d.collectedBy, dayKey(d.paymentDate, ctx.tz));
      if (d.mode === 'CASH') r.cash += Number(d.amount || 0);
      else r.other += Number(d.amount || 0);
    });
    expenses.forEach((e) => {
      const r = row(e.claimant, e.vanDay);
      r.van = r.van || e.van;
      if (e.status === 'SUBMITTED') r.pending += Number(e.amount || 0);
      else if (e.status === 'REJECTED') r.rejected += Number(e.amount || 0);
      else r.approved += Number(e.approvedAmount ?? e.amount ?? 0);
    });
    closes.forEach((c) => {
      const exec = c.executive || driverOf(c.warehouse, c.day) || c.closedBy;
      if (!inScope(exec)) return;
      const r = row(exec, c.day);
      r.close = c;
      r.van = c.warehouse;
    });

    const list = [...rows.values()];
    list.forEach((r) => {
      r.van = r.van || vanOf(r.salesman, r.day);
    });
    const [people, vans] = await Promise.all([names(User, list.map((r) => r.salesman)), names(Warehouse, list.map((r) => r.van), 'code')]);
    const today = dayKey(new Date(), ctx.tz);

    const out = list
      .filter((r) => inScope(r.salesman))
      .map((r) => {
        const c = r.close;
        const cash = c ? Number(c.cashCollected || 0) : r.cash;
        const toHandOver = c ? Number(c.cashExpected || 0) : r.cash - r.approved - r.pending;
        const handedOver = c ? Number(c.cashDeposited || 0) : null;
        const variance = c ? Number(c.cashVariance || 0) : null;
        let status;
        let withSalesman;
        if (c) {
          status = CASHOUT_LABEL[c.status] || c.status;
          withSalesman = c.status === 'APPROVED' ? Math.max(0, -variance) : Math.max(0, toHandOver);
        } else if (!r.van) {
          status = cash ? 'No van - no day cashout' : '';
          withSalesman = Math.max(0, cash);
        } else {
          status = toHandOver || r.approved || r.pending ? (r.day === today ? 'Not submitted yet (today)' : 'Not submitted') : '';
          withSalesman = Math.max(0, toHandOver);
        }
        const remarks = [
          r.pending ? `Expense ${r2(r.pending).toFixed(2)} waiting approval` : '',
          r.rejected ? `Expense ${r2(r.rejected).toFixed(2)} rejected - part of the hand-over` : '',
          variance < 0 ? `Short ${r2(-variance).toFixed(2)}${c.status === 'APPROVED' ? ' - in the salesman ledger' : ''}` : '',
          variance > 0 ? `Excess ${r2(variance).toFixed(2)}` : '',
          !c && !r.van && cash ? 'Cash collected without a van: no cashout records its hand-over' : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return {
          date: startOfDay(r.day, ctx.tz),
          day: r.day,
          salesman: people.get(r.salesman) || '',
          van: vans.get(String(r.van)) || '',
          sales: r2(r.sales),
          unpaid: r2(r.unpaid),
          cash: r2(cash),
          other: r2(r.other),
          approved: r2(r.approved),
          pending: r2(r.pending),
          rejected: r2(r.rejected),
          toHandOver: r2(toHandOver),
          handedOver: handedOver === null ? null : r2(handedOver),
          variance: variance === null ? null : r2(variance),
          withSalesman: r2(withSalesman),
          status,
          remarks,
          attention: Boolean(withSalesman > 0 || r.pending || (variance && variance !== 0) || (c && c.status !== 'APPROVED')),
        };
      })
      .filter((r) => r.sales || r.cash || r.other || r.approved || r.pending || r.rejected || r.handedOver !== null)
      .filter((r) => p.status !== 'ATTENTION' || r.attention)
      .sort((a, b) => a.day.localeCompare(b.day) || a.salesman.localeCompare(b.salesman))
      .map(({ day, attention, ...r }) => r);

    const columns = [
      col('date', 'Date', 'date'),
      col('salesman', 'Salesman'),
      col('van', 'Van'),
      col('sales', 'Sales', 'money'),
      col('unpaid', 'Sold on credit (still due)', 'money'),
      { ...col('cash', 'Cash collected', 'money'), tone: 'in' },
      col('other', nonCashText(ctx.company?.address?.country), 'money'),
      col('approved', 'Expenses from cash - approved', 'money'),
      col('pending', 'Expenses waiting', 'money'),
      col('rejected', 'Expenses rejected', 'money'),
      col('toHandOver', 'To hand over', 'money'),
      col('handedOver', 'Handed over', 'money'),
      col('variance', 'Short (-) / excess (+)', 'money'),
      { ...col('withSalesman', 'Still with salesman', 'money'), tone: 'out' },
      col('status', 'Day cashout'),
      col('remarks', 'Remarks'),
    ];
    const t = totalsOf(out, columns);
    const summary = [
      { label: 'Cash collected', value: t.cash, tone: 'in', cost: false },
      { label: 'Expenses paid from cash', value: r2(t.approved + t.pending), cost: false },
      { label: 'Handed over', value: t.handedOver, strong: true, cost: false },
      { label: 'Still with salesmen', value: t.withSalesman, tone: 'out', cost: false },
    ];
    return finish(columns, out, {
      summary,
      note: `To hand over = cash collected - expenses paid from it (approved or waiting). A rejected expense stays in the hand-over. Still with salesman = to hand over while the cashout is not approved, or the shortfall of an approved one. ${nonCashText(ctx.company?.address?.country)} go straight to the company and are not handed over.`,
    });
  },
};

export const REPORTS = [
  salesRegister,
  salesReturnRegister,
  receiptRegister,
  orderRegister,
  visitRegister,
  purchaseRegister,
  purchaseReturnRegister,
  supplierPaymentRegister,
  grnRegister,
  stockRegister,
  grossProfit,
  profitLoss,
  receivableAgeing,
  payableAgeing,
  stockValuation,
  stockSummary,
  customerBalances,
  supplierBalances,
  slowMoving,
  gstSummary,
  salesmanPerformance,
  salesmanCash,
  salesmanScorecard,
  customerHealth,
  abcAnalysis,
  stockCover,
  customerRfm,
  customerProfitability,
  orderFulfilment,
  cashFlow,
  periodComparison,
  salesMap,
  productGaps,
  schemeEffectiveness,
  targetAchievement,
  customerList,
  productList,
  supplierList,
  lowStockList,
];

export const findReport = (code) => REPORTS.find((r) => r.code === code) || null;

/**
 * Can this user (or role) open this report?
 *  1. the company's plan includes the report's module;
 *  2. the admin's report-wise access list, if the report has one, names the
 *     role - otherwise the role has the report group's permission;
 *  3. always: the permissions for the data the report shows (so ticking a
 *     report for a role never leaks costs or purchase data to it).
 * `can` answers a permission for the user or role being checked.
 */
export const canRun = (report, { can, company, settings, role }) => {
  if (!report) return false;
  if (report.module && company?.featureFlags?.[report.module] === false) return false;
  const listed = settings?.reportAccess?.[report.code];
  const open = Array.isArray(listed) ? role === 'COMPANY_ADMIN' || listed.includes(role) : can(REPORT_GROUPS[report.group].permission);
  return open && (report.requires || []).every((perm) => can(perm));
};

/** The report-data permissions a role is missing for a report (why it cannot be ticked). */
export const missingFor = (report, can) => (report.requires || []).filter((perm) => !can(perm));
