import { boot, shutdown, clearDb } from './helpers.js';

/** Reports hub: catalog by role, report figures, export, scoping. */

let request;
const PASSWORD = 'Reports#Pass123';
const state = {};
const as = (token) => ({ Authorization: `Bearer ${token}` });
const get = (url, token = state.admin) => request.get(url).set(as(token));
const post = (url, body, token = state.admin) => request.post(url).set(as(token)).send(body);
let runWithContext;
const inTenant = (fn) => runWithContext({ scope: 'company', companyId: state.companyId }, fn);
const today = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  const { app } = await boot();
  request = (await import('supertest')).default(app);
  const Company = (await import('../src/models/Company.js')).default;
  const Setting = (await import('../src/models/Setting.js')).default;
  const User = (await import('../src/models/User.js')).default;
  const Warehouse = (await import('../src/models/Warehouse.js')).default;
  ({ runWithContext } = await import('../src/middlewares/tenantContext.js'));
  await clearDb();
  await (await import('../src/services/locationService.js')).seedLocations();

  const company = await Company.create({
    code: 'REPH01',
    slug: 'reph01',
    businessName: 'Reports Co',
    status: 'ACTIVE',
    subscriptionEnd: new Date(Date.now() + 365 * 86400000),
    address: { city: 'Pune', state: 'Maharashtra', country: 'India' },
  });
  state.companyId = String(company._id);
  await inTenant(async () => {
    const settings = await Setting.forCompany(company._id);
    const wh = await Warehouse.create({ name: 'Main', code: 'MAIN', isDefault: true });
    settings.set({ 'inventory.defaultWarehouse': wh._id, 'invoice.rounding': 'NONE', 'order.approvalThreshold': 0 });
    await settings.save();
    state.warehouseId = String(wh._id);
    await User.create({ companyId: company._id, name: 'Admin', email: 'admin@reph.test', password: PASSWORD, role: 'COMPANY_ADMIN' });
    await User.create({ companyId: company._id, name: 'Wally', email: 'wh@reph.test', password: PASSWORD, role: 'WAREHOUSE' });
    await User.create({ companyId: company._id, name: 'Sam', email: 'sam@reph.test', password: PASSWORD, role: 'SALESMAN' });
  });
  const login = async (email) => (await request.post('/api/auth/login').send({ identifier: email, password: PASSWORD })).body.data.accessToken;
  state.admin = await login('admin@reph.test');
  state.wh = await login('wh@reph.test');
  state.sam = await login('sam@reph.test');

  const food = await post('/api/v1/product-categories', { level: 'CLASSIFICATION', name: 'Food' });
  const snacks = await post('/api/v1/product-categories', { level: 'CATEGORY', name: 'Snacks', parent: food.body.data.id });
  const product = await post('/api/v1/products', {
    name: 'Cookies 100g',
    classificationId: food.body.data.id,
    categoryId: snacks.body.data.id,
    unit: 'PCS',
    hsnCode: '1905',
    gstRate: 18,
    mrp: 200,
    sellingPrice: 150,
    openingStock: 0,
  });
  state.productId = product.body.data.id;
  const supplier = await post('/api/v1/suppliers', { name: 'Cookie Mills', phone: '+91 90000 66666', address: { country: 'India', state: 'Maharashtra', city: 'Pune' } });
  state.supplierId = supplier.body.data.id;
  const customer = await post('/api/v1/customers', { name: 'Corner Shop', phone: '+91 90000 77777', address: { country: 'India', state: 'Maharashtra', city: 'Pune' } });
  state.customerId = customer.body.data.id;

  // Buy 10 @ 100, bill it; sell 5 @ 150.
  const grn = await post('/api/v1/goods-receipts', {
    supplierId: state.supplierId,
    warehouse: state.warehouseId,
    post: true,
    items: [{ product: state.productId, receivedQty: 10, unitCost: 100 }],
  });
  expect(grn.status).toBe(201);
  const bill = await post('/api/v1/purchase-bills', { supplierId: state.supplierId, supplierInvoiceNo: 'CM-1', supplierInvoiceDate: today, grnIds: [grn.body.data.id] });
  expect(bill.status).toBe(201);
  const inv = await post('/api/v1/invoices', { customerId: state.customerId, items: [{ product: state.productId, qty: 5 }], issue: true });
  expect(inv.status).toBe(201);
});

afterAll(async () => {
  await shutdown();
});

