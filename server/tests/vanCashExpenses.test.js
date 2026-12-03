import { boot, shutdown, clearDb } from './helpers.js';

/**
 * A van executive pays a spend out of the day's collection:
 *   hand-over = cash collected - expenses paid from it.
 * The day cashout cannot be approved while such an expense waits for a
 * decision; approved ones are then marked paid, a rejected one is owed back.
 * Receipts (photo / PDF) are kept in the database.
 */

let request;
const PASSWORD = 'VanCash#Pass1234';
const TZ = 'Asia/Kolkata';
const state = {};
const as = (token) => ({ Authorization: `Bearer ${token}` });
const call = (token) => ({
  get: (url, query) => request.get(url).query(query || {}).set(as(token)),
  post: (url, body = {}) => request.post(url).set(as(token)).send(body),
});
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
let runWithContext;
let Payment;
let Expense;
const inTenant = (fn) => runWithContext({ scope: 'company', companyId: state.companyId }, fn);

// Cash the van executive collected today.
const collect = (amount) =>
  inTenant(() =>
    Payment.create({
      customerId: state.customer,
      amount,
      mode: 'CASH',
      status: 'RECEIVED',
      paymentDate: new Date(),
      collectedBy: state.vikId,
    })
  );

beforeAll(async () => {
  const { app } = await boot();
  request = (await import('supertest')).default(app);
  const Company = (await import('../src/models/Company.js')).default;
  const Setting = (await import('../src/models/Setting.js')).default;
  const User = (await import('../src/models/User.js')).default;
  Payment = (await import('../src/models/Payment.js')).default;
  Expense = (await import('../src/models/Expense.js')).default;
  ({ runWithContext } = await import('../src/middlewares/tenantContext.js'));
  await clearDb();
  await (await import('../src/services/locationService.js')).seedLocations();

  const company = await Company.create({
    code: 'VCASH',
    slug: 'vcash',
    businessName: 'Van Cash Co',
    status: 'ACTIVE',
    subscriptionEnd: new Date(Date.now() + 365 * 86400000),
    timezone: TZ,
    address: { city: 'Pune', state: 'Maharashtra', country: 'India' },
  });
  state.companyId = String(company._id);
  await inTenant(async () => {
    const settings = await Setting.forCompany(company._id);
    settings.set({ 'invoice.rounding': 'NONE' });
    await settings.save();
    await User.create({ companyId: company._id, name: 'Admin', email: 'admin@vc.test', password: PASSWORD, role: 'COMPANY_ADMIN' });
    state.vikId = String((await User.create({ companyId: company._id, name: 'Vik Van', email: 'vik@vc.test', password: PASSWORD, role: 'SALESMAN', salesType: 'VAN_SALE' }))._id);
    // Mona manages Vik's team.
    await User.create({ companyId: company._id, name: 'Mona', email: 'mona@vc.test', password: PASSWORD, role: 'MANAGER', teamMembers: [state.vikId] });
    await User.create({ companyId: company._id, name: 'Pia', email: 'pia@vc.test', password: PASSWORD, role: 'SALESMAN', salesType: 'PRESALE' });
  });
  const login = async (id) => (await request.post('/api/auth/login').send({ identifier: id, password: PASSWORD })).body.data.accessToken;
  for (const who of ['admin', 'mona', 'vik', 'pia']) state[who] = await login(`${who}@vc.test`);
  const admin = call(state.admin);
  state.main = (await admin.post('/api/v1/warehouses', { name: 'Main', code: 'MAIN', type: 'MAIN' })).body.data.id;
  state.van = (await admin.post('/api/v1/warehouses', { name: 'Van 1', code: 'VAN1', type: 'VAN', parent: state.main, vehicleNumber: 'MH12AB0001' })).body.data.id;
  await admin.post(`/api/v1/warehouses/${state.van}/assignments`, { executive: state.vikId });
  state.customer = (await admin.post('/api/v1/customers', { name: 'Corner Shop', phone: '+91 90000 66666', address: { country: 'India', state: 'Maharashtra', city: 'Pune' } })).body.data.id;
});

afterAll(async () => {
  await shutdown();
});

