import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import env from '../config/env.js';
import { validate } from '../middlewares/validate.js';
import { MongoRateLimitStore } from '../middlewares/rateLimitStore.js';
import { clientKey } from '../middlewares/security.js';
import { createDemoRequest } from '../controllers/publicController.js';
import { DEFAULT_PHONE_CODE, mobileError, nationalDigits } from '../utils/phoneCountries.js';

/**
 * /api/public/* - endpoints for the public home page. No login.
 */
const router = Router();

/** At most 5 demo requests per IP per hour (stops form spam). */
const demoLimiter = rateLimit({
  store: new MongoRateLimitStore('demo:'),
  keyGenerator: clientKey,
  windowMs: 60 * 60 * 1000,
  max: env.isTest ? 1000 : 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests. Please call or WhatsApp us instead.' },
});

const text = (max) => z.string().trim().max(max);

/**
 * Mobile + the country code picked beside it. The body's countryCode is folded
 * into `mobile` first so the per-country check runs together with the other
 * field checks and its error lands on the mobile field.
 */
const mobileWithCode = z
  .object({ code: z.string().trim().max(6), value: z.string().trim().max(30) })
  .superRefine((m, ctx) => {
    const message = mobileError(m.value, m.code);
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  })
  .transform((m) => ({ code: m.code, value: nationalDigits(m.value, m.code) }));

const demoRequestFields = z.object({
  name: text(120).min(2, 'Please enter your name'),
  business: text(160).min(2, 'Please enter your business name'),
  countryCode: z.unknown().optional(),
  mobile: mobileWithCode,
  city: text(80).min(2, 'Please enter your city'),
  email: z.string().trim().toLowerCase().email('Enter a valid email').max(160).optional().or(z.literal('')),
  businessType: text(60).optional().default(''),
  teamSize: text(60).optional().default(''),
  message: text(1000).optional().default(''),
  /** Honeypot - hidden from people, filled by bots. */
  website: z.string().max(200).optional(),
});

export const demoRequestSchema = z.preprocess(
  (b) =>
    b && typeof b === 'object'
      ? { ...b, mobile: { code: String(b.countryCode || DEFAULT_PHONE_CODE), value: String(b.mobile ?? '') } }
      : b,
  demoRequestFields.transform((v) => ({ ...v, countryCode: v.mobile.code, mobile: v.mobile.value }))
);

router.post('/demo-requests', demoLimiter, validate({ body: demoRequestSchema }), createDemoRequest);

export default router;