describe('Catalog', () => {
  test('admin sees all three groups', async () => {
    const res = await get('/api/v1/reports/hub/catalog');
    expect(res.status).toBe(200);
    const codes = res.body.data.reports.map((r) => r.code);
    expect(codes).toEqual(expect.arrayContaining(['sales-register', 'purchase-register', 'gross-profit', 'gst-summary', 'customer-list']));
    expect(res.body.data.groups.map((g) => g.key)).toEqual(['REGISTER', 'MIS', 'LISTING']);
  });

  test('warehouse gets stock registers and listings, not sales money or MIS', async () => {
    const res = await get('/api/v1/reports/hub/catalog', state.wh);
    const codes = res.body.data.reports.map((r) => r.code);
    expect(codes).toEqual(expect.arrayContaining(['grn-register', 'stock-register', 'low-stock-list']));
    expect(codes).not.toContain('gross-profit');
    expect(codes).not.toContain('purchase-register'); // no bills.view
    expect((await get('/api/v1/reports/hub/run/gross-profit', state.wh)).status).toBe(403);
  });

  test('a salesman has no reports by default', async () => {
    const res = await get('/api/v1/reports/hub/catalog', state.sam);
    expect(res.status).toBe(200);
    expect(res.body.data.reports).toHaveLength(0);
    expect((await get('/api/v1/reports/hub/run/sales-register', state.sam)).status).toBe(403);
  });
});

describe('Figures', () => {
  test('sales register lists the invoice with GST split', async () => {
    const res = await get('/api/v1/reports/hub/run/sales-register');
    expect(res.status).toBe(200);
    expect(res.body.data.rows).toHaveLength(1);
    expect(res.body.data.rows[0]).toMatchObject({ taxable: 750, cgst: 67.5, sgst: 67.5, igst: 0, total: 885 });
    expect(res.body.data.totals.total).toBe(885);
  });

  test('gross profit = sales - cost of goods at average cost', async () => {
    const res = await get('/api/v1/reports/hub/run/gross-profit?groupBy=product');
    expect(res.status).toBe(200);
    expect(res.body.data.rows[0]).toMatchObject({ name: 'Cookies 100g', qty: 5, sales: 750, cost: 500, grossProfit: 250, marginPercent: 33.33 });
  });

  test('GST summary nets output against input tax', async () => {
    const res = await get('/api/v1/reports/hub/run/gst-summary');
    expect(res.body.data.rows[0]).toMatchObject({ outTax: 135, inTaxable: 1000, inTax: 180, net: -45 });
    expect(res.body.data.note).toContain('GSTR-1');
  });

  test('the tax summary of a Kenyan company never mentions the Indian GST portal', async () => {
    const Company = (await import('../src/models/Company.js')).default;
    const Setting = (await import('../src/models/Setting.js')).default;
    const move = async (country, taxLabel) => {
      await Company.updateOne({ _id: state.companyId }, { $set: { 'address.country': country } });
      await inTenant(() => Setting.updateOne({}, { $set: { 'tax.taxLabel': taxLabel } }));
    };
    await move('Kenya', 'VAT');
    try {
      const { note } = (await get('/api/v1/reports/hub/run/gst-summary')).body.data;
      expect(note).toContain('tax return');
      expect(note).not.toMatch(/GST/);
    } finally {
      await move('India', 'GST');
    }
  });

  test('purchase register and stock valuation agree with the purchase', async () => {
    const pr = await get('/api/v1/reports/hub/run/purchase-register');
    expect(pr.body.data.rows[0]).toMatchObject({ supplierInvoiceNo: 'CM-1', taxable: 1000, total: 1180 });
    const sv = await get('/api/v1/reports/hub/run/stock-valuation');
    expect(sv.body.data.rows[0]).toMatchObject({ qty: 5, avgCost: 100, value: 500 });
  });

  test('ageing lists what is owed both ways', async () => {
    const ar = await get('/api/v1/reports/hub/run/receivable-ageing');
    expect(ar.body.data.totals.total).toBe(885);
    const ap = await get('/api/v1/reports/hub/run/payable-ageing');
    expect(ap.body.data.totals.total).toBe(1180);
  });

  test('exports an Excel file', async () => {
    const res = await get('/api/v1/reports/hub/run/sales-register/export');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/spreadsheetml/);
  });

  test('visit register: times, place, outcome, productivity and the Show filter', async () => {
    const Visit = (await import('../src/models/Visit.js')).default;
    const User = (await import('../src/models/User.js')).default;
    const sam = await inTenant(() => User.findOne({ email: 'sam@reph.test' }).lean());
    const at = (h, m) => new Date(`${today}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`);
    const base = { visitDay: at(0, 0), customerId: state.customerId, customerName: 'Corner Shop', salesman: sam._id, salesmanName: 'Sam' };
    await inTenant(() =>
      Visit.create([
        {
          ...base,
          visitNo: 'VIS-1',
          status: 'COMPLETED',
          outcome: 'ORDER_TAKEN',
          orderValue: 500,
          checkIn: { at: at(10, 0), location: { lat: 18.52, lng: 73.85 } },
          checkOut: { at: at(10, 20) },
          checkInDistanceM: 12,
        },
        {
          ...base,
          visitNo: 'VIS-2',
          status: 'COMPLETED',
          outcome: 'NO_ORDER',
          noOrderReason: 'SHOP_CLOSED',
          outsideGeofence: true,
          checkIn: { at: at(11, 0) },
          checkOut: { at: at(11, 10) },
          checkInDistanceM: 900,
        },
        { ...base, visitNo: 'VIS-3', status: 'PLANNED' },
      ])
    );

    const res = await get('/api/v1/reports/hub/run/visit-register');
    expect(res.status).toBe(200);
    const { rows, columns, summary } = res.body.data;
    expect(rows.map((r) => r.docNo)).toEqual(['VIS-1', 'VIS-2']); // planned-only stops are not visits
    expect(rows[0]).toMatchObject({ checkIn: '10:00', checkOut: '10:20', stay: 20, away: 12, location: '18.52,73.85', orderValue: 500, outcome: 'Order taken' });
    expect(rows[1]).toMatchObject({ outcome: 'No order (away)', reason: 'Shop closed' });
    expect(columns.find((c) => c.key === 'location').type).toBe('location');
    expect(summary.find((s) => s.label.startsWith('Productive'))).toMatchObject({ label: 'Productive (50%)', qty: 1 });

    const show = async (status) => (await get(`/api/v1/reports/hub/run/visit-register?status=${status}`)).body.data.rows.map((r) => r.docNo);
    expect(await show('MISSED')).toEqual(['VIS-3']);
    expect(await show('AWAY')).toEqual(['VIS-2']);
    expect(await show('PRODUCTIVE')).toEqual(['VIS-1']);

    const xlsx = await get('/api/v1/reports/hub/run/visit-register/export');
    expect(xlsx.status).toBe(200);
  });
});