describe('Receipt files', () => {
  test('a photo or PDF is stored and only its people can open it', async () => {
    const pdf = Buffer.from('%PDF-1.4\n% fuel bill\n');
    const up = await request
      .post('/api/v1/field-force/expenses/receipts')
      .set(as(state.vik))
      .attach('file', pdf, { filename: 'fuel.pdf', contentType: 'application/pdf' });
    expect(up.status).toBe(201);
    state.receipt = up.body.data.id;

    const bad = await request
      .post('/api/v1/field-force/expenses/receipts')
      .set(as(state.vik))
      .attach('file', Buffer.from('x'), { filename: 'a.txt', contentType: 'text/plain' });
    expect(bad.status).toBe(400);

    const own = await call(state.vik).get(`/api/v1/field-force/expenses/receipts/${state.receipt}`);
    expect(own.status).toBe(200);
    expect(own.headers['content-type']).toMatch(/application\/pdf/);
    // Another salesman cannot see it (not theirs, not on a claim they can see).
    expect((await call(state.pia).get(`/api/v1/field-force/expenses/receipts/${state.receipt}`)).status).toBe(400);
  });
});

describe('Expense paid from the van cash', () => {
  test('needs a van, today\'s cash, and is sent for approval at once', async () => {
    const pia = call(state.pia);
    const noVan = await pia.post('/api/v1/field-force/expenses', { category: 'FOOD', amount: 50, paidFromCash: true, submit: true });
    expect(noVan.body.code).toBe('NOT_ON_VAN');

    const vik = call(state.vik);
    const noCash = await vik.post('/api/v1/field-force/expenses', { category: 'FUEL', amount: 300, paidFromCash: true, submit: true });
    expect(noCash.body.code).toBe('NOT_ENOUGH_CASH');

    await collect(1000);
    const draft = await vik.post('/api/v1/field-force/expenses', { category: 'FUEL', amount: 300, paidFromCash: true });
    expect(draft.status).toBe(400);

    const fuel = await vik.post('/api/v1/field-force/expenses', {
      category: 'FUEL',
      amount: 300,
      paidFromCash: true,
      submit: true,
      receiptFile: state.receipt,
      fromPlace: 'Office',
      toPlace: 'Hadapsar market',
    });
    expect(fuel.status).toBe(201);
    expect(fuel.body.data).toMatchObject({ status: 'SUBMITTED', paidFromCash: true, vanDay: today(), hasReceipt: true, receiptName: 'fuel.pdf' });
    state.fuel = fuel.body.data.id;
    state.fuelNo = fuel.body.data.expenseNo;
    // The manager can open the receipt of a claim in their view.
    expect((await call(state.mona).get(`/api/v1/field-force/expenses/receipts/${state.receipt}`)).status).toBe(200);

    const food = await vik.post('/api/v1/field-force/expenses', { category: 'FOOD', amount: 200, paidFromCash: true, submit: true });
    state.food = food.body.data.id;
    // 1000 collected, 500 already used: 600 more is too much.
    const tooMuch = await vik.post('/api/v1/field-force/expenses', { category: 'OTHER', amount: 600, paidFromCash: true, submit: true });
    expect(tooMuch.body.code).toBe('NOT_ENOUGH_CASH');
    expect(tooMuch.body.message).toMatch(/500\.00 of today's cash/);
  });

  test('the cashout deducts them and waits for the expense decisions', async () => {
    const vik = call(state.vik);
    // The day's cashout comes after marking in.
    expect((await vik.post('/api/v1/field-force/attendance/check-in', { location: { lat: 18.5204, lng: 73.8567 } })).status).toBe(200);
    const preview = (await vik.get(`/api/v1/vans/${state.van}/day-close`)).body.data;
    expect(preview).toMatchObject({ cashCollected: 1000, cashExpenses: 500, cashExpected: 500, pendingExpenses: 2 });

    const sent = await vik.post(`/api/v1/vans/${state.van}/day-close`, { date: today(), cashDeposited: 500 });
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ status: 'SUBMITTED', cashCollected: 1000, cashExpenses: 500, cashExpected: 500, cashVariance: 0 });
    state.close = sent.body.data.id;

    // No more claims from today's cash once it is sent.
    const late = await vik.post('/api/v1/field-force/expenses', { category: 'FOOD', amount: 10, paidFromCash: true, submit: true });
    expect(late.body.code).toBe('DAY_ALREADY_CLOSED');

    const mona = call(state.mona);
    const blocked = await mona.post(`/api/v1/vans/day-closes/${state.close}/approve`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('EXPENSES_PENDING');

    const detail = await mona.get(`/api/v1/vans/day-closes/${state.close}`);
    expect(detail.body.data.pendingExpenses).toBe(2);
    expect(detail.body.meta).toMatchObject({ canApprove: true, canApproveExpenses: true });
  });

  test('approved stays deducted and is paid; rejected is owed in the hand-over', async () => {
    const mona = call(state.mona);
    expect((await mona.post(`/api/v1/field-force/expenses/${state.fuel}/approve`, {})).status).toBe(200);
    expect((await mona.post(`/api/v1/field-force/expenses/${state.food}/reject`, { reason: 'No bill for lunch' })).status).toBe(200);

    const detail = (await mona.get(`/api/v1/vans/day-closes/${state.close}`)).body.data;
    // 1000 - 300 approved = 700 to hand over; 500 was given, so 200 short.
    expect(detail).toMatchObject({ pendingExpenses: 0, cashExpenses: 300, cashExpected: 700, cashVariance: -200 });

    const ok = await mona.post(`/api/v1/vans/day-closes/${state.close}/approve`);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', cashExpected: 700, cashVariance: -200 });

    const fuel = (await mona.get(`/api/v1/field-force/expenses/${state.fuel}`)).body.data;
    expect(fuel).toMatchObject({ status: 'PAID', paymentMode: 'CASH', paymentReference: `Van VAN1 cash ${today()}` });
    // Settled with the cashout: never paid twice.
    const food = await inTenant(() => Expense.findById(state.food).lean());
    expect(food.status).toBe('REJECTED');
  });
});

