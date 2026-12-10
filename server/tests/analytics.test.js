import dayjs from 'dayjs';
import { boot, shutdown, clearDb } from './helpers.js';

/**
 * Analysis reports and dashboard tiles: salesman scorecard (calls, strike
 * rate, coverage, lines per bill), customer health (new / at risk / lost /
 * never), ABC classes, stock cover and reorder, and the tiles' comparison
 * and trend line.
 */

let request;
const PASSWORD = 'Analytics#Pass123';
const state = {};
const as = (token) => ({ Authorization: `Bearer ${token}` });
const get = (url, query = {}, token = state.admin) => request.get(url).query(query).set(as(token));
const post = (url, body, token = state.admin) => request.post(url).set(as(token)).send(body);
let runWithContext;
const inTenant = (fn) => runWithContext({ scope: 'company', companyId: state.companyId }, fn);
const TZ = 'Asia/Kolkata';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const daysAgo = (n) => dayjs().subtract(n, 'day').toDate();
const run = (code, query) => get(`/api/v1/reports/hub/run/${code}`, query);
const rowOf = (res, key, value) => res.body.data.rows.find((r) => r[key] === value);

beforeAll(async () => {
  const { app } = await boot();
  request = (await import('supertest')).default(app);
  const Company = (await import('../src/models/Company.js')).default;
  const Setting = (await import('../src/models/Setting.js')).default;
  const User = (await import('../src/models/User.js')).default;
  ({ runWithContext } = await import('../src/middlewares/tenantContext.js'));
  await clearDb();
  await (await import('../src/services/locationService.js')).seedLocations();

  const company = await Company.create({
    code: 'ANLY01',
    slug: 'anly01',
    businessName: 'Analytics Co',
    status: 'ACTIVE',
    timezone: TZ,
    subscriptionEnd: new Date(Date.now() + 365 * 86400000),
    address: { city: 'Pune', state: 'Maharashtra', country: 'India' },
  });
  state.companyId = String(company._id);
  await inTenant(async () => {
    const settings = await Setting.forCompany(company._id);
    settings.set({ 'invoice.rounding': 'NONE', 'order.approvalThreshold': 0 });
    await settings.save();
    await User.create({ companyId: company._id, name: 'Admin', email: 'admin@anly.test', password: PASSWORD, role: 'COMPANY_ADMIN' });
    state.raviId = String((await User.create({ companyId: company._id, name: 'Ravi', email: 'ravi@anly.test', password: PASSWORD, role: 'SALESMAN', salesType: 'BOTH' }))._id);
  });
  state.admin = (await request.post('/api/auth/login').send({ identifier: 'admin@anly.test', password: PASSWORD })).body.data.accessToken;

  state.wh = (await post('/api/v1/warehouses', { name: 'Main', code: 'MAIN', type: 'MAIN', isDefault: true })).body.data.id;
  const food = (await post('/api/v1/product-categories', { level: 'CLASSIFICATION', name: 'Food' })).body.data;
  const cat = (await post('/api/v1/product-categories', { level: 'CATEGORY', name: 'Snacks', parent: food.id })).body.data;
  const mk = async (name, price, stock) =>
    (await post('/api/v1/products', { name, classificationId: food.id, categoryId: cat.id, unit: 'PCS', gstRate: 0, mrp: price, sellingPrice: price, purchasePrice: price / 2, openingStock: stock, openingWarehouse: state.wh })).body.data.id;
  state.a = await mk('Alpha', 100, 100);
  state.b = await mk('Beta', 15, 12);
  state.c = await mk('Gamma', 5, 50);
  state.d = await mk('Delta', 10, 5);

  const shop = async (name, phone) => (await post('/api/v1/customers', { name, phone, address: { country: 'India', state: 'Maharashtra', city: 'Pune' } })).body.data.id;
  state.c1 = await shop('New Shop', '+91 90000 10001');
  state.c2 = await shop('Slipping Shop', '+91 90000 10002');
  state.c3 = await shop('Lost Shop', '+91 90000 10003');
  state.c4 = await shop('Never Shop', '+91 90000 10004');

  const Invoice = (await import('../src/models/Invoice.js')).default;
  const bill = async (customerId, items, back = 0) => {
    const res = await post('/api/v1/invoices', { customerId, items, issue: true });
    expect(res.status).toBe(201);
    await inTenant(() => Invoice.updateOne({ _id: res.body.data.id }, { $set: { salesman: state.raviId, ...(back ? { invoiceDate: daysAgo(back) } : {}) } }));
    return res.body.data.id;
  };
  // Today: Alpha 1000, Beta 150, Gamma 50 (one van bill, 3 lines).
  await bill(state.c1, [
    { product: state.a, qty: 10 },
    { product: state.b, qty: 10 },
    { product: state.c, qty: 10 },
  ]);
  await bill(state.c2, [{ product: state.a, qty: 1 }], 45);
  await bill(state.c3, [{ product: state.a, qty: 1 }], 100);

  // Ravi's day: marked in, a planned productive call, an unplanned call, a planned shop missed.
  const Visit = (await import('../src/models/Visit.js')).default;
  const Attendance = (await import('../src/models/Attendance.js')).default;
  const { startOfDay } = await import('../src/services/fieldForceService.js');
  const day = startOfDay(today(), TZ);
  await inTenant(async () => {
    await Attendance.create({ user: state.raviId, userName: 'Ravi', day, checkIn: { at: new Date() }, isCheckedIn: true });
    const visit = (no, extra) => Visit.create({ visitNo: no, customerId: state.c1, customerName: 'New Shop', salesman: state.raviId, visitDay: day, ...extra });
    await visit('V-1', { plannedAt: day, status: 'COMPLETED', outcome: 'INVOICED', checkIn: { at: new Date(Date.now() - 20 * 60000) }, checkOut: { at: new Date() } });
    await visit('V-2', { status: 'COMPLETED', outcome: 'NO_ORDER', checkIn: { at: new Date(Date.now() - 10 * 60000) }, checkOut: { at: new Date() } });
    await visit('V-3', { plannedAt: day, status: 'PLANNED' });
  });
});

