import request from 'supertest';

process.env.CORS_ORIGINS = 'https://shop.example.com/, https://old.example.com';
const { default: app } = await import('../src/app.js');

const from = (origin) => request(app).get('/health').set('Origin', origin);

describe('Allowed origins', () => {
  it('accepts an origin whose setting has a trailing slash', async () => {
    const res = await from('https://shop.example.com');
    expect(res.status).not.toBe(403);
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.example.com');
  });

  it('accepts every origin in the comma-separated list', async () => {
    expect((await from('https://old.example.com')).status).not.toBe(403);
  });

  it('still blocks an unknown origin', async () => {
    const res = await from('https://evil.example.com');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CORS_FORBIDDEN');
  });
});
