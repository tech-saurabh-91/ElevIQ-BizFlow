import { boot, shutdown, clearDb } from './helpers.js';

/**
 * UPI is offered in India only and M-Pesa in Kenya only; other countries see
 * neither. M-Pesa needs its transaction code and never counts as cash.
 * A record saved with another country's mode can still be opened and edited.
 */
let request;
let runWithContext;
let Payment;
let Order;
const PASSWORD = 'PayModes#Pass123';
const co = {}; // KE, IN, AE -> { id, token, customer, supplier, user }

const api = (c) => {
  const auth = { Authorization: `Bearer ${co[c].token}` };
  return {
    get: (url, query) => request.get(url).query(query || {}).set(auth),
    post: (url, body = {}) => request.post(url).set(auth).send(body),
    patch: (url, body = {}) => request.patch(url).set(auth).send(body),
  };
};
const inTenant = (c, fn) => runWithContext({ scope: 'company', companyId: co[c].id }, fn);
const pay = (c, body) => api(c).post('/api/v1/payments', { customerId: co[c].customer, amount: 100, ...body });

beforeAll(async () => {
  const { app } = await boot();
  request = (await import('supertest')).default(app);
  const Company = (await import('../src/models/Company.js')).default;
  const User = (await import('../src/models/User.js')).default;
  const Customer = (await import('../src/models/Customer.js')).default;
  const Supplier = (await import('../src/models/Supplier.js')).default;
  Payment = (await import('../src/models/Payment.js')).default;
  Order = (await import('../src/models/Order.js')).default;
  ({ runWithContext } = await import('../src/middlewares/tenantContext.js'));
  await clearDb();
  await (await import('../src/services/locationService.js')).seedLocations();

  for (const [c, country] of [['KE', 'Kenya'], ['IN', 'India'], ['AE', 'United Arab Emirates']]) {
    const company = await Company.create({
      code: `PM${c}`,
      slug: `pm${c.toLowerCase()}`,
      businessName: `${country} Traders`,
      status: 'ACTIVE',
      address: { country },
      subscriptionEnd: new Date(Date.now() + 365 * 86400000),
    });
    co[c] = { id: String(company._id) };
    await inTenant(c, async () => {
      const user = await User.create({ companyId: company._id, name: 'Admin', email: `admin@${c.toLowerCase()}.test`, password: PASSWORD, role: 'COMPANY_ADMIN' });
      co[c].user = user._id;
      co[c].customer = String((await Customer.create({ name: 'Corner Shop', code: 'C1', phone: '700000001' }))._id);
      co[c].supplier = String((await Supplier.create({ name: 'Maker', code: 'S1', phone: '700000002' }))._id);
    });
    const login = await request.post('/api/auth/login').send({ identifier: `admin@${c.toLowerCase()}.test`, password: PASSWORD });
    co[c].token = login.body.data.accessToken;
  }
});

afterAll(async () => {
  await shutdown();
});

describe('Modes by country', () => {
  test.each([
    ['KE', true, false],
    ['IN', false, true],
    ['AE', false, false],
  ])('%s: M-Pesa offered %s, UPI offered %s', async (c, mpesa, upi) => {
    const { modes } = (await api(c).get('/api/v1/payments/form-options')).body.data;
    expect(modes.includes('MPESA')).toBe(mpesa);
    expect(modes.includes('UPI')).toBe(upi);
    expect(modes).toEqual(expect.arrayContaining(['CASH', 'CHEQUE', 'BANK_TRANSFER', 'CARD', 'OTHER']));

    for (const [mode, ok] of [['MPESA', mpesa], ['UPI', upi]]) {
      const customer = await pay(c, { mode, reference: 'REF1' });
      const supplier = await api(c).post('/api/v1/supplier-payments', { supplierId: co[c].supplier, amount: 50, mode, reference: 'REF1' });
      expect([mode, customer.status, supplier.status]).toEqual([mode, ok ? 201 : 422, ok ? 201 : 422]);
      if (!ok) expect(customer.body.errors[0]).toMatchObject({ field: 'mode', message: expect.stringContaining('only available') });
    }
  });

  test('a company without a country is Indian', async () => {
    const { paymentModesFor } = await import('../src/utils/paymentModes.js');
    expect(paymentModesFor(['CASH', 'UPI', 'MPESA'], '')).toEqual(['CASH', 'UPI']);
    expect(paymentModesFor(['CASH', 'UPI', 'MPESA'], 'ke')).toEqual(['CASH', 'MPESA']);
  });

  test('orders and invoices follow the same rule', async () => {
    for (const url of ['/api/v1/orders', '/api/v1/invoices']) {
      const product = await inTenant('KE', async () => {
        const Product = (await import('../src/models/Product.js')).default;
        return (await Product.findOne({ sku: 'P1' })) || Product.create({ name: 'Soap', sku: 'P1', unit: 'PCS', sellingPrice: 10, stock: 0 });
      });
      const body = { customerId: co.KE.customer, items: [{ product: String(product._id), qty: 1 }] };
      const res = await api('KE').post(url, { ...body, paymentMode: 'UPI' });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('UPI is only available');
      const ok = await api('KE').post(url, { ...body, paymentMode: 'MPESA' });
      expect(JSON.stringify(ok.body)).not.toContain('only available');
    }
    const order = await inTenant('KE', () => Order.findOne({ paymentMode: 'MPESA' }).lean());
    expect(order).toBeTruthy();
  });

  test('a draft saved with another mode still opens and edits', async () => {
    const draft = await inTenant('KE', () =>
      Payment.create({ paymentNo: 'OLD-1', customerId: co.KE.customer, amount: 80, mode: 'UPI', reference: 'UTR1', status: 'DRAFT', collectedBy: co.KE.user })
    );
    const url = `/api/v1/payments/${draft._id}`;
    expect((await api('KE').get(url)).body.data.mode).toBe('UPI');
    expect((await api('KE').patch(url, { amount: 90, mode: 'UPI', reference: 'UTR1' })).status).toBe(200);
    const moved = await api('KE').patch(url, { mode: 'MPESA', reference: 'SFK7X2M9QT' });
    expect(moved.body.data).toMatchObject({ mode: 'MPESA', reference: 'SFK7X2M9QT' });
    // Once moved off UPI it cannot go back.
    expect((await api('KE').patch(url, { mode: 'UPI', reference: 'UTR1' })).status).toBe(422);
  });
});