afterAll(async () => {
  await shutdown();
});

describe('Salesman Scorecard', () => {
  test('calls, strike rate, coverage, bills and lines per bill', async () => {
    const res = await run('salesman-scorecard', { from: today(), to: today() });
    expect(res.status).toBe(200);
    expect(rowOf(res, 'name', 'Ravi')).toMatchObject({
      days: 1,
      planned: 2,
      calls: 2,
      productive: 1,
      strikeRate: 50,
      coverage: 50,
      outlets: 1,
      bills: 1,
      linesPerBill: 3,
      avgBill: 1200,
      booked: 1200,
      invoiced: 1200,
      minutesPerCall: 15,
    });
    // Office staff are not scored.
    expect(rowOf(res, 'name', 'Admin')).toBeUndefined();
  });
});

describe('Customer Health', () => {
  test('new, at risk, lost and never bought', async () => {
    const res = await run('customer-health');
    expect(res.status).toBe(200);
    const health = Object.fromEntries(res.body.data.rows.map((r) => [r.customer, r.health]));
    expect(health).toMatchObject({ 'New Shop': 'New', 'Slipping Shop': 'At risk', 'Lost Shop': 'Lost', 'Never Shop': 'Never bought' });
    expect(rowOf(res, 'customer', 'Slipping Shop').daysSince).toBe(45);
    const needs = await run('customer-health', { status: 'NEEDS' });
    expect(needs.body.data.rows.map((r) => r.customer).sort()).toEqual(['Lost Shop', 'Slipping Shop']);
  });
});

