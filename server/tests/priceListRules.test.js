import { boot, shutdown, clearDb } from './helpers.js';

/**
 * Price lists price one way (a discount off the selling price, or a fixed
 * price), fixed once saved, and nothing is sold below cost - by a list, a
 * rule or a hand-typed price - unless the product may be sold below cost.
 * The cost is never shown in the message.
 */

let request;
const PASSWORD = 'PriceList#Pass123';
const as = (token) => ({ Authorization: `Bearer ${token}` });
const s = {};
let api;

beforeAll(async () => {
  const { app } = await boot();
  request = (await import('supertest')).default(app);
  await clearDb();
  await (await import('../src/services/locationService.js')).seedLocations();
  const Company = (await import('../src/models/Company.js')).default;
  const User = (await import('../src/models/User.js')).default;
  const Setting = (await import('../src/models/Setting.js')).default;
  const { runWithContext } = await import('../src/middlewares/tenantContext.js');
  const company = await Company.create({
    code: 'PLR',
    slug: 'plr',
    businessName: 'Price Rules Co',
    status: 'ACTIVE',
    timezone: 'Asia/Kolkata',
    subscriptionEnd: new Date(Date.now() + 365 * 86400000),
    address: { city: 'Pune', state: 'Maharashtra', country: 'India' },
  });
  await runWithContext({ scope: 'company', companyId: String(company._id) }, async () => {
    const settings = await Setting.forCompany(company._id);
    settings.set({ 'order.approvalThreshold': 0, 'invoice.rounding': 'NONE' });
    await settings.save();
    await User.create({ companyId: company._id, name: 'Admin', email: 'admin@plr.test', password: PASSWORD, role: 'COMPANY_ADMIN' });
  });
  const token = (await request.post('/api/auth/login').send({ identifier: 'admin@plr.test', password: PASSWORD })).body.data.accessToken;
  api = {
    post: (url, body) => request.post(`/api/v1${url}`).set(as(token)).send(body),
    patch: (url, body) => request.patch(`/api/v1${url}`).set(as(token)).send(body),
  };
  const food = (await api.post('/product-categories', { level: 'CLASSIFICATION', name: 'Food' })).body.data;
  const cat = (await api.post('/product-categories', { level: 'CATEGORY', name: 'Snacks', parent: food.id })).body.data;
  const wh = (await api.post('/warehouses', { name: 'Main', code: 'MAIN', type: 'MAIN', isDefault: true })).body.data;
  const product = (extra) =>
    api.post('/products', { classificationId: food.id, categoryId: cat.id, unit: 'PCS', gstRate: 0, mrp: 20, sellingPrice: 18, purchasePrice: 15, openingStock: 100, openingWarehouse: wh.id, ...extra });
  s.biscuit = (await product({ name: 'Biscuit' })).body.data;
  s.clearance = (await product({ name: 'Old Stock Chips', allowBelowCost: true })).body.data;
  expect(s.clearance.allowBelowCost).toBe(true);
});

afterAll(async () => {
  await shutdown();
});