describe('The M-Pesa transaction code', () => {
  test('is required for customer and supplier payments', async () => {
    const receipt = await pay('KE', { mode: 'MPESA', reference: '  ' });
    expect(receipt.status).toBe(422);
    expect(receipt.body.errors[0]).toMatchObject({ field: 'reference', message: 'Enter the M-Pesa transaction code' });
    const supplier = await api('KE').post('/api/v1/supplier-payments', { supplierId: co.KE.supplier, amount: 50, mode: 'MPESA' });
    expect(supplier.status).toBe(422);
    expect(supplier.body.errors[0].message).toMatch(/M-Pesa/);
  });

  test('is required when a draft is switched to M-Pesa, and cannot be blanked', async () => {
    const draft = (await pay('KE', { mode: 'CASH' })).body.data;
    const url = `/api/v1/payments/${draft.id}`;
    const bare = await api('KE').patch(url, { mode: 'MPESA' });
    expect(bare.status).toBe(422);
    expect(bare.body.errors[0].field).toBe('reference');
    expect((await api('KE').patch(url, { mode: 'MPESA', reference: 'SFK7X2M9QA' })).status).toBe(200);
    expect((await api('KE').patch(url, { reference: '' })).status).toBe(422);
    expect((await api('KE').patch(url, { notes: 'called the shop' })).status).toBe(200);
  });

  test('is required when an expense is paid by M-Pesa', async () => {
    const Expense = (await import('../src/models/Expense.js')).default;
    const claim = await inTenant('KE', () =>
      Expense.create({ expenseNo: 'EXP-1', claimant: co.KE.user, category: 'FUEL', amount: 40, approvedAmount: 40, expenseDate: new Date(), status: 'APPROVED' })
    );
    const url = `/api/v1/field-force/expenses/${claim._id}/pay`;
    expect((await api('KE').post(url, { paymentMode: 'MPESA' })).status).toBe(422);
    expect((await api('KE').post(url, { paymentMode: 'UPI', paymentReference: 'X' })).status).toBe(422);
    const paid = await api('KE').post(url, { paymentMode: 'MPESA', paymentReference: 'SFK7X2M9QB' });
    expect(paid.status).toBe(200);
    expect(paid.body.data).toMatchObject({ status: 'PAID', paymentMode: 'MPESA', paymentReference: 'SFK7X2M9QB' });
  });
});

describe('M-Pesa is not cash', () => {
  test('cash book, cash flow and payment register', async () => {
    await inTenant('KE', async () => {
      const base = { customerId: co.KE.customer, customerName: 'Corner Shop', status: 'RECEIVED', paymentDate: new Date(), collectedBy: co.KE.user };
      await Payment.create({ ...base, paymentNo: 'R-1', amount: 1000, mode: 'CASH' });
      await Payment.create({ ...base, paymentNo: 'R-2', amount: 250, mode: 'MPESA', reference: 'SFK7X2M9QC' });
    });
    const run = async (c, code) => (await api(c).get(`/api/v1/reports/hub/run/${code}`)).body.data;

    const book = await run('KE', 'salesman-cash');
    expect(book.rows[0]).toMatchObject({ cash: 1000, other: 250, toHandOver: 1000 });
    expect(book.columns.find((x) => x.key === 'other').label).toBe('M-Pesa / cheque / bank');
    expect(book.note).toContain('M-Pesa / cheque / bank go straight');
    expect(book.note).not.toContain('UPI');

    const flow = await run('KE', 'cash-flow');
    expect(flow.totals).toMatchObject({ cashIn: 1000, bankIn: 250 });
    expect(flow.columns.find((x) => x.key === 'bankIn').label).toBe('Received by M-Pesa / cheque / bank');

    expect((await run('IN', 'salesman-cash')).columns.find((x) => x.key === 'other').label).toBe('UPI / cheque / bank');
    expect((await run('AE', 'salesman-cash')).columns.find((x) => x.key === 'other').label).toBe('Cheque / bank');
  });
});