describe('ABC Analysis', () => {
  test('the product that makes 80% is A, then B, then the tail C', async () => {
    const res = await run('abc-analysis', { from: today(), to: today() });
    expect(res.status).toBe(200);
    expect(res.body.data.rows.map((r) => [r.name, r.cls])).toEqual([
      ['Alpha', 'A'],
      ['Beta', 'B'],
      ['Gamma', 'C'],
    ]);
    expect(rowOf(res, 'name', 'Alpha')).toMatchObject({ sales: 1000, share: 83.33, grossProfit: 500, marginPercent: 50 });
  });
});

describe('Stock Cover & Reorder', () => {
  test('days of cover, reorder and status', async () => {
    const res = await run('stock-cover', { days: 30 });
    expect(res.status).toBe(200);
    // Beta: 12 in, 10 sold -> 2 left at 1/3 a day = 6 days: critical, reorder 8.
    expect(rowOf(res, 'name', 'Beta')).toMatchObject({ stock: 2, sold: 10, cover: 6, reorder: 8, coverStatus: 'Critical (under 7 days)' });
    expect(rowOf(res, 'name', 'Delta')).toMatchObject({ stock: 5, sold: 0, coverStatus: 'Not selling' });
    expect(res.body.data.rows[0].name).toBe('Beta'); // what runs out first comes first
    const reorder = await run('stock-cover', { days: 30, status: 'NEEDS' });
    expect(reorder.body.data.rows.map((r) => r.name)).toEqual(['Beta']);
  });
});

describe('Dashboard tiles', () => {
  test('comparison, trend line, outlets billed and customers slipping away', async () => {
    const res = await get('/api/v1/dashboard/widgets');
    expect(res.status).toBe(200);
    const tile = (key) => res.body.data.find((w) => w.key === key)?.data;
    const month = tile('sales-month');
    expect(month.trendLabel).toBe('vs same days last month');
    expect(month.spark.length).toBeGreaterThanOrEqual(2);
    expect(month.spark.at(-1)).toBe(1200);
    expect(tile('sales-today').spark).toHaveLength(14);
    expect(tile('outlets-billed').value).toBe(1);
    expect(tile('customers-at-risk')).toMatchObject({ value: 1, hint: expect.stringMatching(/1 lost/) });
  });
});

