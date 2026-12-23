import { boot, shutdown, clearDb } from './helpers.js';

/**
 * Numbers follow the company's country: a Kenya company gets en-KE
 * (1,571,403 / Ksh) and an India company en-IN (15,71,403 / ₹), both in the
 * sign-in payload (so the first screen is right) and in server-made text.
 */
let app;
let request;

const makeCompany = async (code, country, email) => {
  const Company = (await import('../src/models/Company.js')).default;
  const User = (await import('../src/models/User.js')).default;
  const { runWithContext } = await import('../src/middlewares/tenantContext.js');
  const company = await Company.create({
    code,
    slug: code.toLowerCase(),
    businessName: `${country} Traders`,
    status: 'ACTIVE',
    address: { country },
    subscriptionEnd: new Date(Date.now() + 365 * 86400000),
  });
  await runWithContext({ scope: 'company', companyId: String(company._id) }, () =>
    User.create({ companyId: company._id, name: 'Admin', email, password: 'Admin#Pass123', role: 'COMPANY_ADMIN', isActive: true })
  );
  return { identifier: email, password: 'Admin#Pass123' };
};

beforeAll(async () => {
  ({ app } = await boot());
  request = (await import('supertest')).default(app);
  await clearDb();
  const Country = (await import('../src/models/Country.js')).default;
  await Country.create([
    { code: 'KE', name: 'Kenya', currency: 'KES' },
    { code: 'IN', name: 'India', currency: 'INR' },
  ]);
});

afterAll(async () => {
  await shutdown();
});

describe('Number locale follows the company country', () => {
  it('maps a country to its locale, and unknown countries to en', async () => {
    const { localeForCountry } = await import('../src/services/locationService.js');
    expect(await localeForCountry('Kenya')).toBe('en-KE');
    expect(await localeForCountry('india')).toBe('en-IN');
    expect(await localeForCountry('Atlantis')).toBe('en');
    expect(await localeForCountry('')).toBe('en');
  });

  it('groups server-made amounts by the request locale', async () => {
    const { runWithContext } = await import('../src/middlewares/tenantContext.js');
    const { numberText } = await import('../src/utils/localeFormat.js');
    const { money2 } = await import('../src/services/docPdf.js');
    await runWithContext({ scope: 'company', companyId: 'x', locale: 'en-KE' }, async () => {
      expect(numberText(1571403)).toBe('1,571,403');
      expect(money2(1571403)).toBe('1,571,403.00');
    });
    await runWithContext({ scope: 'company', companyId: 'x', locale: 'en-IN' }, async () => {
      expect(numberText(1571403)).toBe('15,71,403');
      expect(money2(1571403)).toBe('15,71,403.00');
    });
  });

  it('sends the locale with sign-in and on /me', async () => {
    const ke = await makeCompany('LOCKE1', 'Kenya', 'admin@ke.test');
    const login = await request.post('/api/auth/login').send(ke);
    expect(login.status).toBe(200);
    expect(login.body.data.company.locale).toBe('en-KE');
    const me = await request.get('/api/v1/auth/me').set('Authorization', `Bearer ${login.body.data.accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.data.company.locale).toBe('en-KE');

    // A page reload goes through /refresh: it must send the same company facts.
    const refreshed = await request.post('/api/auth/refresh').set('Cookie', login.headers['set-cookie']).send({});
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.company.locale).toBe('en-KE');
    expect(refreshed.body.data.company.financialYearStartMonth).toBe(login.body.data.company.financialYearStartMonth);
    expect(refreshed.body.data.company.financialYearStartMonth).toBeGreaterThan(0);

    const india = await makeCompany('LOCIN1', 'India', 'admin@in.test');
    const login2 = await request.post('/api/auth/login').send(india);
    expect(login2.body.data.company.locale).toBe('en-IN');
  });
});