describe('Report-wise access', () => {
  const put = (access) => request.put('/api/v1/reports/hub/access').set(as(state.admin)).send({ access });

  test('the admin can give one report to a role - with that role’s own data only', async () => {
    const saved = await put({ 'sales-register': ['SALESMAN', 'MANAGER', 'ACCOUNTANT'] });
    expect(saved.status).toBe(200);
    expect(saved.body.data.reports.find((r) => r.code === 'sales-register').roles.SALESMAN.allowed).toBe(true);

    const codes = (await get('/api/v1/reports/hub/catalog', state.sam)).body.data.reports.map((r) => r.code);
    expect(codes).toEqual(['sales-register']);
    const run = await get('/api/v1/reports/hub/run/sales-register', state.sam);
    expect(run.status).toBe(200);
    expect(run.body.data.rows).toHaveLength(0); // the invoice is not Sam's

    const me = await get('/api/v1/auth/me', state.sam);
    expect(me.body.data.permissions['reports.hub.view']).toContain('SALESMAN');
  });

  test('ticking a report never gives a role the data it may not see', async () => {
    await put({ 'gross-profit': ['SALESMAN'] });
    const view = (await get('/api/v1/reports/hub/access')).body.data;
    const gp = view.reports.find((r) => r.code === 'gross-profit');
    expect(gp.roles.SALESMAN.allowed).toBe(false);
    expect(gp.roles.SALESMAN.missing).toEqual(expect.arrayContaining(['products.cost.view']));
    expect((await get('/api/v1/reports/hub/run/gross-profit', state.sam)).status).toBe(403);
  });

  test('a report can be taken away from a role that has its group', async () => {
    await put({ 'grn-register': [] });
    const codes = (await get('/api/v1/reports/hub/catalog', state.wh)).body.data.reports.map((r) => r.code);
    expect(codes).not.toContain('grn-register');
    expect(codes).toContain('stock-register');
    expect((await get('/api/v1/reports/hub/run/grn-register')).status).toBe(200); // admin always
  });

  test('only an admin manages access, and reset brings back the defaults', async () => {
    expect((await request.put('/api/v1/reports/hub/access').set(as(state.wh)).send({ access: {} })).status).toBe(403);
    const reset = await request.post('/api/v1/reports/hub/access/reset').set(as(state.admin)).send({});
    expect(reset.status).toBe(200);
    expect((await get('/api/v1/reports/hub/catalog', state.sam)).body.data.reports).toHaveLength(0);
    const codes = (await get('/api/v1/reports/hub/catalog', state.wh)).body.data.reports.map((r) => r.code);
    expect(codes).toContain('grn-register');
  });
});

