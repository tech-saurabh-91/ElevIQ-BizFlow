import { Router } from 'express';
import companyAuthRoutes from './auth.js';
import customerRoutes from './customers.js';
import productRoutes from './products.js';
import supplierRoutes from './suppliers.js';
import ledgerRoutes from './ledgers.js';
import warehouseRoutes from './warehouses.js';
import routeRoutes from './routes.js';
import priceListRoutes from './priceLists.js';
import { discountRoutes, schemeRoutes, pricingRoutes } from './pricing.js';
import orderRoutes from './orders.js';
import invoiceRoutes from './invoices.js';
import creditNoteRoutes from './creditNotes.js';
import paymentRoutes from './payments.js';
import inventoryRoutes from './inventory.js';
import { purchaseOrders, goodsReceipts } from './purchases.js';
import { bills as purchaseBills, payments as supplierPayments, returns as purchaseReturns } from './supplierAccounts.js';
import { attendance, visits, expenses, targets } from './fieldForce.js';
import reportRoutes from './reports.js';
import notificationRoutes from './notifications.js';
import userRoutes from './users.js';
import accessProfileRoutes from './accessProfiles.js';
import settingsRoutes from './settings.js';
import auditLogRoutes from './auditLogs.js';
import lookupRoutes from './lookups.js';
import vanRoutes from './vans.js';
import stockRequestRoutes from './stockRequests.js';
import beatPlanRoutes from './beatPlans.js';
import { units as unitRoutes, categories as categoryRoutes } from './catalog.js';
import * as dashboardController from '../../controllers/company/dashboardController.js';
import * as widgetsController from '../../controllers/company/dashboardWidgetsController.js';
import { z } from 'zod';
import { authorize } from '../../middlewares/rbac.js';
import { validate } from '../../middlewares/validate.js';
import { COMPANY_ROLE_LIST } from '../../config/constants.js';
import { authenticate } from '../../middlewares/auth.js';
import { AppError } from '../../utils/errors.js';
import { booksLock } from '../../middlewares/booksLock.js';
import financialYearRoutes from './financialYears.js';
import printControlRoutes from './printControl.js';
import { requireCompanyScope } from '../../middlewares/rbac.js';
import { tenant } from '../../middlewares/tenant.js';
import { hideCostsUnlessAllowed } from '../../middlewares/costVisibility.js';
import { requireModule } from '../../middlewares/modules.js';
import { requireFieldDay, requireVisitForSale } from '../../services/fieldDayService.js';
import { localeForCountry } from '../../services/locationService.js';
import { getContext } from '../../middlewares/tenantContext.js';

/**
 * Company workspace API root: /api/v1/*
 * Requires a company-scope session; tenant middleware injects companyId
 * from the verified JWT into every downstream query.
 */
const router = Router();

// Session/profile (does its own auth so /auth/me works right after login)
router.use('/auth', companyAuthRoutes);

// Everything else requires an authenticated company session + tenant scope
router.use(authenticate, requireCompanyScope, tenant, hideCostsUnlessAllowed);

// Numbers the server writes (dashboard hints, PDFs) follow the company's country.
router.use(async (req, res, next) => {
  try {
    req.locale = await localeForCountry(req.company?.address?.country);
    const ctx = getContext();
    if (ctx) ctx.locale = req.locale;
    next();
  } catch (err) {
    next(err);
  }
});

// A first / admin-set password is known to someone else: until the user picks
// their own (POST /api/auth/change-password), nothing can be changed.
router.use((req, res, next) => {
  if (!req.user?.mustChangePassword || req.isImpersonating || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  return next(
    new AppError('Change your password to continue', { status: 403, code: 'PASSWORD_CHANGE_REQUIRED' })
  );
});

// Closed financial years are read-only (see middlewares/booksLock.js).
router.use(booksLock);

router.get('/ping', (req, res) => {
  res.json({
    success: true,
    message: 'Company API OK',
    data: { user: req.user, companyId: req.companyId },
  });
});

// ---- Workspace dashboard ---------------------------------------------------
router.get('/dashboard/summary', dashboardController.summary);
// Role-based widgets, and the admin's widget-by-role control.
router.get('/dashboard/widgets', widgetsController.myWidgets);
router.get('/dashboard/widgets/access', authorize('settings.update'), widgetsController.getAccess);
router.put(
  '/dashboard/widgets/access',
  authorize('settings.update'),
  validate({ body: z.object({ access: z.record(z.array(z.enum(COMPANY_ROLE_LIST)).nullable()) }) }),
  widgetsController.saveAccess
);
router.post('/dashboard/widgets/access/reset', authorize('settings.update'), widgetsController.resetAccess);

// ---- Phase 3: workspace masters -------------------------------------------
// A salesman books nothing outside an open working day (attendance marked
// in, earlier days marked out and van cashouts approved).
router.use(
  ['/orders', '/invoices', '/credit-notes', '/payments', '/stock-requests', '/beat-plans', '/field-force/visits'],
  requireFieldDay
);
// ...and books a sale only while checked in at that shop.
router.post(['/orders', '/invoices', '/credit-notes', '/payments'], requireVisitForSale);

router.use('/customers', customerRoutes);
router.use('/products', productRoutes);
router.use('/units', unitRoutes);
router.use('/product-categories', categoryRoutes);
router.use('/suppliers', supplierRoutes);
router.use('/ledgers', ledgerRoutes);
router.use('/warehouses', warehouseRoutes);
router.use('/routes', routeRoutes);
router.use('/price-lists', priceListRoutes);
router.use('/discounts', discountRoutes);
router.use('/schemes', schemeRoutes);
router.use('/pricing', pricingRoutes);
router.use('/users', userRoutes);
router.use('/access-profiles', accessProfileRoutes);
router.use('/settings', settingsRoutes);
router.use('/audit-logs', auditLogRoutes);
router.use('/financial-years', financialYearRoutes);
router.use('/print-control', printControlRoutes);
router.use('/lookups', lookupRoutes);

// ---- Phase 4: order booking ------------------------------------------------
router.use('/orders', orderRoutes);

// ---- Phase 5: invoices & credit notes -------------------------------------
router.use('/invoices', invoiceRoutes);
router.use('/credit-notes', creditNoteRoutes);

// ---- Phase 6: payments & collections ---------------------------------------
router.use('/payments', paymentRoutes);

// ---- Phase 7: inventory + field force --------------------------------------
router.use('/inventory', inventoryRoutes);
router.use('/vans', vanRoutes);
router.use('/stock-requests', stockRequestRoutes);
router.use('/beat-plans', beatPlanRoutes);
// Purchase module (platform switches it per company).
const purchase = requireModule('purchase');
router.use('/purchase-orders', purchase, purchaseOrders);
router.use('/goods-receipts', purchase, goodsReceipts);
router.use('/purchase-bills', purchase, purchaseBills);
router.use('/supplier-payments', purchase, supplierPayments);
router.use('/purchase-returns', purchase, purchaseReturns);
router.use('/field-force/attendance', attendance);
router.use('/field-force/visits', visits);
router.use('/field-force/expenses', expenses);
router.use('/field-force/targets', targets);

// ---- Phase 8: reports + notifications --------------------------------------
router.use('/reports', reportRoutes);
router.use('/notifications', notificationRoutes);

export default router;
