import Invoice from '../models/Invoice.js';
import CreditNote from '../models/CreditNote.js';
import Payment from '../models/Payment.js';
import GoodsReceipt from '../models/GoodsReceipt.js';
import PurchaseBill from '../models/PurchaseBill.js';
import SupplierPayment from '../models/SupplierPayment.js';
import PurchaseReturn from '../models/PurchaseReturn.js';
import StockAdjustment from '../models/StockAdjustment.js';
import StockTransfer from '../models/StockTransfer.js';
import Expense from '../models/Expense.js';
import { isLockedDate, booksClosedError, workingYear, isAfterWorkingYear, yearNotClosedError } from '../services/yearCloseService.js';

/**
 * Closed financial years are read-only.
 *
 * 1. No request may carry a document date inside a closed year (create, or
 *    move a document into it).
 * 2. A posted / issued document dated inside a closed year cannot be edited,
 *    cancelled, bounced or deleted. A draft may still be re-dated forward or
 *    deleted, but not issued / posted while its date is in the closed year.
 *
 * 3. Years go one at a time: while a year with entries is not closed, the
 *    books stay on it - nothing may be dated in a later year, for anyone,
 *    until the admin closes it (Year Closing). A new document sent without
 *    a date counts as dated today.
 *
 * Orders and purchase orders are commitments, not books: pending ones carry
 * into the new year and are invoiced / received with new-year documents, so
 * only their own date is checked (rule 1).
 */

const DOCUMENT_DATES = [
  'orderDate',
  'invoiceDate',
  'creditNoteDate',
  'paymentDate',
  'poDate',
  'grnDate',
  'billDate',
  'returnDate',
  'adjustmentDate',
  'transferDate',
  'expenseDate',
  'countDate',
];

const BOOKED = [
  { base: 'invoices', Model: Invoice, field: 'invoiceDate', readOnly: ['send'] },
  { base: 'credit-notes', Model: CreditNote, field: 'creditNoteDate' },
  { base: 'payments', Model: Payment, field: 'paymentDate' },
  { base: 'goods-receipts', Model: GoodsReceipt, field: 'grnDate' },
  { base: 'purchase-bills', Model: PurchaseBill, field: 'billDate' },
  { base: 'supplier-payments', Model: SupplierPayment, field: 'paymentDate' },
  { base: 'purchase-returns', Model: PurchaseReturn, field: 'returnDate' },
  { base: 'inventory/adjustments', Model: StockAdjustment, field: 'adjustmentDate' },
  { base: 'inventory/transfers', Model: StockTransfer, field: 'transferDate' },
  { base: 'field-force/expenses', Model: Expense, field: 'expenseDate' },
];
/** Actions that put a draft into the books. */
const POSTING = new Set(['issue', 'post', 'receive', 'dispatch', 'approve', 'submit']);

const routeOf = (path) => {
  for (const entry of BOOKED) {
    const m = new RegExp(`^/${entry.base}/([a-f0-9]{24})(?:/([a-z-]+))?/?$`).exec(path);
    if (m) return { ...entry, id: m[1], action: m[2] || '' };
  }
  return null;
};

/** New documents: POST to a list (the server dates them today when no date is sent). */
const CREATES = new RegExp(
  `^/(${['orders', 'invoices', 'credit-notes', 'payments', 'purchase-orders', 'goods-receipts', 'purchase-bills', 'supplier-payments', 'purchase-returns', 'inventory/adjustments', 'inventory/stock-count', 'inventory/transfers', 'field-force/expenses'].join('|')})/?$`
);

/** Is this request blocked by `isBlocked` (a date rule)? */
const blockedBy = async (req, isBlocked, { undatedIsToday = false } = {}) => {
  const company = req.company;
  // 1. dates sent with the request
  const body = req.body || {};
  if (DOCUMENT_DATES.some((f) => body[f] && isBlocked(company, body[f]))) return true;
  if (undatedIsToday && req.method === 'POST' && CREATES.test(req.path) && !DOCUMENT_DATES.some((f) => body[f])) {
    if (isBlocked(company, new Date())) return true;
  }

  // 2. the document being changed
  const route = routeOf(req.path);
  if (!route || route.readOnly?.includes(route.action)) return false;
  const doc = await route.Model.findById(route.id).select(`${route.field} status`).lean();
  if (!doc || !isBlocked(company, doc[route.field])) return false;
  const draft = doc.status === 'DRAFT';
  return !(draft && !POSTING.has(route.action));
};

export const booksLock = async (req, _res, next) => {
  try {
    const company = req.company;
    if (!company || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (company.booksClosedThrough && (await blockedBy(req, isLockedDate))) return next(booksClosedError(company));
    // Books still on an earlier year: nothing may be dated after it.
    const year = await workingYear(company);
    if (year && (await blockedBy(req, (c, d) => isAfterWorkingYear(c, year, d), { undatedIsToday: true }))) return next(yearNotClosedError(year));
    return next();
  } catch (err) {
    return next(err);
  }
};

export default booksLock;