describe('Phase 2: RFM, profitability, fill rate, cash flow, comparison, alerts', () => {
  beforeAll(async () => {
    // An order for the shop that never bought: 10 Gamma, billed 4. A second order is cancelled.
    const order = await post('/api/v1/orders', { customerId: state.c4, items: [{ product: state.c, qty: 10 }], submit: true });
    expect(order.status).toBe(201);
    const part = await post('/api/v1/invoices', { orderId: order.body.data.id, items: [{ orderItemId: order.body.data.items[0].id, qty: 4 }], issue: true });
    expect(part.status).toBe(201);
    const second = await post('/api/v1/orders', { customerId: state.c4, items: [{ product: state.c, qty: 1 }], submit: true });
    expect((await post(`/api/v1/orders/${second.body.data.id}/cancel`, { reason: 'Shop closed' })).status).toBe(200);
    // New Shop returns 2 Alpha (200 before tax, cost 100) and pays 500 in cash.
    const list = await get('/api/v1/invoices', { customerId: state.c1, limit: 5 });
    const inv = (await get(`/api/v1/invoices/${list.body.data[0].id}`)).body.data;
    const alpha = inv.items.find((i) => String(i.product?.id || i.product) === state.a);
    const cn = await post('/api/v1/credit-notes', { invoiceId: inv.id, reason: 'SALES_RETURN', items: [{ invoiceItemId: alpha.id, qty: 2 }], issue: true });
    expect(cn.status).toBe(201);
    const pay = await post('/api/v1/payments', { customerId: state.c1, amount: 500, mode: 'CASH', allocations: [{ invoice: inv.id, amount: 500 }], receive: true });
    expect(pay.status).toBe(201);
  });

  test('RFM segments', async () => {
    const res = await run('customer-rfm');
    expect(res.status).toBe(200);
    const seg = Object.fromEntries(res.body.data.rows.map((r) => [r.customer, r.segment]));
    expect(seg).toMatchObject({ 'New Shop': 'Champions', 'Slipping Shop': 'Loyal', 'Lost Shop': 'At risk - big buyers gone quiet', 'Never Shop': 'Promising' });
    expect(rowOf(res, 'customer', 'New Shop').rfm).toBe('5-3-5');
  });

  test('customer profitability after returns, with DSO', async () => {
    const res = await run('customer-profitability', { from: today(), to: today() });
    expect(res.status).toBe(200);
    expect(rowOf(res, 'customer', 'New Shop')).toMatchObject({ sales: 1200, returns: 200, netSales: 1000, cost: 500, grossProfit: 500, marginPercent: 50, due: 500, dso: 0 });
  });

  test('fill rate, conversion and cancellations', async () => {
    const res = await run('order-fulfilment', { from: today(), to: today(), groupBy: 'customer' });
    expect(res.status).toBe(200);
    expect(rowOf(res, 'name', 'Never Shop')).toMatchObject({ orders: 2, dropped: 1, converted: 1, conversion: 100, qty: 10, billedQty: 4, qtyFill: 40, open: 1 });
    expect(res.body.data.note).toMatch(/Shop closed \(1\)/);
  });

  test('cash flow in and out', async () => {
    const res = await run('cash-flow', { from: today(), to: today(), groupBy: 'day' });
    expect(res.status).toBe(200);
    expect(res.body.data.rows).toHaveLength(1);
    expect(res.body.data.rows[0]).toMatchObject({ cashIn: 500, moneyIn: 500, moneyOut: 0, net: 500, running: 500 });
  });

  test('period comparison against last month and last year', async () => {
    const res = await run('period-comparison', { from: today(), to: today() });
    expect(res.status).toBe(200);
    expect(rowOf(res, 'metric', 'Sales (₹, with tax)')).toMatchObject({ current: 1220, previous: 0, vsPrevious: null, lastYear: 0 });
    expect(rowOf(res, 'metric', 'Returns (₹, before tax)').current).toBe(200);
    expect(rowOf(res, 'metric', 'Outlets billed').current).toBe(2);
    expect(rowOf(res, 'metric', 'Collections (₹)').current).toBe(500);
    // Company dates in the note; no earlier figures -> no % (not 0).
    const day = dayjs(today());
    expect(res.body.data.note).toContain(`This period ${day.format('DD MMM YYYY')} - ${day.format('DD MMM YYYY')}`);
    expect(res.body.data.note).toContain(`last month ${day.subtract(1, 'month').format('DD MMM YYYY')}`);
    expect(res.body.data.summary[0].qty).toBeNull();
  });

  test('the alerts panel names what needs attention', async () => {
    const res = await get('/api/v1/dashboard/widgets');
    const alerts = res.body.data.find((w) => w.key === 'alerts');
    expect(alerts.error).toBeUndefined();
    const titles = alerts.data.rows.map((r) => r.title).join(' | ');
    expect(titles).toMatch(/running out/);
    expect(titles).toMatch(/1 big buyer gone quiet/);
  });
});