describe('Dashboard widgets', () => {
  const keys = async (token) => (await get('/api/v1/dashboard/widgets', token)).body.data.map((w) => w.key);

  test('the owner gets the business pulse with real numbers', async () => {
    const res = await get('/api/v1/dashboard/widgets');
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.data.map((w) => [w.key, w]));
    expect(by['sales-month'].data.value).toBe(885);
    expect(by['gross-profit-month'].data.value).toBe(250);
    expect(by['payables'].data.value).toBe(1180);
    expect(by['sales-trend'].data.points).toHaveLength(30);
    expect(by['top-products'].data.rows[0]).toMatchObject({ title: 'Cookies 100g', value: 750 });
  });

  test('each role gets its own set', async () => {
    const wh = await keys(state.wh);
    expect(wh).toEqual(expect.arrayContaining(['low-stock', 'dispatch-pending', 'van-requests']));
    expect(wh).not.toContain('sales-month');
    expect(wh).not.toContain('gross-profit-month');

    const sam = await get('/api/v1/dashboard/widgets', state.sam);
    const samKeys = sam.body.data.map((w) => w.key);
    expect(samKeys).not.toContain('gross-profit-month');
    expect(samKeys).not.toContain('stock-value');
    const month = sam.body.data.find((w) => w.key === 'sales-month');
    if (month) expect(month.data.value).toBe(0); // the invoice is not Sam's
  });

  test('the admin decides who sees which widget; costs never leak', async () => {
    const put = (access) => request.put('/api/v1/dashboard/widgets/access').set(as(state.admin)).send({ access });
    expect((await put({ 'salesman-leaderboard': ['WAREHOUSE', 'COMPANY_ADMIN'], 'gross-profit-month': ['WAREHOUSE'], 'sales-month': ['WAREHOUSE'] })).status).toBe(200);
    const wh = await keys(state.wh);
    expect(wh).toContain('salesman-leaderboard');
    expect(wh).not.toContain('sales-month'); // no invoices.view: ticking cannot open it
    expect(wh).not.toContain('gross-profit-month'); // warehouse cannot see costs
    expect(await keys()).not.toContain('gross-profit-month'); // admin took it off their own dashboard

    const view = (await get('/api/v1/dashboard/widgets/access')).body.data;
    const gp = view.reports.find((r) => r.code === 'gross-profit-month').roles.WAREHOUSE;
    expect(gp.allowed).toBe(false);
    expect(gp.missing).toContain('invoices.view');
    expect((await request.put('/api/v1/dashboard/widgets/access').set(as(state.wh)).send({ access: {} })).status).toBe(403);

    await request.post('/api/v1/dashboard/widgets/access/reset').set(as(state.admin)).send({});
    expect(await keys(state.wh)).not.toContain('salesman-leaderboard');
    expect(await keys()).toContain('gross-profit-month');
  });
});

describe('Purchase module', () => {
  test('a company without Purchase gets no purchase screens or reports, and cannot switch it on itself', async () => {
    const Company = (await import('../src/models/Company.js')).default;
    await Company.updateOne({ _id: state.companyId }, { $set: { 'featureFlags.purchase': false } });

    const codes = (await get('/api/v1/reports/hub/catalog')).body.data.reports.map((r) => r.code);
    expect(codes).not.toContain('purchase-register');
    expect(codes).not.toContain('payable-ageing');
    expect(codes).toEqual(expect.arrayContaining(['sales-register', 'stock-valuation', 'stock-register']));
    expect((await get('/api/v1/reports/hub/run/purchase-register')).status).toBe(403);

    const bills = await get('/api/v1/purchase-bills');
    expect(bills.status).toBe(403);
    expect(bills.body.code).toBe('MODULE_DISABLED');
    expect((await get('/api/v1/purchase-orders')).status).toBe(403);
    expect((await get('/api/v1/goods-receipts')).status).toBe(403);

    // The company's own settings cannot turn it back on.
    await request.patch('/api/v1/settings').set(as(state.admin)).send({ featureFlags: { purchase: true } });
    expect((await Company.findById(state.companyId).lean()).featureFlags.purchase).toBe(false);
    expect((await get('/api/v1/purchase-bills')).status).toBe(403);

    await Company.updateOne({ _id: state.companyId }, { $set: { 'featureFlags.purchase': true } });
    expect((await get('/api/v1/purchase-bills')).status).toBe(200);
  });
});
