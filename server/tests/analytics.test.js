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