describe('Salesman ledger', () => {
  test('approved claims, their payment and cash short of a cashout, with a running balance', async () => {
    // A normal claim: approved, not paid yet -> we owe Vik.
    const vik = call(state.vik);
    const food = await vik.post('/api/v1/field-force/expenses', { category: 'FOOD', amount: 150, submit: true });
    expect((await call(state.mona).post(`/api/v1/field-force/expenses/${food.body.data.id}/approve`, {})).status).toBe(200);

    const res = await vik.get(`/api/v1/ledgers/employee/${state.vikId}`);
    expect(res.status).toBe(200);
    const { rows, closing, party } = res.body.data;
    expect(party.name).toBe('Vik Van');
    const fuel = rows.filter((r) => r.no === state.fuelNo);
    expect(fuel.map((r) => r.type)).toEqual(['Expense approved', 'Expense paid']);
    expect(fuel[0].credit).toBe(300);
    expect(fuel[1]).toMatchObject({ debit: 300, narration: `Kept out of the van cash of ${today()}` });
    expect(rows.find((r) => r.type === 'Cash short')).toMatchObject({ debit: 200, no: `Cashout ${today()}` });
    expect(rows.find((r) => r.no === food.body.data.expenseNo)).toMatchObject({ type: 'Expense approved', credit: 150 });
    // Owed to Vik 150 for food, owed by Vik 200 cash short: Vik owes 50.
    expect(closing).toBe(-50);
  });

  test('only the person, or an approver over them, can see it', async () => {
    expect((await call(state.pia).get(`/api/v1/ledgers/employee/${state.vikId}`)).status).toBe(403);
    expect((await call(state.mona).get(`/api/v1/ledgers/employee/${state.vikId}`)).status).toBe(200);
    expect((await call(state.admin).get(`/api/v1/ledgers/employee/${state.vikId}/pdf`)).status).toBe(200);
  });
});

