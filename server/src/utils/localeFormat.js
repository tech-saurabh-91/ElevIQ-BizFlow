import { getContext } from '../middlewares/tenantContext.js';

/**
 * The signed-in company's number locale (set per request by the company
 * router from the company's country), so server-made text - dashboard hints,
 * PDFs - groups digits the way that country reads them.
 */
export const currentLocale = () => getContext()?.locale || 'en';

/** 1571403.5 -> "1,571,403.5" (en-KE) / "15,71,403.5" (en-IN). */
export const numberText = (value, { decimals } = {}) =>
  Number(value || 0).toLocaleString(
    currentLocale(),
    decimals === undefined ? undefined : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
  );