describe('Price list modes', () => {
  test('a new list must say how it prices', async () => {
    const res = await api.post('/price-lists', { name: 'No mode', items: [{ product: s.biscuit.id, price: 17 }] });
    expect([400, 422]).toContain(res.status);
    expect(JSON.stringify(res.body)).toMatch(/discount based or price based/);
  });

  test('discount based: a % off the selling price, any price sent is dropped', async () => {
    const res = await api.post('/price-lists', { name: 'Wholesale', pricingMode: 'DISCOUNT', items: [{ product: s.biscuit.id, discountPercent: 10, price: 5 }] });
    expect(res.status).toBe(201);
    expect(res.body.data.items[0]).toMatchObject({ price: 0, discountPercent: 10 });
    s.discountList = res.body.data;
  });

  test('price based: a fixed price, any discount sent is dropped', async () => {
    const res = await api.post('/price-lists', { name: 'Fixed', pricingMode: 'PRICE', items: [{ product: s.biscuit.id, price: 16, discountPercent: 10 }] });
    expect(res.status).toBe(201);
    expect(res.body.data.items[0]).toMatchObject({ price: 16, discountPercent: 0 });
    s.priceList = res.body.data;
  });

  test('the mode cannot be switched once saved', async () => {
    const res = await api.patch(`/price-lists/${s.discountList.id}`, { pricingMode: 'PRICE' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PRICING_MODE_LOCKED');
  });

  test('below cost is refused - without telling the cost - unless the product allows it', async () => {
    // Selling 18, cost 15: 20% off = 14.40.
    const discount = await api.post('/price-lists', { name: 'Too deep', pricingMode: 'DISCOUNT', items: [{ product: s.biscuit.id, discountPercent: 20 }] });
    expect(discount.status).toBe(400);
    expect(discount.body.message).toMatch(/below cost/);
    expect(discount.body.message).not.toMatch(/15/);
    const price = await api.post('/price-lists', { name: 'Too low', pricingMode: 'PRICE', items: [{ product: s.biscuit.id, price: 10 }] });
    expect(price.status).toBe(400);
    expect(price.body.message).toMatch(/below cost/);
    // Clearance stock may go below cost.
    const clearance = await api.post('/price-lists', { name: 'Clearance', pricingMode: 'PRICE', items: [{ product: s.clearance.id, price: 9 }] });
    expect(clearance.status).toBe(201);
  });
});

describe('On orders and invoices', () => {
  test("the customer's discount list prices the order", async () => {
    s.customer = (
      await api.post('/customers', { name: 'Corner Shop', phone: '+91 90000 22222', address: { country: 'India', state: 'Maharashtra', city: 'Pune' }, priceList: s.discountList.id })
    ).body.data;
    const order = await api.post('/orders', { customerId: s.customer.id, items: [{ product: s.biscuit.id, qty: 2 }] });
    expect(order.status).toBe(201);
    expect(order.body.data.items[0]).toMatchObject({ unitPrice: 18, discountPercent: 10 });
  });

  test('a discount rule never silently replaces a bigger list discount; a bigger rule wins', async () => {
    await api.post('/discounts', { name: 'Small 5', discountPercent: 5, customerScope: 'ALL', productScope: 'ALL' });
    const small = await api.post('/orders', { customerId: s.customer.id, items: [{ product: s.biscuit.id, qty: 2 }] });
    expect(small.body.data.items[0]).toMatchObject({ discountPercent: 10, discountRuleName: '' });
    await api.post('/discounts', { name: 'Big 12', discountPercent: 12, customerScope: 'ALL', productScope: 'ALL' });
    const big = await api.post('/orders', { customerId: s.customer.id, items: [{ product: s.biscuit.id, qty: 2 }] });
    expect(big.body.data.items[0]).toMatchObject({ discountPercent: 12, discountRuleName: 'Big 12' });
  });

  test('a hand-typed price or discount below cost is refused on an order and an invoice', async () => {
    const order = await api.post('/orders', { customerId: s.customer.id, items: [{ product: s.biscuit.id, qty: 1, unitPrice: 12 }] });
    expect(order.status).toBe(422);
    expect(order.body.code).toBe('BELOW_COST');
    expect(order.body.message).not.toMatch(/15/);
    const invoice = await api.post('/invoices', { customerId: s.customer.id, items: [{ product: s.biscuit.id, qty: 1, discountPercent: 30 }] });
    expect(invoice.status).toBe(422);
    expect(invoice.body.code).toBe('BELOW_COST');
    // Clearance stock may.
    const clearance = await api.post('/orders', { customerId: s.customer.id, items: [{ product: s.clearance.id, qty: 1, unitPrice: 9 }] });
    expect(clearance.status).toBe(201);
  });

  test('the live preview flags a below-cost line instead of refusing it', async () => {
    const res = await api.post('/pricing/preview', { customerId: s.customer.id, items: [{ product: s.biscuit.id, qty: 1, unitPrice: 12 }] });
    expect(res.status).toBe(200);
    expect(res.body.data.lines[0].belowCost).toBe(true);
  });

  test('an inactive price list is not used', async () => {
    await api.patch(`/price-lists/${s.discountList.id}`, { isActive: false });
    const other = (
      await api.post('/customers', { name: 'Other Shop', phone: '+91 90000 33333', address: { country: 'India', state: 'Maharashtra', city: 'Pune' }, priceList: s.priceList.id })
    ).body.data;
    await api.patch(`/price-lists/${s.priceList.id}`, { isActive: false });
    const order = await api.post('/orders', { customerId: other.id, items: [{ product: s.biscuit.id, qty: 1 }] });
    expect(order.status).toBe(201);
    // Not the fixed 16: the selling price (with the 12% rule).
    expect(order.body.data.items[0].unitPrice).toBe(18);
  });
});