describe('Phase 3: sales map, gap matrix, schemes, role home', () => {
  beforeAll(async () => {
    const Customer = (await import('../src/models/Customer.js')).default;
    const Route = (await import('../src/models/Route.js')).default;
    const BeatPlan = (await import('../src/models/BeatPlan.js')).default;
    await inTenant(async () => {
      await Customer.updateOne({ _id: state.c1 }, { $set: { 'address.gps': { lat: 18.52, lng: 73.85 } } });
      const route = await Route.create({ name: 'Pune East', code: 'PE' });
      await Customer.updateMany({ _id: { $in: [state.c1, state.c2] } }, { $set: { route: route._id } });
      await BeatPlan.create({ route: route._id, salesman: state.raviId, day: today() });
    });
    state.ravi = (await request.post('/api/auth/login').send({ identifier: 'ravi@anly.test', password: PASSWORD })).body.data.accessToken;
  });

  test('sales map: pins for shops with a location, the table by city', async () => {
    const res = await run('sales-map', { from: today(), to: today() });
    expect(res.status).toBe(200);
    expect(res.body.data.points).toEqual([expect.objectContaining({ name: 'New Shop', lat: 18.52, lng: 73.85, value: 1200, bills: 1 })]);
    expect(rowOf(res, 'city', 'Pune')).toMatchObject({ shops: 4, mapped: 1, billed: 2, notBilled: 2, sales: 1220, coverage: 50 });
    expect(res.body.data.summary.find((t) => t.label === 'No location yet').qty).toBe(3);
    const catalog = await get('/api/v1/reports/hub/catalog');
    expect(catalog.body.data.reports.find((r) => r.code === 'sales-map').view).toBe('map');
  });

  test('gap matrix: what each shop buys of the top products, and what to offer', async () => {
    const res = await run('product-gaps', { from: today(), to: today() });
    expect(res.status).toBe(200);
    const names = res.body.data.columns.slice(6).map((c) => c.label);
    expect(names).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(rowOf(res, 'customer', 'New Shop')).toMatchObject({ bought: 3, gaps: 0, p0: 10, p1: 10, p2: 10 });
    expect(rowOf(res, 'customer', 'Never Shop')).toMatchObject({ bought: 1, gaps: 2, offer: 'Alpha, Beta', p0: null, p2: 4 });
    expect(res.body.data.totals).toMatchObject({ p0: 1, p1: 1, p2: 2 });
  });

  test("salesman home: today's beat and cash in hand", async () => {
    const res = await get('/api/v1/dashboard/widgets', {}, state.ravi);
    expect(res.status).toBe(200);
    const beat = res.body.data.find((w) => w.key === 'my-beat');
    expect(beat.error).toBeUndefined();
    expect(beat.data.headline).toBe('Pune East · 1 of 2 shops visited · 1 billed');
    expect(beat.data.rows.map((r) => [r.title, r.subtitle])).toEqual([
      ['New Shop', 'Billed today'],
      ['Slipping Shop', 'Not visited yet · Pune'],
    ]);
    const cash = res.body.data.find((w) => w.key === 'cash-in-hand');
    expect(cash.error).toBeUndefined();
    expect(cash.data.value).toBe(0);
    // The owner's panels are not on the salesman's home.
    expect(res.body.data.find((w) => w.key === 'alerts' || w.key === 'team-live')).toBeUndefined();
  });

  test("manager home: each salesman's day", async () => {
    const res = await get('/api/v1/dashboard/widgets');
    const team = res.body.data.find((w) => w.key === 'team-live');
    expect(team.error).toBeUndefined();
    expect(team.data.headline).toBe('1 of 1 salesmen marked in today');
    expect(team.data.rows[0]).toMatchObject({ title: 'Ravi', value: 1200, tone: 'success' });
    expect(team.data.rows[0].subtitle).toMatch(/2 calls, 1 productive/);
  });

  test('scheme effectiveness: reach, cost and lift', async () => {
    const scheme = await post('/api/v1/schemes', { name: 'Delta 2+1', type: 'FREE_GOODS', buyQty: 2, freeQty: 1, repeat: true, productScope: 'PRODUCT', products: [state.d], validFrom: today() });
    expect(scheme.status).toBe(201);
    const inv = await post('/api/v1/invoices', { customerId: state.c2, items: [{ product: state.d, qty: 2 }], issue: true });
    expect(inv.status).toBe(201);
    expect(inv.body.data.items.some((i) => i.isFree)).toBe(true);
    const res = await run('scheme-effectiveness', { from: today(), to: today() });
    expect(res.status).toBe(200);
    expect(res.body.data.rows.find((r) => r.scheme.endsWith('Delta 2+1'))).toMatchObject({ type: 'Free goods', days: 1, bills: 1, customers: 1, qty: 2, sales: 20, freeQty: 1, freeGoodsCost: 5, schemeCost: 5, before: 0, during: 20, uplift: null, perRupee: 4 });
  });
});