describe('Salesman without a van', () => {
  test('cannot make an invoice; the form says why', async () => {
    const User = (await import('../src/models/User.js')).default;
    await inTenant(() => User.create({ companyId: state.companyId, name: 'Ravi Both', email: 'ravi@vc.test', password: PASSWORD, role: 'SALESMAN', salesType: 'BOTH' }));
    const ravi = (await request.post('/api/auth/login').send({ identifier: 'ravi@vc.test', password: PASSWORD })).body.data.accessToken;

    await call(ravi).post('/api/v1/field-force/attendance/check-in', { location: { lat: 18.5204, lng: 73.8567 } });
    const res = await call(ravi).post('/api/v1/invoices', { customerId: state.customer, items: [] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NO_VAN');
    expect((await call(ravi).get('/api/v1/invoices/form-options')).body.data.noVan).toBe(true);
    // The van executive is not stopped by it.
    expect((await call(state.vik).get('/api/v1/invoices/form-options')).body.data.noVan).toBe(false);
    // Orders are not about vans.
    const order = await call(ravi).post('/api/v1/orders', { customerId: state.customer, items: [] });
    expect(order.body.code).not.toBe('NO_VAN');
  });
});

describe('Van-sale salesman without a van', () => {
  test('cannot start the day or do any field work; the day says why', async () => {
    const User = (await import('../src/models/User.js')).default;
    await inTenant(() => User.create({ companyId: state.companyId, name: 'Nina Novan', email: 'nina@vc.test', password: PASSWORD, role: 'SALESMAN', salesType: 'VAN_SALE' }));
    const nina = call((await request.post('/api/auth/login').send({ identifier: 'nina@vc.test', password: PASSWORD })).body.data.accessToken);

    const today = (await nina.get('/api/v1/field-force/attendance/today')).body.data;
    expect(today.fieldDay.blocked.code).toBe('NO_VAN');
    const markIn = await nina.post('/api/v1/field-force/attendance/check-in', { location: { lat: 18.5204, lng: 73.8567 } });
    expect(markIn.status).toBe(409);
    expect(markIn.body.code).toBe('NO_VAN');
    for (const [url, body] of [
      ['/api/v1/invoices', { customerId: state.customer, items: [] }],
      ['/api/v1/payments', { customerId: state.customer, amount: 10, mode: 'CASH' }],
      ['/api/v1/beat-plans/check-in', { customerId: state.customer, location: { lat: 18.5204, lng: 73.8567 } }],
    ]) {
      expect((await nina.post(url, body)).body.code).toBe('NO_VAN');
    }

    // Once a van is assigned, the block is gone.
    const vanB = (await call(state.admin).post('/api/v1/warehouses', { name: 'Van 2', code: 'VAN2', type: 'VAN', parent: state.main, vehicleNumber: 'MH12AB0002' })).body.data.id;
    const ninaId = (await inTenant(() => User.findOne({ email: 'nina@vc.test' }).lean()))._id;
    await call(state.admin).post(`/api/v1/warehouses/${vanB}/assignments`, { executive: String(ninaId) });
    const after = (await nina.get('/api/v1/field-force/attendance/today')).body.data;
    expect(after.fieldDay.blocked.code).toBe('ATTENDANCE_REQUIRED');
  });
});

describe('Salesman Cash Book report', () => {
  const run = (token, query = {}) => call(token).get('/api/v1/reports/hub/run/salesman-cash', { from: today(), to: today(), ...query });
  const rowOf = (res, name) => res.body.data.rows.find((r) => r.salesman === name);

  test('collected, spent from cash, handed over, short - and what is still with the salesman', async () => {
    // A UPI receipt goes to the company, not into the hand-over.
    await inTenant(() =>
      Payment.create({ paymentNo: 'RCT-UPI-1', customerId: state.customer, amount: 250, mode: 'UPI', status: 'RECEIVED', paymentDate: new Date(), collectedBy: state.vikId })
    );
    const res = await run(state.admin);
    expect(res.status).toBe(200);
    // 1000 cash; fuel 300 approved, food 200 rejected; 700 to hand over, 500 given: 200 short and still owed.
    expect(rowOf(res, 'Vik Van')).toMatchObject({
      van: 'VAN1',
      cash: 1000,
      other: 250,
      approved: 300,
      pending: 0,
      rejected: 200,
      toHandOver: 700,
      handedOver: 500,
      variance: -200,
      withSalesman: 200,
      status: 'Approved',
    });
    expect(rowOf(res, 'Vik Van').remarks).toMatch(/rejected - part of the hand-over · Short 200\.00 - in the salesman ledger/);
    expect(res.body.data.summary.find((s) => s.label === 'Still with salesmen').value).toBe(200);
  });

  test('cash collected with no van has no cashout: flagged as still with the salesman', async () => {
    const User = (await import('../src/models/User.js')).default;
    const piaId = (await inTenant(() => User.findOne({ email: 'pia@vc.test' }).lean()))._id;
    await inTenant(() => Payment.create({ paymentNo: 'RCT-PIA-1', customerId: state.customer, amount: 400, mode: 'CASH', status: 'RECEIVED', paymentDate: new Date(), collectedBy: piaId }));
    const res = await run(state.admin, { status: 'ATTENTION' });
    expect(rowOf(res, 'Pia')).toMatchObject({ van: '', cash: 400, toHandOver: 400, handedOver: null, withSalesman: 400, status: 'No van - no day cashout' });
  });

  test("a manager sees their team only; the salesman filter narrows it", async () => {
    const team = await run(state.mona);
    expect(team.body.data.rows.map((r) => r.salesman)).toEqual(['Vik Van']);
    const one = await run(state.admin, { salesman: state.vikId });
    expect(one.body.data.rows.map((r) => r.salesman)).toEqual(['Vik Van']);
  });
});
