import { boot, shutdown, clearDb } from './helpers.js';

/**
 * Rate limits are counted in MongoDB, so every copy of the API (Vercel runs
 * many) shares the count: 10 failed sign-ins per 15 minutes per IP, then
 * refused; right sign-ins do not count; an IPv6 /64 counts as one.
 */

let request;
let mongoose;
const PASSWORD = 'Limit#Pass12345';

beforeAll(async () => {
  // The production limit (a local .env may set it higher for development).
  process.env.AUTH_RATE_LIMIT_MAX = '10';
  const { app } = await boot();
  request = (await import('supertest')).default(app);
  mongoose = (await import('mongoose')).default;
  await clearDb();
  const Company = (await import('../src/models/Company.js')).default;
  const User = (await import('../src/models/User.js')).default;
  const { runWithContext } = await import('../src/middlewares/tenantContext.js');
  const company = await Company.create({
    code: 'RL1',
    slug: 'rl1',
    businessName: 'Rate Limit Co',
    status: 'ACTIVE',
    timezone: 'Asia/Kolkata',
    subscriptionEnd: new Date(Date.now() + 365 * 86400000),
    address: { city: 'Pune', state: 'Maharashtra', country: 'India' },
  });
  await runWithContext({ scope: 'company', companyId: String(company._id) }, () =>
    User.create({ companyId: company._id, name: 'Admin', email: 'admin@rl.test', password: PASSWORD, role: 'COMPANY_ADMIN' })
  );
});

afterAll(async () => {
  await shutdown();
});

const attempt = (ip, password) =>
  request.post('/api/auth/login').set('X-Forwarded-For', ip).send({ identifier: 'nobody@rl.test', password: password || 'Wrong#123456' });

describe('Rate limits shared through the database', () => {
  test('right sign-ins do not count', async () => {
    for (let i = 0; i < 12; i += 1) {
      const ok = await request.post('/api/auth/login').set('X-Forwarded-For', '198.51.100.1').send({ identifier: 'admin@rl.test', password: PASSWORD });
      expect(ok.status).toBe(200);
    }
  });

  test('the 11th failed sign-in from one IP is refused, and the count lives in MongoDB', async () => {
    for (let i = 0; i < 10; i += 1) expect((await attempt('203.0.113.7')).status).toBe(401);
    const blocked = await attempt('203.0.113.7');
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');

    const row = await mongoose.connection.db.collection('ratelimits').findOne({ _id: 'auth:203.0.113.7' });
    expect(row.hits).toBeGreaterThanOrEqual(11);
    expect(new Date(row.resetAt).getTime()).toBeGreaterThan(Date.now());

    // Another IP is not affected.
    expect((await attempt('203.0.113.8')).status).toBe(401);
  });

  test('changing the end of an IPv6 address does not reset the count', async () => {
    for (let i = 0; i < 10; i += 1) await attempt(`2001:db8:1:2::${i + 1}`);
    const blocked = await attempt('2001:db8:1:2:ffff:ffff:ffff:ffff');
    expect(blocked.status).toBe(429);
  });

  test('the current password on "change password" is limited like a sign-in', async () => {
    const token = (await request.post('/api/auth/login').set('X-Forwarded-For', '198.51.100.9').send({ identifier: 'admin@rl.test', password: PASSWORD })).body.data.accessToken;
    let last;
    for (let i = 0; i < 11; i += 1) {
      last = await request
        .post('/api/auth/change-password')
        .set('X-Forwarded-For', '198.51.100.9')
        .set('Authorization', `Bearer ${token}`)
        .send({ currentPassword: `Guess#${i}abcdef`, newPassword: 'New#Pass12345' });
    }
    expect(last.status).toBe(429);
  });
});
