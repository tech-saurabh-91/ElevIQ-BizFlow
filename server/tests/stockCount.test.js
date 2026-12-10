import dayjs from 'dayjs';
import { boot, shutdown, clearDb } from './helpers.js';

/**
 * Physical stock count: a sheet of every product with what the books held at
 * the end of the count day; posting compares again on the server, adjusts
 * only the differences (dated on the count day, so the stock movement lands
 * on that day), and keeps the whole sheet. A count with no difference is
 * still recorded.
 */

let request;
const PASSWORD = 'Count#Pass12345';
const as = (token) => ({ Authorization: `Bearer ${token}` });
const s = {};
// Days are the company's days (India), not the test machine's: they differ for part of the day.
const TZ = 'Asia/Kolkata';
const keyOf = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(date));
const day = (n) => dayjs(keyOf(Date.now())).add(n, 'day').format('YYYY-MM-DD');

beforeAll(async () => {
  const { app } = await boot();
  request = (await import('supertest')).default(app);
  await clearDb();
  await (await import('../src/services/locationService.js')).seedLocations();
  const Company = (await import('../src/models/Company.js')).default;
  const User = (await import('../src/models/User.js')).default;
  const { runWithContext } = await import('../src/middlewares/tenantContext.js');
  const company = await Company.create({
    code: 'CNT',
    slug: 'cnt',
    businessName: 'Count Co',
    status: 'ACTIVE',
    timezone: 'Asia/Kolkata',
    subscriptionEnd: new Date(Date.now() + 365 * 86400000),
    address: { city: 'Pune', state: 'Maharashtra', country: 'India' },
  });
  await runWithContext({ scope: 'company', companyId: String(company._id) }, () =>
    User.create({ companyId: company._id, name: 'Admin', email: 'admin@cnt.test', password: PASSWORD, role: 'COMPANY_ADMIN' })
  );
  s.token = (await request.post('/api/auth/login').send({ identifier: 'admin@cnt.test', password: PASSWORD })).body.data.accessToken;
  const api = (url, body) => request.post(`/api/v1${url}`).set(as(s.token)).send(body);
  const food = (await api('/product-categories', { level: 'CLASSIFICATION', name: 'Food' })).body.data;
  const cat = (await api('/product-categories', { level: 'CATEGORY', name: 'Snacks', parent: food.id })).body.data;
  s.wh = (await api('/warehouses', { name: 'Main', code: 'MAIN', type: 'MAIN', isDefault: true })).body.data;
  s.wh2 = (await api('/warehouses', { name: 'Branch', code: 'BR', type: 'MAIN' })).body.data;
  const mk = (name, stock) => api('/products', { name, classificationId: food.id, categoryId: cat.id, unit: 'PCS', gstRate: 0, mrp: 20, sellingPrice: 18, purchasePrice: 10, openingStock: stock, openingWarehouse: s.wh.id });
  s.biscuit = (await mk('Biscuit', 100)).body.data;
  s.chips = (await mk('Chips', 40)).body.data;
});

afterAll(async () => {
  await shutdown();
});

const get = (url, query) => request.get(`/api/v1${url}`).query(query).set(as(s.token));
const post = (url, body) => request.post(`/api/v1${url}`).set(as(s.token)).send(body);

describe('Stock count', () => {
  test('the sheet lists every product with the books on the count day', async () => {
    const res = await get('/inventory/stock-count', { warehouse: s.wh.id, date: day(0) });
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.data.rows.map((r) => [r.name, r.systemQty]));
    expect(byName).toMatchObject({ Biscuit: 100, Chips: 40 });
    expect(JSON.stringify(res.body.data)).not.toMatch(/cost/i);
  });

  test('a future count date is refused', async () => {
    expect((await get('/inventory/stock-count', { warehouse: s.wh.id, date: day(2) })).status).toBe(400);
  });

  test('the books are taken as of the count day: yesterday, before today’s opening stock, held nothing', async () => {
    const res = await get('/inventory/stock-count', { warehouse: s.wh.id, date: day(-1) });
    expect(res.body.data.rows.find((r) => r.name === 'Biscuit').systemQty).toBe(0);
  });

  test('posting adjusts only the differences and keeps the sheet', async () => {
    const res = await post('/inventory/stock-count', {
      warehouse: s.wh.id,
      countDate: day(0),
      counts: [
        { product: s.biscuit.id, counted: 95 },
        { product: s.chips.id, counted: 40 },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'POSTED', reason: 'COUNT', isCount: true });
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0]).toMatchObject({ qty: -5 });
    expect(res.body.data.countSheet).toHaveLength(2);

    // The books now say 95.
    const sheet = await get('/inventory/stock-count', { warehouse: s.wh.id, date: day(0) });
    expect(sheet.body.data.rows.find((r) => r.name === 'Biscuit').systemQty).toBe(95);
  });

  test('a count that matches the books is still recorded', async () => {
    const res = await post('/inventory/stock-count', { warehouse: s.wh2.id, countDate: day(0), counts: [{ product: s.biscuit.id, counted: 0 }] });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'POSTED', isCount: true });
    expect(res.body.data.items).toHaveLength(0);
    expect(res.body.message).toMatch(/matches the books/);
  });

  test('a document dated on an earlier day moves stock on that day (a late year-end entry stays in its year)', async () => {
    const res = await post('/inventory/adjustments', { warehouse: s.wh.id, reason: 'DAMAGE', adjustmentDate: day(-1), post: true, items: [{ product: s.chips.id, qty: -2 }] });
    expect(res.status).toBe(201);
    const StockMovement = (await import('../src/models/StockMovement.js')).default;
    const mv = await StockMovement.findOne({ refId: res.body.data.id }).skipTenant().lean();
    expect(keyOf(mv.movedAt) <= day(-1)).toBe(true);
    // Today's document still moves now.
    const today = await post('/inventory/adjustments', { warehouse: s.wh.id, reason: 'DAMAGE', adjustmentDate: day(0), post: true, items: [{ product: s.chips.id, qty: -1 }] });
    const mv2 = await StockMovement.findOne({ refId: today.body.data.id }).skipTenant().lean();
    expect(Date.now() - new Date(mv2.movedAt).getTime()).toBeLessThan(60_000);
  });

  test('nothing counted is refused', async () => {
    const res = await post('/inventory/stock-count', { warehouse: s.wh.id, countDate: day(0), counts: [{ product: s.biscuit.id, counted: '' }] });
    expect(res.status).toBe(400);
  });
});
